// The Windows companion app: pairing, its live connection, and answering what the streamer says.
//
// The app listens to the streamer's microphone and turns speech into text on the PC with Whisper,
// so no audio reaches the server. It sends only the words after the wake word (or everything
// said while push-to-talk was held). The server turns that into a stream command (clip, title,
// category) or an AI answer, and sends the text back for the app to read aloud.
//
// Protocol: the app opens /api/companion/ws and must send `hello {device_id, secret}` within five
// seconds. After that, JSON messages `{type, payload}` go both ways: `transcript` from the app,
// `reply` and `settings` from the server, and `ping`/`pong`. A device that is removed, or whose
// secret is wrong, is closed with code 4401 so the app knows to pair again.

import { randomInt, timingSafeEqual } from 'node:crypto'
import type { Server, ServerWebSocket, WebSocketHandler } from 'bun'
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { replyToChat } from './ai/conversation'
import { db, schema } from './db'
import { log } from './log'
import { RateLimiter, hashToken } from './security'
import { sendChatMessage } from './twitch/api'
import { parseNaturalCommand, runStreamCommand, streamRequestHelp } from './twitch/chatbot'
import * as oauth from './twitch/oauth'

export const COMPANION_PATH = '/api/companion/ws'
export const PAIRING_TTL_MS = 5 * 60 * 1000
/** Exposed so tests can shorten waits. */
export const companionTiming = { helloMs: 5_000 }
/** Closes the app's connection and tells it to pair again. */
export const CLOSE_UNPAIRED = 4401

// No 0/O or 1/I, so a code read off the screen is typed right.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** An eight-character code, shown as ABCD-EFGH. */
export const newPairingCode = () => Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')
export const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '')

export interface VoiceSettings {
  wake_word: string
  speak_replies: boolean
  post_to_chat: boolean
  share_log: boolean
}

export async function voiceSettings(tenantId: string): Promise<VoiceSettings> {
  const [row] = await db.select().from(schema.voiceSettings).where(eq(schema.voiceSettings.tenantId, tenantId))
  return { wake_word: row?.wakeWord ?? 'Assistant', speak_replies: row?.speakReplies ?? true, post_to_chat: row?.postToChat ?? false, share_log: row?.shareLog ?? false }
}

async function connection(tenantId: string, kind: 'broadcaster' | 'bot') {
  const c = schema.twitchConnections
  const [row] = await db
    .select()
    .from(c)
    .where(and(eq(c.tenantId, tenantId), eq(c.kind, kind), isNull(c.invalidReason)))
  return row
}

export interface VoiceAnswer {
  text: string
  kind: 'command' | 'answer' | 'error'
}

/** Turns one question or command from the streamer into what the bot says back. */
export async function answerStreamer(tenantId: string, text: string): Promise<VoiceAnswer> {
  const broadcaster = await connection(tenantId, 'broadcaster')
  const command = parseNaturalCommand(text)
  const help = command ? null : streamRequestHelp(text)
  let answer: VoiceAnswer
  if (help) return { kind: 'error', text: help }
  if (command) {
    if (!broadcaster) return { kind: 'error', text: 'Connect your channel account on the Twitch page first.' }
    const said = await runStreamCommand({ tenantId, broadcasterId: broadcaster.twitchUserId }, { login: broadcaster.login, name: broadcaster.login, via: 'voice' }, command)
    answer = { kind: 'command', text: said }
  } else {
    const outcome = await replyToChat({
      tenantId,
      author: `${broadcaster?.login ?? 'the streamer'} (the streamer, speaking on stream)`,
      text,
      source: 'voice',
      isSimulated: false,
      priority: 'high',
    })
    if (!outcome.reply) {
      log.warn('No voice reply', { tenant_id: tenantId, event: 'voice.no_reply', reason: outcome.error ?? outcome.withheldReason })
      return { kind: 'error', text: outcome.error ? 'I can’t answer right now. Check the dashboard.' : 'I’d better not answer that one.' }
    }
    answer = { kind: 'answer', text: outcome.reply }
  }
  if ((await voiceSettings(tenantId)).post_to_chat) await postToChat(tenantId, answer.text)
  return answer
}

async function postToChat(tenantId: string, text: string) {
  const [broadcaster, bot] = await Promise.all([connection(tenantId, 'broadcaster'), connection(tenantId, 'bot')])
  if (!broadcaster || !bot) return
  try {
    await sendChatMessage(await oauth.getAccessToken(tenantId, 'bot'), broadcaster.twitchUserId, bot.twitchUserId, text)
  } catch (err) {
    log.warn('Voice answer not posted to chat', { tenant_id: tenantId, event: 'voice.chat_failed', exc: err })
  }
}

// ---- The live connection ----

interface Conn {
  deviceId: string | null
  tenantId: string | null
  busy: boolean
  helloTimer: ReturnType<typeof setTimeout> | null
  /** Log lines shared by the app this minute, and when the minute started. */
  logs: { count: number; since: number }
  /** Whether the owner turned log sharing on; lines from an app that ignores it are dropped. */
  shareLog: boolean
}

/** Shared log lines per device per minute; the rest are dropped. */
export const COMPANION_LOG_LIMIT = 120

/** A line from the app's own log, shared when the streamer turned that on in the app. */
function shareLog(ws: ServerWebSocket<Conn>, payload: unknown) {
  const line = (payload as { line?: unknown } | null)?.line
  if (typeof line !== 'string' || !ws.data.shareLog) return
  const now = Date.now()
  if (now - ws.data.logs.since >= 60_000) ws.data.logs = { count: 0, since: now }
  if (++ws.data.logs.count > COMPANION_LOG_LIMIT) return
  // One line, no control characters, so a line can't pose as another log entry.
  // oxlint-disable-next-line no-control-regex
  const clean = line.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 500)
  log.info(`Companion log: ${clean}`, { tenant_id: ws.data.tenantId, device_id: ws.data.deviceId, event: 'companion.log' })
}

const live = new Map<string, ServerWebSocket<Conn>>()
// Questions per device: plenty for a stream, but a leaked secret can't burn the budget quickly.
const transcriptLimiter = new RateLimiter(30, 10 * 60 * 1000)

const Hello = z.object({ device_id: z.uuid(), secret: z.string().min(1).max(200), version: z.string().max(40).optional() })
const Transcript = z.object({ request_id: z.string().min(1).max(64), text: z.string().trim().min(1).max(1000), via: z.enum(['wake_word', 'push_to_talk']).optional() })

const send = (ws: ServerWebSocket<Conn>, type: string, payload: unknown = {}) => ws.send(JSON.stringify({ type, payload }))

export function upgradeCompanion(req: Request, server: Server<Conn>): boolean {
  if (new URL(req.url).pathname !== COMPANION_PATH) return false
  return server.upgrade(req, { data: { deviceId: null, tenantId: null, busy: false, helloTimer: null, logs: { count: 0, since: 0 }, shareLog: false } })
}

/** Paired devices of a channel that are connected right now. */
export const connectedDevices = (tenantId: string) => new Set([...live.values()].filter((ws) => ws.data.tenantId === tenantId).map((ws) => ws.data.deviceId!))

/** Disconnects a device that was removed from the dashboard. */
export function closeDevice(deviceId: string) {
  live.get(deviceId)?.close(CLOSE_UNPAIRED, 'Removed from the dashboard')
}

/** Sends changed voice settings to the channel's connected apps. */
export async function pushSettings(tenantId: string) {
  const settings = await voiceSettings(tenantId)
  for (const ws of live.values()) {
    if (ws.data.tenantId !== tenantId) continue
    ws.data.shareLog = settings.share_log
    send(ws, 'settings', settings)
  }
}

async function hello(ws: ServerWebSocket<Conn>, payload: unknown) {
  const parsed = Hello.safeParse(payload)
  const [device] = parsed.success ? await db.select().from(schema.companionDevices).where(eq(schema.companionDevices.id, parsed.data.device_id)) : []
  if (!device || !timingSafeEqual(device.secretHash, hashToken(parsed.data!.secret))) {
    ws.close(CLOSE_UNPAIRED, 'Not paired')
    return
  }
  if (ws.data.helloTimer) clearTimeout(ws.data.helloTimer)
  ws.data.deviceId = device.id
  ws.data.tenantId = device.tenantId
  // One connection per device: a newer one replaces the old.
  const previous = live.get(device.id)
  live.set(device.id, ws)
  previous?.close(4000, 'Replaced by a newer connection')
  await db.update(schema.companionDevices).set({ lastSeenAt: new Date() }).where(eq(schema.companionDevices.id, device.id))
  const [tenant] = await db.select({ name: schema.tenants.name }).from(schema.tenants).where(eq(schema.tenants.id, device.tenantId))
  log.info('Companion connected', { tenant_id: device.tenantId, event: 'companion.connected', version: parsed.data!.version })
  const settings = await voiceSettings(device.tenantId)
  ws.data.shareLog = settings.share_log
  send(ws, 'welcome', { channel: tenant?.name ?? '', settings })
}

async function transcript(ws: ServerWebSocket<Conn>, payload: unknown) {
  const parsed = Transcript.safeParse(payload)
  if (!parsed.success) {
    send(ws, 'error', { message: 'Invalid transcript' })
    return
  }
  const { request_id: requestId, text } = parsed.data
  const tenantId = ws.data.tenantId!
  // One question at a time, so a burst of mishears can't queue up answers.
  if (ws.data.busy) {
    send(ws, 'reply', { request_id: requestId, text: 'Still working on the last one.', kind: 'error', speak: false })
    return
  }
  if (!(await transcriptLimiter.allow(`voice:${ws.data.deviceId}`))) {
    send(ws, 'reply', { request_id: requestId, text: 'That’s a lot of questions. Give me a few minutes.', kind: 'error', speak: true })
    return
  }
  ws.data.busy = true
  try {
    await db.update(schema.companionDevices).set({ lastSeenAt: new Date() }).where(eq(schema.companionDevices.id, ws.data.deviceId!))
    const answer = await answerStreamer(tenantId, text)
    const { speak_replies } = await voiceSettings(tenantId)
    send(ws, 'reply', { request_id: requestId, text: answer.text, kind: answer.kind, speak: speak_replies })
  } catch (err) {
    log.error('Voice request failed', { tenant_id: tenantId, event: 'voice.failed', exc: err })
    send(ws, 'reply', { request_id: requestId, text: 'Something went wrong. Try again.', kind: 'error', speak: true })
  } finally {
    ws.data.busy = false
  }
}

export const companionSocket: WebSocketHandler<Conn> = {
  idleTimeout: 60, // the app pings every 20 seconds
  open(ws) {
    ws.data.helloTimer = setTimeout(() => ws.close(CLOSE_UNPAIRED, 'No hello'), companionTiming.helloMs)
  },
  async message(ws, raw) {
    let msg: { type?: string; payload?: unknown }
    try {
      msg = JSON.parse(String(raw))
    } catch {
      ws.close(4002, 'Invalid JSON')
      return
    }
    if (!ws.data.deviceId) {
      if (msg.type === 'hello') await hello(ws, msg.payload)
      else ws.close(CLOSE_UNPAIRED, 'Say hello first')
      return
    }
    if (msg.type === 'ping') send(ws, 'pong')
    else if (msg.type === 'transcript') await transcript(ws, msg.payload)
    else if (msg.type === 'log') shareLog(ws, msg.payload)
  },
  close(ws) {
    if (ws.data.helloTimer) clearTimeout(ws.data.helloTimer)
    if (ws.data.deviceId && live.get(ws.data.deviceId) === ws) live.delete(ws.data.deviceId)
  },
}
