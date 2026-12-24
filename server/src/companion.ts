// The Windows companion app: pairing, its live connection, and answering what the streamer says.
//
// The app listens to the streamer's microphone and cuts it into stretches of speech on the PC. It
// sends each stretch here as audio; the server has ElevenLabs write it down and sends the text
// back, and the app checks it for the wake word. The audio is passed on and never stored. The app
// then sends only the words after the wake word (or everything said while push-to-talk was held).
// The server turns that into a stream command (clip, title, category) or an AI answer, and sends
// it back as text, with ElevenLabs audio of it when answers are read aloud.
//
// Protocol: the app opens /api/companion/ws and must send `hello {device_id, secret}` within five
// seconds. After that, JSON messages `{type, payload}` go both ways: `audio` (answered with
// `heard`) and `transcript` from the app, `reply` and `settings` from the server, and
// `ping`/`pong`. For VTube Studio (see vts.ts), the app reports `vts_status` and answers each
// `vts_trigger` with `vts_result`. A device that is removed, or whose secret is wrong, is closed with code 4401 so
// the app knows to pair again.

import { randomInt, timingSafeEqual } from 'node:crypto'
import type { Server, ServerWebSocket, WebSocketHandler } from 'bun'
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { replyToChat } from './ai/conversation'
import { db, schema } from './db'
import { DEFAULT_VOICE_ID, ElevenLabsError, TTS_SAMPLE_RATE, elevenLabsKey, speak, transcribe } from './elevenlabs'
import { log } from './log'
import { RateLimiter, hashToken } from './security'
import { sendChatMessage } from './twitch/api'
import { parseNaturalCommand, runStreamCommand, streamRequestHelp } from './twitch/chatbot'
import * as oauth from './twitch/oauth'
import { afterReply, matchHotkey, react, reactionsFor, setVtsLink, vtsProblem, vtsSettings } from './vts'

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
  /** The ElevenLabs voice that reads answers aloud. */
  voice_id: string
  /** Whether the app should connect to VTube Studio, and the only hotkeys it may run there. */
  vts_enabled: boolean
  vts_hotkeys: string[]
}

export async function voiceSettings(tenantId: string): Promise<VoiceSettings> {
  const [[row], vts] = await Promise.all([db.select().from(schema.voiceSettings).where(eq(schema.voiceSettings.tenantId, tenantId)), vtsSettings(tenantId)])
  return {
    wake_word: row?.wakeWord ?? 'Assistant',
    speak_replies: row?.speakReplies ?? true,
    post_to_chat: row?.postToChat ?? false,
    share_log: row?.shareLog ?? false,
    voice_id: row?.elevenVoiceId ?? DEFAULT_VOICE_ID,
    vts_enabled: vts.enabled,
    vts_hotkeys: vts.enabled ? vts.hotkeys : [],
  }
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
  // "Proto, spin" or "do the spin": a VTube Studio hotkey the streamer allowed for voice.
  const vts = await vtsSettings(tenantId)
  const hotkey = vts.enabled && vts.onVoice ? matchHotkey(vts.hotkeys, text) : null
  if (hotkey) {
    const result = await react(tenantId, hotkey, 'voice')
    return result === 'done' ? { kind: 'command', text: 'Done.' } : { kind: 'error', text: vtsProblem(result, vts.hotkeys) ?? 'Give it a second.' }
  }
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
      reactions: await reactionsFor(tenantId),
    })
    if (!outcome.reply) {
      log.warn('No voice reply', { tenant_id: tenantId, event: 'voice.no_reply', reason: outcome.error ?? outcome.withheldReason })
      return { kind: 'error', text: outcome.error ? 'I can’t answer right now. Check the dashboard.' : 'I’d better not answer that one.' }
    }
    answer = { kind: 'answer', text: outcome.reply }
    void afterReply(tenantId, outcome.reaction)
  }
  // A shoutout is for chat, so it goes there whatever the voice settings say.
  if (command?.kind === 'shoutout' || (await voiceSettings(tenantId)).post_to_chat) await postToChat(tenantId, answer.text)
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
  /** The app's connection to VTube Studio, as it last reported it. */
  vts: VtsStatus
}

export interface VtsStatus {
  state: 'off' | 'connecting' | 'needs_approval' | 'denied' | 'not_running' | 'connected'
  model: string | null
  hotkeys: string[]
}
const VtsStatusBody = z.object({
  state: z.enum(['off', 'connecting', 'needs_approval', 'denied', 'not_running', 'connected']),
  model: z.string().max(100).nullable().optional(),
  hotkeys: z.array(z.string().max(64)).max(200),
})
const VtsResultBody = z.object({ request_id: z.string().max(64), ok: z.boolean() })

/** Hotkey runs waiting for the app's answer. */
const waitingVts = new Map<string, (ok: boolean) => void>()
export const VTS_RESULT_TIMEOUT_MS = 5_000

function vtsStatus(ws: ServerWebSocket<Conn>, payload: unknown) {
  const parsed = VtsStatusBody.safeParse(payload)
  if (!parsed.success) return
  ws.data.vts = { state: parsed.data.state, model: parsed.data.model ?? null, hotkeys: parsed.data.hotkeys }
}

function vtsResult(payload: unknown) {
  const parsed = VtsResultBody.safeParse(payload)
  if (parsed.success) waitingVts.get(parsed.data.request_id)?.(parsed.data.ok)
}

const vtsReadyApp = (tenantId: string) => [...live.values()].find((ws) => ws.data.tenantId === tenantId && ws.data.vts.state === 'connected')

setVtsLink({
  ready: (tenantId) => !!vtsReadyApp(tenantId),
  async run(tenantId, hotkey) {
    const ws = vtsReadyApp(tenantId)
    if (!ws) return 'offline'
    const requestId = crypto.randomUUID()
    const ok = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), VTS_RESULT_TIMEOUT_MS)
      waitingVts.set(requestId, (value) => {
        clearTimeout(timer)
        resolve(value)
      })
      send(ws, 'vts_trigger', { request_id: requestId, hotkey })
    }).finally(() => waitingVts.delete(requestId))
    return ok ? 'done' : 'failed'
  },
})

/** Each connected app's VTube Studio connection, for the dashboard. */
export function vtsStatuses(tenantId: string): Map<string, VtsStatus> {
  return new Map([...live.values()].filter((ws) => ws.data.tenantId === tenantId).map((ws) => [ws.data.deviceId!, ws.data.vts]))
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
// Stretches of speech per device: one every two seconds, so nonstop talking fits but a runaway app doesn't.
const audioLimiter = new RateLimiter(300, 10 * 60 * 1000)
/** 16 kHz 16-bit mono PCM: at least 0.1 s, at most 20 s (the app cuts at 15 s). */
export const AUDIO_BYTES = { min: 3_200, max: 640_000 }

const Hello = z.object({ device_id: z.uuid(), secret: z.string().min(1).max(200), version: z.string().max(40).optional() })
const Audio = z.object({ request_id: z.string().min(1).max(64), pcm: z.base64().max(Math.ceil(AUDIO_BYTES.max / 3) * 4) })
const Transcript = z.object({ request_id: z.string().min(1).max(64), text: z.string().trim().min(1).max(1000), via: z.enum(['wake_word', 'push_to_talk']).optional() })

const send = (ws: ServerWebSocket<Conn>, type: string, payload: unknown = {}) => ws.send(JSON.stringify({ type, payload }))

interface ReplyPayload {
  request_id: string
  text: string
  kind: VoiceAnswer['kind']
  speak: boolean
}

/** Sends an answer, with ElevenLabs audio of it when it is read aloud. Without audio the app uses a Windows voice. */
async function sendReply(ws: ServerWebSocket<Conn>, reply: ReplyPayload) {
  let audio: { audio: string; sample_rate: number } | null = null
  if (reply.speak) {
    const tenantId = ws.data.tenantId!
    const { key } = await elevenLabsKey(tenantId)
    if (key) {
      try {
        const pcm = await speak(key, (await voiceSettings(tenantId)).voice_id, reply.text)
        audio = { audio: Buffer.from(pcm).toString('base64'), sample_rate: TTS_SAMPLE_RATE }
      } catch (err) {
        log.warn('Voice answer not spoken', { tenant_id: tenantId, event: 'voice.tts_failed', exc: err })
      }
    }
  }
  send(ws, 'reply', { ...reply, ...audio })
}

/** Writes down a stretch of the streamer's speech for the app, which then checks it for the wake word. */
async function hear(ws: ServerWebSocket<Conn>, payload: unknown) {
  const parsed = Audio.safeParse(payload)
  if (!parsed.success) {
    send(ws, 'error', { message: 'Invalid audio' })
    return
  }
  const requestId = parsed.data.request_id
  const tenantId = ws.data.tenantId!
  const pcm = Buffer.from(parsed.data.pcm, 'base64')
  if (pcm.length < AUDIO_BYTES.min || pcm.length > AUDIO_BYTES.max) {
    send(ws, 'heard', { request_id: requestId, text: '', error: 'That was too short or too long to write down.' })
    return
  }
  if (!(await audioLimiter.allow(`voice-audio:${ws.data.deviceId}`))) {
    send(ws, 'heard', { request_id: requestId, text: '', error: 'Too much speech for now. Try again in a few minutes.' })
    return
  }
  const { key } = await elevenLabsKey(tenantId)
  if (!key) {
    send(ws, 'heard', { request_id: requestId, text: '', error: 'Add an ElevenLabs key on the dashboard’s Voice page.' })
    return
  }
  try {
    send(ws, 'heard', { request_id: requestId, text: await transcribe(key, pcm) })
  } catch (err) {
    log.warn('Speech not written down', { tenant_id: tenantId, event: 'voice.stt_failed', exc: err })
    send(ws, 'heard', { request_id: requestId, text: '', error: err instanceof ElevenLabsError ? err.message : 'Couldn’t write that down.' })
  }
}

export function upgradeCompanion(req: Request, server: Server<Conn>): boolean {
  if (new URL(req.url).pathname !== COMPANION_PATH) return false
  return server.upgrade(req, { data: { deviceId: null, tenantId: null, busy: false, helloTimer: null, logs: { count: 0, since: 0 }, shareLog: false, vts: { state: 'off', model: null, hotkeys: [] } } })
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
    await sendReply(ws, { request_id: requestId, text: 'Still working on the last one.', kind: 'error', speak: false })
    return
  }
  if (!(await transcriptLimiter.allow(`voice:${ws.data.deviceId}`))) {
    await sendReply(ws, { request_id: requestId, text: 'That’s a lot of questions. Give me a few minutes.', kind: 'error', speak: true })
    return
  }
  ws.data.busy = true
  try {
    await db.update(schema.companionDevices).set({ lastSeenAt: new Date() }).where(eq(schema.companionDevices.id, ws.data.deviceId!))
    const answer = await answerStreamer(tenantId, text)
    const { speak_replies } = await voiceSettings(tenantId)
    await sendReply(ws, { request_id: requestId, text: answer.text, kind: answer.kind, speak: speak_replies })
  } catch (err) {
    log.error('Voice request failed', { tenant_id: tenantId, event: 'voice.failed', exc: err })
    await sendReply(ws, { request_id: requestId, text: 'Something went wrong. Try again.', kind: 'error', speak: true })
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
    else if (msg.type === 'audio') await hear(ws, msg.payload)
    else if (msg.type === 'transcript') await transcript(ws, msg.payload)
    else if (msg.type === 'log') shareLog(ws, msg.payload)
    else if (msg.type === 'vts_status') vtsStatus(ws, msg.payload)
    else if (msg.type === 'vts_result') vtsResult(msg.payload)
  },
  close(ws) {
    if (ws.data.helloTimer) clearTimeout(ws.data.helloTimer)
    if (ws.data.deviceId && live.get(ws.data.deviceId) === ws) live.delete(ws.data.deviceId)
  },
}
