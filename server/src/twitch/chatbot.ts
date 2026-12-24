// Live Twitch chat: reads each enabled channel's chat over EventSub and replies as the bot.
//
// Every message from a viewer is stored (it becomes context for later replies). The bot
// replies when someone mentions it or replies to it, and otherwise joins in on a small share
// of messages. Cooldowns, a bounded queue, and dropping stale messages keep it from flooding
// chat, including right after a reconnect.

import { and, eq, inArray, isNull } from 'drizzle-orm'
import { replyToChat } from '../ai/conversation'
import { db, schema } from '../db'
import { announceClip } from '../discord'
import { log } from '../log'
import { HelixError, createClip, findCategory, findChannel, getClip, getStreamInfo, sendChatMessage, sendShoutout, subscribeToChat, subscribeToRaids, updateChannel } from './api'
import { EVENTSUB_URL, EventSubSocket, type Metadata, type SocketState } from './eventsub'
import * as oauth from './oauth'
import { type ChatRule, type Command, type RolePeople, allowedBy, ruleFor } from '../permissions'
import { forgetStreamInfo, streamInfo } from './stream'
import { afterReply, matchHotkey, react, reactionsFor, vtsProblem, vtsSettings } from '../vts'

/** Messages older than this when they would be answered are left alone. */
export const STALE_MS = 30_000
/** At most this many replies wait per channel; more are dropped. */
export const MAX_QUEUED = 3
/** Never two replies closer together than this, whatever the settings. */
export const MIN_GAP_MS = 2_000

export interface ChatContext {
  tenantId: string
  broadcasterId: string
  botId: string
  botLogin: string
}

/** The parts of a channel.chat.message event the bot uses. */
export interface ChatEvent {
  message_id: string
  chatter_user_id: string
  chatter_user_login: string
  chatter_user_name: string
  message: { text: string; fragments?: { type: string; mention?: { user_id: string } | null }[] }
  reply?: { parent_user_id: string } | null
  source_broadcaster_user_id?: string | null
  badges?: { set_id: string }[]
}

export type Decision =
  | 'own_message'
  | 'shared_chat'
  | 'ignored_user'
  | 'command'
  | 'duplicate'
  | 'stored' // kept as context, no reply
  | 'queued'
  | 'stream_command' // the streamer or a mod changed (or asked for) the title or category
  | 'vts_command' // someone allowed asked for a VTube Studio reaction

/** Per-channel pacing. In memory: the bot runs in one server instance. */
interface Pace {
  lastReplyAt: number // when the last reply was claimed, for cooldowns
  lastSentAt: number // when the last reply reached Twitch, for the minimum gap
  userLastReplyAt: Map<string, number>
  pending: number
  chain: Promise<void>
}

/** Exposed so tests can control time and randomness. */
export const chatbotDeps = { now: () => Date.now(), random: () => Math.random(), sleep: (ms: number) => Bun.sleep(ms), eventsubUrl: EVENTSUB_URL }

const paces = new Map<string, Pace>()
/** Forgets pacing and clip cooldowns, for tests. */
export const resetPacing = () => {
  paces.clear()
  lastClipAt.clear()
}
const paceFor = (tenantId: string) => {
  let p = paces.get(tenantId)
  if (!p) paces.set(tenantId, (p = { lastReplyAt: 0, lastSentAt: 0, userLastReplyAt: new Map(), pending: 0, chain: Promise.resolve() }))
  return p
}

export const mentionsBot = (ctx: ChatContext, e: ChatEvent) =>
  e.reply?.parent_user_id === ctx.botId ||
  !!e.message.fragments?.some((f) => f.type === 'mention' && f.mention?.user_id === ctx.botId) ||
  new RegExp(`(^|\\W)@${ctx.botLogin}\\b`, 'i').test(e.message.text)

/** Twitch's title limit. */
export const TITLE_MAX = 140

/** One clip per channel this often, so a burst of "clip that" makes one clip. */
export const CLIP_COOLDOWN_MS = 30_000
/** How often, and how many times, to check that Twitch finished a clip (Twitch says ~15 s max). */
export const CLIP_POLL = { everyMs: 2_000, tries: 8 }
const lastClipAt = new Map<string, number>()

export interface StreamCommand {
  kind: 'title' | 'category' | 'clip' | 'shoutout'
  value: string // empty: report the current one (ignored for clips); for shoutouts, the channel
}

/** A Twitch login as people type or say it: "@name", "name!". */
const channelName = (s: string) => s.trim().replace(/^@/, '').replace(/[\s.!?,]+$/, '').toLowerCase()
const LOGIN = /^[a-z0-9_]{2,25}$/

/**
 * "@bot title New title", "@bot category Just Chatting" (or "game"), "@bot clip", or the same in
 * plain words, such as "@bot please change the title to …". Must start with the mention.
 */
export function parseStreamCommand(ctx: ChatContext, text: string): StreamCommand | null {
  const m = /^@(\w+)[,:]?\s+([\s\S]*)$/i.exec(text.trim())
  if (!m || m[1]!.toLowerCase() !== ctx.botLogin.toLowerCase()) return null
  const short = /^(title|category|game|clip|shoutout|shout-out|so)\b[,:!.]?\s*([\s\S]*)$/i.exec(m[2]!)
  if (!short) return parseNaturalCommand(m[2]!)
  const word = short[1]!.toLowerCase()
  if (word === 'shoutout' || word === 'shout-out' || word === 'so') return { kind: 'shoutout', value: channelName(short[2]!) }
  return { kind: word === 'title' || word === 'clip' ? word : 'category', value: short[2]!.trim() }
}

const tail = /[\s.!?,]*$/
const STRAY = '(?:[\\w\'’]+[\\s,]+){0,3}?'
const CHANGE = '(?:change[sd]?|set|update[sd]?|switch(?:ed)?|make|rename[sd]?)'

/**
 * For a request about the title, category, or a clip that didn't parse as a command: how to
 * say it so it works. It never goes to the AI, which could claim it made the change.
 */
export function streamRequestHelp(text: string): string | null {
  if (/\b(?:give|send)\b[\s\S]*?\bshout[\s-]?out\b/i.test(text)) return 'I didn’t send a shoutout. Say “shoutout”, then the channel’s name.'
  const m = /\b(?:change[sd]?|set|update[sd]?|switch(?:ed)?|rename[sd]?|make|create|take|grab)\b[\s\S]*?\b(title|category|game|clip)\b/i.exec(text)
  if (!m) return null
  const word = m[1]!.toLowerCase()
  if (word === 'clip') return 'I didn’t make a clip. Say “clip that” to make one.'
  if (word === 'title') return 'I didn’t change the title. Say “change the title to”, then the new title.'
  return 'I didn’t change the category. Say “set the category to”, then the game.'
}
const unquote = (s: string) => s.trim().replace(tail, '').replace(/^["“'‘](.*)["”'’]$/, '$1').trim()

/**
 * Stream changes asked for in plain words, as the streamer says them out loud (in the words
 * Whisper writes down) or as someone writes them to the bot in chat:
 * "clip that", "can you change the title to …", "set the category to …", "what's the title?".
 */
export function parseNaturalCommand(text: string): StreamCommand | null {
  // Polite openings and a closing ", please" are not part of the request.
  const t = text
    .trim()
    .replace(/^[\s,.!?:;]+/, '')
    .replace(/^(?:(?:hey|okay|ok|so|um|uh|please|(?:can|could|would|will)\s+you|go\s+ahead\s+and)[\s,]+)+/i, '')
    .replace(/,\s*please[\s.!?]*$/i, '')
  if (/^(?:(?:make|create|take|grab)\s+)?(?:a\s+)?clip(?:\s+(?:that|this|it))?(?:\s+please)?[\s.!]*$/i.test(t)) return { kind: 'clip', value: '' }
  // Up to three stray words before the verb ("freaking change…"), and the verb as Whisper may
  // mishear it ("changed the title to…"), still count.
  let m = new RegExp(`^${STRAY}${CHANGE}\\s+(?:the\\s+)?(?:stream\\s+)?title\\s+to\\s+([\\s\\S]+)$`, 'i').exec(t)
  if (m) return { kind: 'title', value: unquote(m[1]!) }
  m = new RegExp(`^${STRAY}${CHANGE}\\s+(?:the\\s+)?(?:stream\\s+)?(?:category|game)\\s+to\\s+([\\s\\S]+)$`, 'i').exec(t)
  if (m) return { kind: 'category', value: unquote(m[1]!) }
  if (/^what(?:'s|\s+is)\s+the\s+(?:stream\s+)?title[\s?.!]*$/i.test(t)) return { kind: 'title', value: '' }
  if (/^what(?:'s|\s+is)\s+the\s+(?:stream\s+)?category[\s?.!]*$/i.test(t)) return { kind: 'category', value: '' }
  // "shout out @name", "give a shoutout to name", "give name a shoutout".
  m = new RegExp(`^${STRAY}(?:(?:give|send|do)\\s+(?:a\\s+)?)?shout[\\s-]?out(?:\\s+to)?\\s+(@?[\\w]+)${tail.source}`, 'i').exec(t)
  m ??= /^give\s+(@?\w+)\s+a\s+shout[\s-]?out[\s.!]*$/i.exec(t)
  if (m && LOGIN.test(channelName(m[1]!))) return { kind: 'shoutout', value: channelName(m[1]!) }
  return null
}

/** Who asked for a stream change, for the activity log and the Discord post. */
export interface Requester {
  login: string
  name: string
  via: 'chat' | 'voice' | 'raid'
}

/** Makes a clip and waits until Twitch confirms it exists. */
async function makeClip(ctx: Pick<ChatContext, 'tenantId' | 'broadcasterId'>, by: Requester): Promise<string> {
  const now = chatbotDeps.now()
  if (now - (lastClipAt.get(ctx.tenantId) ?? 0) < CLIP_COOLDOWN_MS) return 'A clip was just made. Give it a few seconds before the next one.'
  const info = await streamInfo(ctx.tenantId)
  if (info && !info.live) return 'Clips only work while the stream is live.'
  lastClipAt.set(ctx.tenantId, now)
  const token = await oauth.getAccessToken(ctx.tenantId, 'broadcaster')
  let id: string
  try {
    id = await createClip(token, ctx.broadcasterId)
  } catch (err) {
    lastClipAt.delete(ctx.tenantId)
    // Twitch answers 404 when the channel is offline or clips are turned off for it.
    if (err instanceof HelixError && err.status === 404) return 'Twitch couldn’t make a clip. The stream needs to be live with clips turned on.'
    throw err
  }
  for (let i = 0; i < CLIP_POLL.tries; i++) {
    await chatbotDeps.sleep(CLIP_POLL.everyMs)
    const url = await getClip(token, id)
    if (url) {
      await db.insert(schema.auditLogs).values({
        action: 'stream.clip_created',
        actorUserId: null,
        tenantId: ctx.tenantId,
        details: { clip_id: id, url, by: by.login, via: by.via },
      })
      // Posting to Discord can't hold up the chat confirmation or fail it.
      void announceClip(ctx.tenantId, by.name || by.login, url)
      return `Clip made: ${url}`
    }
  }
  return 'Twitch started the clip but didn’t finish it. Try again in a moment.'
}

/**
 * Says where to find a channel in chat, and adds Twitch's own shoutout card when it can. The
 * chat message goes out even when Twitch refuses the card (offline, or its cooldowns).
 */
async function shoutout(ctx: Pick<ChatContext, 'tenantId' | 'broadcasterId'>, by: Requester, login: string): Promise<string> {
  const [settings] = await db.select({ on: schema.chatSettings.shoutoutsEnabled }).from(schema.chatSettings).where(eq(schema.chatSettings.tenantId, ctx.tenantId))
  if (!settings?.on) return 'Shoutouts are turned off. The streamer can turn them on from the Twitch page on the dashboard.'
  if (!LOGIN.test(login)) return 'Say “shoutout”, then the channel’s name.'
  const token = await oauth.getAccessToken(ctx.tenantId, 'broadcaster')
  const target = await findChannel(token, login)
  if (!target) return `No Twitch channel is named ${login}.`
  if (target.id === ctx.broadcasterId) return 'That’s this channel.'
  const c = schema.twitchConnections
  const [conn] = await db.select({ scopes: c.scopes }).from(c).where(and(eq(c.tenantId, ctx.tenantId), eq(c.kind, 'broadcaster')))
  let card = true
  let note = ''
  if (!conn?.scopes.includes(oauth.SHOUTOUT_SCOPE)) {
    card = false
    note = ' (For Twitch’s shoutout card too, the streamer needs to reconnect their channel account.)'
  } else {
    try {
      await sendShoutout(token, ctx.broadcasterId, target.id)
    } catch (err) {
      if (!(err instanceof HelixError) || err.status >= 500) throw err
      card = false
      // Twitch: 400 when the stream is offline, 429 for its 2-minute and 1-hour cooldowns.
      note =
        err.status === 429
          ? ' (Twitch’s shoutout card is cooling down, so this one is chat only.)'
          : err.status === 400
            ? ' (Twitch’s shoutout card only works while the stream is live.)'
            : ' (Twitch didn’t allow its shoutout card for that channel.)'
    }
  }
  await db.insert(schema.auditLogs).values({
    action: 'stream.shoutout',
    actorUserId: null,
    tenantId: ctx.tenantId,
    details: { to: target.login, twitch_card: card, by: by.login, via: by.via },
  })
  const game = target.game ? ` They were last streaming ${target.game}.` : ''
  return `Go check out ${target.name} at https://twitch.tv/${target.login}!${game}${note}`
}

/** Twitch usernames and linked Twitch accounts of each custom role used by a rule. */
async function rolePeople(tenantId: string, roleIds: string[]): Promise<RolePeople> {
  const people: RolePeople = new Map()
  if (!roleIds.length) return people
  const roles = await db
    .select({ id: schema.teamRoles.id, logins: schema.teamRoles.twitchLogins })
    .from(schema.teamRoles)
    .where(and(eq(schema.teamRoles.tenantId, tenantId), inArray(schema.teamRoles.id, roleIds)))
  for (const r of roles) people.set(r.id, { logins: new Set(r.logins), twitchIds: new Set() })
  // Dashboard members holding the role count by their linked Twitch account (Sign in with Twitch).
  const linked = await db
    .select({ roleId: schema.memberships.teamRoleId, twitchId: schema.account.accountId })
    .from(schema.memberships)
    .innerJoin(schema.account, and(eq(schema.account.userId, schema.memberships.userId), eq(schema.account.providerId, 'twitch')))
    .where(and(eq(schema.memberships.tenantId, tenantId), inArray(schema.memberships.teamRoleId, roleIds)))
  for (const l of linked) people.get(l.roleId!)?.twitchIds.add(l.twitchId)
  return people
}

/** Whether this chatter may use a command, under the streamer's rule for it (see permissions.ts). */
async function allows(ctx: ChatContext, e: ChatEvent, rule: ChatRule): Promise<boolean> {
  const who = { isBroadcaster: e.chatter_user_id === ctx.broadcasterId, badges: (e.badges ?? []).map((b) => b.set_id), login: e.chatter_user_login, userId: e.chatter_user_id }
  // Most checks need no lookup: a badge already allows it, or the rule names no roles.
  const byBadge = allowedBy({ ...rule, roles: [] }, who, new Map())
  if (byBadge || !rule.roles.length) return byBadge
  return allowedBy(rule, who, await rolePeople(ctx.tenantId, rule.roles))
}

const RECONNECT = 'I can’t change the stream yet. The streamer needs to reconnect their channel account on the Stream Assistant dashboard.'

/** Runs a title, category, or clip command and returns what the bot should say. */
export async function runStreamCommand(ctx: Pick<ChatContext, 'tenantId' | 'broadcasterId'>, by: Requester, cmd: StreamCommand): Promise<string> {
  try {
    if (cmd.kind === 'clip') return await makeClip(ctx, by)
    if (cmd.kind === 'shoutout') return await shoutout(ctx, by, cmd.value)
    const token = await oauth.getAccessToken(ctx.tenantId, 'broadcaster')
    if (!cmd.value) {
      const info = await getStreamInfo(token, ctx.broadcasterId)
      return cmd.kind === 'title' ? `The title is: ${info.title || '(none)'}` : `The category is ${info.category || 'not set'}.`
    }
    let said: string
    let details: Record<string, unknown>
    if (cmd.kind === 'title') {
      if (cmd.value.length > TITLE_MAX) return `Titles can be at most ${TITLE_MAX} characters. That one is ${cmd.value.length}.`
      await updateChannel(token, ctx.broadcasterId, { title: cmd.value })
      said = `Title updated: ${cmd.value}`
      details = { title: cmd.value }
    } else {
      const category = await findCategory(token, cmd.value)
      if (!category) return `No Twitch category matches “${cmd.value}”.`
      await updateChannel(token, ctx.broadcasterId, { game_id: category.id })
      said = `Category set to ${category.name}.`
      details = { category: category.name }
    }
    forgetStreamInfo(ctx.tenantId)
    await db.insert(schema.auditLogs).values({
      action: cmd.kind === 'title' ? 'stream.title_changed' : 'stream.category_changed',
      actorUserId: null,
      tenantId: ctx.tenantId,
      details: { ...details, by: by.login, via: by.via },
    })
    return said
  } catch (err) {
    // Only report success after Twitch confirms it; say what went wrong otherwise.
    if (err instanceof oauth.TwitchAuthError || (err instanceof HelixError && (err.status === 401 || err.status === 403))) return RECONNECT
    log.warn('Stream command failed', { tenant_id: ctx.tenantId, event: 'chat.stream_command_failed', exc: err })
    return 'Twitch didn’t accept that change. Try again in a moment.'
  }
}

async function answerStreamCommand(ctx: ChatContext, e: ChatEvent, cmd: StreamCommand) {
  const text = await runStreamCommand(ctx, { login: e.chatter_user_login, name: e.chatter_user_name, via: 'chat' }, cmd)
  await postBotMessage(ctx, text, e.message_id)
}

/**
 * "@bot vts Spin", or "@bot spin" when chat reactions are on and Spin is an allowed hotkey.
 * Null when the message isn't one; hotkey is null for an explicit "vts" naming no allowed hotkey.
 */
async function parseVtsCommand(ctx: ChatContext, text: string): Promise<{ hotkey: string | null; hotkeys: string[] } | null> {
  const m = /^@(\w+)[,:]?\s+([\s\S]*)$/i.exec(text.trim())
  if (!m || m[1]!.toLowerCase() !== ctx.botLogin.toLowerCase()) return null
  const s = await vtsSettings(ctx.tenantId)
  const explicit = /^vts\b[,:!.]?\s*([\s\S]*)$/i.exec(m[2]!)
  if (explicit) return { hotkey: matchHotkey(s.hotkeys, explicit[1]!), hotkeys: s.hotkeys }
  if (!s.enabled || !s.onChat) return null
  const hotkey = matchHotkey(s.hotkeys, m[2]!)
  return hotkey ? { hotkey, hotkeys: s.hotkeys } : null
}

/** Runs a reaction asked for in chat. Says something only when it didn't run. */
async function answerVtsCommand(ctx: ChatContext, e: ChatEvent, cmd: { hotkey: string | null; hotkeys: string[] }) {
  const problem = vtsProblem(await react(ctx.tenantId, cmd.hotkey ?? '', 'chat'), cmd.hotkeys)
  if (problem) await postBotMessage(ctx, problem, e.message_id)
}

/** The parts of a channel.raid event the bot uses. */
export interface RaidEvent {
  from_broadcaster_user_id: string
  from_broadcaster_user_login: string
  from_broadcaster_user_name: string
  viewers: number
}

/** Shouts out a raider, when the streamer turned on shoutouts and raid shoutouts. */
export async function handleRaid(ctx: ChatContext, e: RaidEvent, sentAt: Date): Promise<'off' | 'stale' | 'shouted'> {
  const [settings] = await db.select().from(schema.chatSettings).where(eq(schema.chatSettings.tenantId, ctx.tenantId))
  if (!settings?.shoutoutsEnabled || !settings.autoShoutoutRaids) return 'off'
  if (chatbotDeps.now() - sentAt.getTime() > STALE_MS) return 'stale'
  const by: Requester = { login: e.from_broadcaster_user_login, name: e.from_broadcaster_user_name, via: 'raid' }
  const text = await runStreamCommand(ctx, by, { kind: 'shoutout', value: e.from_broadcaster_user_login })
  await postBotMessage(ctx, `Thanks for the raid with ${e.viewers} ${e.viewers === 1 ? 'viewer' : 'viewers'}! ${text}`)
  return 'shouted'
}

/** Posts as the bot and keeps it in the recent messages, marked when Twitch drops it. */
export async function postBotMessage(ctx: Pick<ChatContext, 'tenantId' | 'broadcasterId' | 'botId' | 'botLogin'>, text: string, replyTo?: string) {
  const [row] = await db
    .insert(schema.chatMessages)
    .values({ tenantId: ctx.tenantId, source: 'assistant', authorName: ctx.botLogin, content: text })
    .returning({ id: schema.chatMessages.id })
  const m = schema.chatMessages
  try {
    const result = await sendChatMessage(await oauth.getAccessToken(ctx.tenantId, 'bot'), ctx.broadcasterId, ctx.botId, text, replyTo)
    if (result.sent) await db.update(m).set({ externalId: result.messageId }).where(eq(m.id, row!.id))
    else await db.update(m).set({ deliveryError: result.reason }).where(eq(m.id, row!.id))
  } catch (err) {
    await db.update(m).set({ deliveryError: (err as Error).message.slice(0, 200) }).where(eq(m.id, row!.id))
    throw err
  }
}

/**
 * Handles one chat message. Returns what it decided; when it queues a reply, `done`
 * settles once the reply was sent or given up.
 */
export async function handleChatMessage(ctx: ChatContext, e: ChatEvent, sentAt: Date): Promise<{ decision: Decision; done?: Promise<void> }> {
  // Our own messages echo back through EventSub; answering them would loop.
  if (e.chatter_user_id === ctx.botId) return { decision: 'own_message' }
  // In a Shared Chat session, messages from the partner channels arrive too. They are answered
  // only when the streamer turned that on, and never run stream commands.
  const partner = !!e.source_broadcaster_user_id && e.source_broadcaster_user_id !== ctx.broadcasterId
  const [settings] = await db.select().from(schema.chatSettings).where(eq(schema.chatSettings.tenantId, ctx.tenantId))
  if (partner && !settings?.replyToSharedChat) return { decision: 'shared_chat' }
  if (!settings) return { decision: 'stored' }
  if (settings.ignoredUsers.includes(e.chatter_user_login.toLowerCase())) return { decision: 'ignored_user' }
  const text = e.message.text.trim()
  if (text.startsWith('!')) return { decision: 'command' } // for other bots

  const [incoming] = await db
    .insert(schema.chatMessages)
    .values({ tenantId: ctx.tenantId, source: 'twitch_chat', authorName: e.chatter_user_name.slice(0, 100), content: text, externalId: e.message_id })
    .onConflictDoNothing()
    .returning({ id: schema.chatMessages.id, createdAt: schema.chatMessages.createdAt })
  if (!incoming) return { decision: 'duplicate' }

  const now = chatbotDeps.now()
  // An old message, such as one delivered late after a reconnect, is never acted on.
  if (now - sentAt.getTime() > STALE_MS) return { decision: 'stored' }
  // Title and category commands work even while replies are paused: they were asked for directly.
  const command = partner ? null : parseStreamCommand(ctx, text)
  if (command && (await allows(ctx, e, ruleFor(settings.access, command.kind as Command)))) {
    return { decision: 'stream_command', done: answerStreamCommand(ctx, e, command) }
  }
  const vts = partner ? null : await parseVtsCommand(ctx, text)
  if (vts && (await allows(ctx, e, ruleFor(settings.access, 'vts')))) {
    return { decision: 'vts_command', done: answerVtsCommand(ctx, e, vts) }
  }
  if (!settings.enabled || (settings.pausedUntil && settings.pausedUntil.getTime() > now)) return { decision: 'stored' }
  // The streamer can limit replies to subscribers, VIPs, or moderators. Others stay context.
  if (!(await allows(ctx, e, ruleFor(settings.access, 'replies')))) return { decision: 'stored' }

  const pace = paceFor(ctx.tenantId)
  const mentioned = settings.replyToMentions && mentionsBot(ctx, e)
  const userLast = pace.userLastReplyAt.get(e.chatter_user_id) ?? 0
  if (now - userLast < settings.userCooldownSeconds * 1000) return { decision: 'stored' }
  if (mentioned) {
    if (pace.pending >= MAX_QUEUED) return { decision: 'stored' }
  } else {
    // Unprompted replies only when nothing else is waiting and the channel cooldown passed.
    if (pace.pending > 0 || now - pace.lastReplyAt < settings.cooldownSeconds * 1000) return { decision: 'stored' }
    if (chatbotDeps.random() * 100 >= settings.randomReplyPct) return { decision: 'stored' }
  }

  // Claim the slot now, so messages arriving meanwhile see the cooldown.
  pace.userLastReplyAt.set(e.chatter_user_id, now)
  pace.lastReplyAt = now
  pace.pending++
  const done = (pace.chain = pace.chain.then(async () => {
    try {
      await deliverReply(ctx, e, incoming, sentAt, mentioned, pace)
    } catch (err) {
      log.error('Chat reply failed', { tenant_id: ctx.tenantId, event: 'chat.reply_failed', exc: err })
    } finally {
      pace.pending--
    }
  }))
  return { decision: 'queued', done }
}

async function deliverReply(ctx: ChatContext, e: ChatEvent, incoming: { id: string; createdAt: Date }, sentAt: Date, mentioned: boolean, pace: Pace) {
  // A queued reply that waited too long would answer an old conversation.
  if (chatbotDeps.now() - sentAt.getTime() > STALE_MS) return
  const wait = pace.lastSentAt + MIN_GAP_MS - chatbotDeps.now()
  if (wait > 0) await chatbotDeps.sleep(wait)

  const outcome = await replyToChat({
    tenantId: ctx.tenantId,
    author: e.chatter_user_name,
    text: e.message.text.trim(),
    source: 'twitch_chat',
    isSimulated: false,
    incoming,
    reactions: await reactionsFor(ctx.tenantId),
  })
  if (!outcome.reply || !outcome.replyMessageId) {
    if (outcome.error) log.warn('No chat reply', { tenant_id: ctx.tenantId, event: 'chat.no_reply', reason: outcome.error })
    return
  }
  const m = schema.chatMessages
  try {
    const token = await oauth.getAccessToken(ctx.tenantId, 'bot')
    // A partner channel's message may not be threadable from this channel, so name the viewer instead.
    const partner = !!e.source_broadcaster_user_id && e.source_broadcaster_user_id !== ctx.broadcasterId
    const text = partner ? `@${e.chatter_user_login} ${outcome.reply}`.slice(0, 500) : outcome.reply
    const result = await sendChatMessage(token, ctx.broadcasterId, ctx.botId, text, mentioned && !partner ? e.message_id : undefined)
    pace.lastSentAt = chatbotDeps.now()
    if (result.sent) void afterReply(ctx.tenantId, outcome.reaction)
    if (result.sent) await db.update(m).set({ externalId: result.messageId }).where(eq(m.id, outcome.replyMessageId))
    else await db.update(m).set({ deliveryError: result.reason }).where(eq(m.id, outcome.replyMessageId))
  } catch (err) {
    await db.update(m).set({ deliveryError: (err as Error).message.slice(0, 200) }).where(eq(m.id, outcome.replyMessageId))
    throw err
  }
}

export interface BotStatus {
  state: SocketState | 'off'
  detail: string | null
  since: string
}

interface Running {
  ctx: ChatContext
  socket: EventSubSocket
  status: BotStatus
  /** The current EventSub session, and the one raids were subscribed on. */
  sessionId: string | null
  raidSession: string | null
}

/** Keeps one EventSub connection per channel that has chat replies turned on. */
export class ChatBots {
  private running = new Map<string, Running>()
  private closed = false

  status(tenantId: string): BotStatus | null {
    return this.running.get(tenantId)?.status ?? null
  }

  /** Channels whose Twitch chat the bot is reading right now. */
  connectedCount(): number {
    let n = 0
    for (const r of this.running.values()) if (r.status.state === 'connected') n++
    return n
  }

  /** Starts and stops connections to match the database. Safe to call any time. */
  async sync(): Promise<void> {
    const c = schema.twitchConnections
    const s = schema.chatSettings
    const rows = await db
      .select({ tenantId: s.tenantId, kind: c.kind, twitchUserId: c.twitchUserId, login: c.login, scopes: c.scopes })
      .from(s)
      .innerJoin(c, and(eq(c.tenantId, s.tenantId), isNull(c.invalidReason)))
      .where(eq(s.enabled, true))
    // A sync that was mid-query when the server began shutting down must not reconnect.
    if (this.closed) return
    const wanted = new Map<string, ChatContext>()
    for (const tenantId of new Set(rows.map((r) => r.tenantId))) {
      const broadcaster = rows.find((r) => r.tenantId === tenantId && r.kind === 'broadcaster')
      const bot = rows.find((r) => r.tenantId === tenantId && r.kind === 'bot')
      if (!broadcaster || !bot || oauth.missingScopes(bot).length) continue
      wanted.set(tenantId, { tenantId, broadcasterId: broadcaster.twitchUserId, botId: bot.twitchUserId, botLogin: bot.login })
    }
    for (const [tenantId, r] of this.running) {
      const next = wanted.get(tenantId)
      if (!next || next.botId !== r.ctx.botId || next.broadcasterId !== r.ctx.broadcasterId) this.stop(tenantId)
    }
    for (const [tenantId, ctx] of wanted) if (!this.running.has(tenantId)) this.start(ctx)
  }

  private start(ctx: ChatContext) {
    const entry: Running = { ctx, status: { state: 'connecting', detail: null, since: new Date().toISOString() }, socket: null!, sessionId: null, raidSession: null }
    entry.socket = new EventSubSocket(
      {
        onWelcome: async (sessionId) => {
          entry.sessionId = sessionId
          await subscribeToChat(await oauth.getAccessToken(ctx.tenantId, 'bot'), sessionId, ctx.broadcasterId, ctx.botId)
          await this.followRaids(entry)
        },
        onState: (state, detail) => {
          entry.status = { state, detail: detail ?? null, since: new Date().toISOString() }
          log.info(`Chat bot ${state}`, { tenant_id: ctx.tenantId, event: `chat.${state}`, detail })
        },
        onNotification: (meta: Metadata, payload) => {
          if (meta.subscription_type === 'channel.raid') {
            handleRaid(ctx, payload.event as RaidEvent, new Date(meta.message_timestamp)).catch((err) =>
              log.error('Raid handling failed', { tenant_id: ctx.tenantId, event: 'chat.raid_failed', exc: err }),
            )
            return
          }
          if (meta.subscription_type !== 'channel.chat.message') return
          handleChatMessage(ctx, payload.event as ChatEvent, new Date(meta.message_timestamp)).catch((err) =>
            log.error('Chat message handling failed', { tenant_id: ctx.tenantId, event: 'chat.handle_failed', exc: err }),
          )
        },
      },
      chatbotDeps.eventsubUrl,
    )
    this.running.set(ctx.tenantId, entry)
    entry.socket.start()
  }

  /** Subscribes to raids once raid shoutouts are on. A failure leaves chat working. */
  private async followRaids(entry: Running) {
    const sessionId = entry.sessionId
    if (!sessionId || entry.raidSession === sessionId) return
    const [settings] = await db.select().from(schema.chatSettings).where(eq(schema.chatSettings.tenantId, entry.ctx.tenantId))
    if (!settings?.shoutoutsEnabled || !settings.autoShoutoutRaids) return
    try {
      await subscribeToRaids(await oauth.getAccessToken(entry.ctx.tenantId, 'bot'), sessionId, entry.ctx.broadcasterId)
      entry.raidSession = sessionId
    } catch (err) {
      log.warn('Could not follow raids', { tenant_id: entry.ctx.tenantId, event: 'chat.raid_subscribe_failed', exc: err })
    }
  }

  /** After the settings change: starts following raids if raid shoutouts were just turned on. */
  async settingsChanged(tenantId: string) {
    const entry = this.running.get(tenantId)
    if (entry) await this.followRaids(entry)
  }

  stop(tenantId: string) {
    this.running.get(tenantId)?.socket.stop()
    this.running.delete(tenantId)
  }

  stopAll() {
    for (const tenantId of this.running.keys()) this.stop(tenantId)
  }

  /** Stops every connection for good: later syncs do nothing. */
  shutdown() {
    this.closed = true
    this.stopAll()
  }
}

export const chatBots = new ChatBots()
