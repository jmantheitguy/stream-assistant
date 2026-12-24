// VTube Studio reactions: hotkeys the streamer allowed, run in VTube Studio by the companion app.
//
// The server decides when a reaction happens and which one: the AI picking one that fits its
// reply, the streamer asking out loud, a random chance after a reply, or someone allowed by the
// chat rule writing "@bot vts <hotkey>". The app (connected through companion.ts) runs it through
// VTube Studio's plugin API, and only if that hotkey is on the allowed list it was sent. Every
// trigger is off until the streamer turns it on.

import { eq } from 'drizzle-orm'
import { db, schema } from './db'
import { log } from './log'

export type VtsTrigger = 'ai' | 'voice' | 'random' | 'chat'
export type VtsResult = 'done' | 'off' | 'unknown' | 'cooldown' | 'offline' | 'failed'

/** Twice the same reaction this close together is dropped, whatever started it. */
export const MIN_GAP_MS = 3_000

/** How the companion module reaches the apps. Set by companion.ts, faked in tests. */
export interface VtsLink {
  /** Whether a connected app of this channel is connected to VTube Studio. */
  ready(tenantId: string): boolean
  /** Asks a connected app to run the hotkey and waits for its answer. */
  run(tenantId: string, hotkey: string): Promise<'done' | 'offline' | 'failed'>
}
let link: VtsLink = { ready: () => false, run: async () => 'offline' }
/** Swaps the link, returning the one it replaced (tests put it back). */
export const setVtsLink = (l: VtsLink): VtsLink => {
  const before = link
  link = l
  return before
}

/** Exposed so tests can control time and chance. */
export const vtsDeps = { now: () => Date.now(), random: () => Math.random() }

const lastAuto = new Map<string, number>()
const lastAny = new Map<string, number>()
/** Forgets cooldowns, for tests. */
export const resetVtsPacing = () => {
  lastAuto.clear()
  lastAny.clear()
}

export type VtsSettings = typeof schema.vtsSettings.$inferSelect

export async function vtsSettings(tenantId: string): Promise<VtsSettings> {
  const [row] = await db.select().from(schema.vtsSettings).where(eq(schema.vtsSettings.tenantId, tenantId))
  return (
    row ?? {
      tenantId,
      enabled: false,
      onAi: false,
      onVoice: false,
      onRandom: false,
      onChat: false,
      hotkeys: [],
      randomPct: 10,
      cooldownSeconds: 60,
      updatedAt: new Date(0),
    }
  )
}

const on = (s: VtsSettings, trigger: VtsTrigger) => s.enabled && { ai: s.onAi, voice: s.onVoice, random: s.onRandom, chat: s.onChat }[trigger]

/** Lowercase words only, so "Spin!" and "the spin" can match a hotkey named "Spin". */
const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

/** The allowed hotkey a request names, ignoring case, punctuation, and a leading "do the"/"play". */
export function matchHotkey(allowed: string[], text: string): string | null {
  const said = words(text)
    .replace(/^(?:(?:hey|okay|ok|so|um|uh|please|can you|could you|would you|will you|go ahead and)\s+)+/, '')
    .replace(/\s+please$/, '')
  const bare = said.replace(/^(?:do|play|trigger|use|run|activate|show|toggle)\s+(?:the\s+|a\s+|an\s+|my\s+|your\s+)?/, '')
  return allowed.find((h) => words(h) && (words(h) === said || words(h) === bare)) ?? null
}

/** The reactions the AI may pick from for its next reply, or none when that trigger can't run now. */
export async function reactionsFor(tenantId: string): Promise<string[]> {
  const s = await vtsSettings(tenantId)
  return on(s, 'ai') && link.ready(tenantId) ? s.hotkeys : []
}

/** Runs an allowed hotkey for one trigger, within the cooldowns. */
export async function react(tenantId: string, hotkey: string, trigger: VtsTrigger): Promise<VtsResult> {
  const s = await vtsSettings(tenantId)
  if (!on(s, trigger)) return 'off'
  const name = s.hotkeys.find((h) => h === hotkey)
  if (!name) return 'unknown'
  const now = vtsDeps.now()
  if (now - (lastAny.get(tenantId) ?? 0) < MIN_GAP_MS) return 'cooldown'
  const auto = trigger === 'ai' || trigger === 'random'
  if (auto && now - (lastAuto.get(tenantId) ?? 0) < s.cooldownSeconds * 1000) return 'cooldown'
  lastAny.set(tenantId, now)
  if (auto) lastAuto.set(tenantId, now)
  const result = await link.run(tenantId, name)
  log.info('VTube Studio reaction', { tenant_id: tenantId, event: 'vts.reaction', hotkey: name, trigger, result })
  return result
}

/** After a reply that picked no reaction: sometimes a random one. */
export async function maybeRandomReaction(tenantId: string): Promise<VtsResult> {
  const s = await vtsSettings(tenantId)
  if (!on(s, 'random') || !s.hotkeys.length || !link.ready(tenantId)) return 'off'
  if (vtsDeps.random() * 100 >= s.randomPct) return 'off'
  return react(tenantId, s.hotkeys[Math.floor(vtsDeps.random() * s.hotkeys.length)]!, 'random')
}

/** After any AI reply: the reaction it picked, or maybe a random one. Never fails the reply. */
export function afterReply(tenantId: string, reaction: string | null) {
  const run = reaction ? react(tenantId, reaction, 'ai') : maybeRandomReaction(tenantId)
  return run.catch((err) => {
    log.warn('VTube Studio reaction failed', { tenant_id: tenantId, event: 'vts.reaction_failed', exc: err })
    return 'failed' as const
  })
}

/** What the bot says when a requested reaction didn't run; nothing when it did. */
export function vtsProblem(result: VtsResult, hotkeys: string[]): string | null {
  switch (result) {
    case 'done':
      return null
    case 'off':
      return 'VTube Studio reactions from chat are turned off.'
    case 'unknown':
      return hotkeys.length ? `No reaction by that name. Try: ${hotkeys.slice(0, 8).join(', ')}.` : 'No VTube Studio reactions are allowed yet.'
    case 'cooldown':
      return null // a burst of the same request runs once
    case 'offline':
      return 'VTube Studio isn’t connected right now.'
    case 'failed':
      return 'VTube Studio didn’t run that one.'
  }
}
