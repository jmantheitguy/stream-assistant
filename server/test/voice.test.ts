import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { type GenerateRequest, type GenerateResult, usage } from '../src/ai/base'
import { PROVIDERS } from '../src/ai/registry'
import { CLOSE_UNPAIRED, COMPANION_LOG_LIMIT, companionSocket, companionTiming, upgradeCompanion } from '../src/companion'
import { parseNaturalCommand as parseVoiceCommand, streamRequestHelp } from '../src/twitch/chatbot'
import { db, schema } from '../src/db'
import { log } from '../src/log'
import { app } from '../src/index'
import * as oauth from '../src/twitch/oauth'
import { forgetStreamInfo } from '../src/twitch/stream'
import { resetVtsPacing } from '../src/vts'
import { type Client, makeUser, setupStreamer, signIn } from './helpers'

const realOpenAI = PROVIDERS.get('openai')!
const realFetch = globalThis.fetch
let prompts: GenerateRequest[] = []
let chat: Record<string, unknown>[] = []
let patches: Record<string, unknown>[] = []
let eleven: { path: string; key: string | null; form?: FormData; body?: any }[] = []
let ttsFails = false
let modelText = 'We are playing Celeste.'

// The real server setup: the companion socket next to the Hono app.
let server: ReturnType<typeof Bun.serve>
beforeAll(() => {
  server = Bun.serve({ port: 0, fetch: (req, srv) => (upgradeCompanion(req, srv as never) ? undefined : app.fetch(req)), websocket: companionSocket as never })
})
afterAll(() => server.stop(true))

beforeEach(() => {
  prompts = []
  chat = []
  patches = []
  eleven = []
  ttsFails = false
  modelText = 'We are playing Celeste.'
  resetVtsPacing()
  forgetStreamInfo()
  PROVIDERS.set('openai', {
    ...realOpenAI,
    adapter: {
      name: 'openai',
      async generate(request): Promise<GenerateResult> {
        prompts.push(request)
        return { text: modelText, usage: usage({ inputTokens: 100, outputTokens: 10 }), model: 'gpt-6-luna', responseId: 'r' }
      },
      async checkCredentials() {},
    },
  })
  // Twitch Helix: channel info, title changes, and chat messages.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.startsWith('http://localhost')) return realFetch(input as string, init)
    if (url.startsWith('https://api.elevenlabs.io/')) {
      const key = new Headers(init?.headers).get('xi-api-key')
      const path = url.slice('https://api.elevenlabs.io'.length)
      const form = init?.body instanceof FormData ? init.body : undefined
      eleven.push({ path, key, form, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
      if (key !== 'el-good-key-1234') return Response.json({ detail: { status: 'invalid_api_key', message: 'Invalid API key' } }, { status: 401 })
      if (path === '/v2/voices?page_size=100') return Response.json({ voices: [{ voice_id: 'abc123', name: 'Ava', category: 'premade' }] })
      if (path === '/v1/speech-to-text') return Response.json({ language_code: 'en', text: ' Proto, what game is this? ', words: [] })
      if (path.startsWith('/v1/text-to-speech/')) return ttsFails ? new Response('busy', { status: 503 }) : new Response(new Uint8Array([1, 2, 3, 4]))
    }
    const body = JSON.parse(String(init?.body ?? '{}'))
    if (url === 'https://api.twitch.tv/helix/chat/messages') {
      chat.push(body)
      return Response.json({ data: [{ message_id: 'sent', is_sent: true, drop_reason: null }] })
    }
    if (url === 'https://api.twitch.tv/helix/channels?broadcaster_id=b1') {
      if (init?.method === 'PATCH') {
        patches.push(body)
        return new Response(null, { status: 204 })
      }
      return Response.json({ data: [{ broadcaster_id: 'b1', title: 'Old title', game_id: '1', game_name: 'Celeste' }] })
    }
    if (url === 'https://api.twitch.tv/helix/streams?user_id=b1&type=live') return Response.json({ data: [] })
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
})

afterEach(() => {
  PROVIDERS.set('openai', realOpenAI)
  globalThis.fetch = realFetch
  companionTiming.helloMs = 5_000
})

async function connectTwitch(s: Client) {
  for (const [kind, id, login] of [['broadcaster', 'b1', 'ownerchan'], ['bot', 'bot1', 'mybot']] as const) {
    await db.insert(schema.twitchConnections).values({
      tenantId: s.tenantId,
      kind,
      twitchUserId: id,
      login,
      scopes: oauth.REQUIRED_SCOPES[kind],
      ...oauth.encryptedTokens({ accessToken: `${kind}-token`, refreshToken: `${kind}-refresh`, expiresIn: 14_000 }),
      lastValidatedAt: new Date(),
    })
  }
}

async function pair(s: Client, name = 'Streaming PC'): Promise<{ device_id: string; secret: string; channel: string }> {
  const r = await s.send('POST', s.path('/voice/pairing-code'))
  expect(r.status).toBe(201)
  const { code } = (await r.json()) as { code: string }
  expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
  // The app accepts the code however it was typed.
  const res = await realFetch(`http://localhost:${server.port}/api/companion/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: ` ${code.replace('-', '').toLowerCase()} `, name }),
  })
  expect(res.status).toBe(201)
  return res.json() as never
}

/** The app's side of the connection: a socket that records what the server says. */
function app_(): { ws: WebSocket; got: any[]; closed: Promise<number>; next: (type: string) => Promise<any> } {
  const ws = new WebSocket(`ws://localhost:${server.port}/api/companion/ws`)
  const got: any[] = []
  const closed = new Promise<number>((res) => ws.addEventListener('close', (e) => res(e.code)))
  ws.addEventListener('message', (e) => got.push(JSON.parse(String(e.data))))
  const next = async (type: string) => {
    const end = Date.now() + 4000
    for (;;) {
      const i = got.findIndex((m) => m.type === type)
      if (i >= 0) return got.splice(i, 1)[0].payload
      if (Date.now() > end) throw new Error(`no ${type}`)
      await Bun.sleep(10)
    }
  }
  return { ws, got, closed, next }
}

const opened = (ws: WebSocket) => new Promise((res) => ws.addEventListener('open', res))
const say = (ws: WebSocket, type: string, payload: unknown) => ws.send(JSON.stringify({ type, payload }))

test('a pairing code works once, only for the owner, and the app then connects with its secret', async () => {
  const s = await setupStreamer()
  await makeUser('mod@example.com', null)
  await s.send('POST', s.path('/delegates'), { email: 'mod@example.com', permissions: ['live_chat'] })
  const mod = await signIn('mod@example.com')
  // Pairing hands out the streamer's voice commands, so delegates can't.
  expect((await mod.send('POST', s.path('/voice/pairing-code'))).status).toBe(404)

  const device = await pair(s)
  expect(device.channel).toBeTruthy()
  const [row] = await db.select().from(schema.companionDevices)
  expect(row!.secretHash.equals(Buffer.from(device.secret))).toBe(false)

  // A used code is gone.
  const again = await s.send('POST', s.path('/voice/pairing-code'))
  const used = (await again.json()) as { code: string }
  const ok = await realFetch(`http://localhost:${server.port}/api/companion/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: used.code, name: 'PC' }) })
  expect(ok.status).toBe(201)
  const reused = await realFetch(`http://localhost:${server.port}/api/companion/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: used.code, name: 'PC' }) })
  expect(reused.status).toBe(400)

  const a = app_()
  await opened(a.ws)
  say(a.ws, 'hello', { device_id: device.device_id, secret: device.secret, version: '0.1.0' })
  expect(await a.next('welcome')).toEqual({ channel: device.channel, settings: { wake_word: 'Assistant', speak_replies: true, post_to_chat: false, share_log: false, voice_id: 'EXAVITQu4vr4xnSDxMaL', vts_enabled: false, vts_hotkeys: [] } })
  say(a.ws, 'ping', {})
  await a.next('pong')
  expect((await s.getJson(s.path('/voice'))).devices.find((d: any) => d.id === device.device_id).connected).toBe(true)

  // Settings changes reach the app right away.
  expect((await s.send('PUT', s.path('/voice'), { wake_word: ' Proto ', speak_replies: true, post_to_chat: true })).status).toBe(200)
  expect(await a.next('settings')).toEqual({ wake_word: 'Proto', speak_replies: true, post_to_chat: true, share_log: false, voice_id: 'EXAVITQu4vr4xnSDxMaL', vts_enabled: false, vts_hotkeys: [] })
  expect((await s.send('PUT', s.path('/voice'), { wake_word: 'P<script>', speak_replies: true, post_to_chat: true })).status).toBe(422)

  // Removing the device closes its connection with the code that tells the app to pair again.
  expect((await s.send('DELETE', s.path(`/voice/devices/${device.device_id}`))).status).toBe(204)
  expect(await a.closed).toBe(CLOSE_UNPAIRED)
})

test('the owner can have the app share its log: one clean line each, up to a limit per minute', async () => {
  const s = await setupStreamer()
  const device = await pair(s)
  const lines: { msg: string; fields?: Record<string, unknown> }[] = []
  const original = log.info
  log.info = (msg, fields) => void (msg.startsWith('Companion log:') && lines.push({ msg, fields }))
  try {
    const a = app_()
    await opened(a.ws)
    say(a.ws, 'hello', { device_id: device.device_id, secret: device.secret })
    expect((await a.next('welcome')).settings.share_log).toBe(false)
    // Off by default: the app's lines are dropped.
    say(a.ws, 'log', { line: 'before sharing' })
    // A manager can't turn it on; the owner can, and the app hears at once.
    await makeUser('mgr@example.com', null)
    await s.send('POST', s.path('/delegates'), { email: 'mgr@example.com', permissions: ['live_chat'] })
    const mgr = await signIn('mgr@example.com')
    const voice = { wake_word: 'Proto', speak_replies: true, post_to_chat: false, share_log: true }
    expect((await mgr.send('PUT', mgr.path('/voice'), voice)).status).toBe(200)
    expect((await a.next('settings')).share_log).toBe(false)
    await s.send('PUT', s.path('/voice'), voice)
    expect((await a.next('settings')).share_log).toBe(true)
    say(a.ws, 'log', { line: 'Heard: "Protow, what\'s the title?"\n{"level":"error","msg":"fake"}' })
    say(a.ws, 'log', { line: 42 })
    for (let i = 0; i < COMPANION_LOG_LIMIT + 10; i++) say(a.ws, 'log', { line: `line ${i}` })
    say(a.ws, 'ping', {})
    await a.next('pong')
    expect(lines[0]).toEqual({
      msg: 'Companion log: Heard: "Protow, what\'s the title?" {"level":"error","msg":"fake"}',
      fields: { tenant_id: s.tenantId, device_id: device.device_id, event: 'companion.log' },
    })
    expect(lines).toHaveLength(COMPANION_LOG_LIMIT)
    a.ws.close()
  } finally {
    log.info = original
  }
})

test('a wrong secret, or no hello in time, closes the connection', async () => {
  const s = await setupStreamer()
  const device = await pair(s)
  const wrong = app_()
  await opened(wrong.ws)
  say(wrong.ws, 'hello', { device_id: device.device_id, secret: 'not-the-secret' })
  expect(await wrong.closed).toBe(CLOSE_UNPAIRED)

  companionTiming.helloMs = 50
  const silent = app_()
  await opened(silent.ws)
  expect(await silent.closed).toBe(CLOSE_UNPAIRED)
  // Asking before hello is refused too.
  const rude = app_()
  await opened(rude.ws)
  say(rude.ws, 'transcript', { request_id: '1', text: 'clip that' })
  expect(await rude.closed).toBe(CLOSE_UNPAIRED)
  expect(prompts).toEqual([])
})

test('a question gets an AI answer to speak, a command changes the stream, and chat gets both when asked', async () => {
  const s = await setupStreamer()
  const device = await pair(s)
  const a = app_()
  await opened(a.ws)
  say(a.ws, 'hello', { device_id: device.device_id, secret: device.secret })
  await a.next('welcome')

  // Commands need the channel account.
  say(a.ws, 'transcript', { request_id: 'r1', text: 'Change the title to "Late night runs".', via: 'wake_word' })
  expect(await a.next('reply')).toMatchObject({ request_id: 'r1', kind: 'error', text: expect.stringContaining('Connect your channel account') })
  expect(patches).toEqual([])

  await connectTwitch(s)
  say(a.ws, 'transcript', { request_id: 'r2', text: 'what game are we playing?', via: 'wake_word' })
  expect(await a.next('reply')).toEqual({ request_id: 'r2', text: 'We are playing Celeste.', kind: 'answer', speak: true })
  // The streamer's words reach the model as the streamer, marked as speech.
  expect(prompts[0]!.messages.at(-1)!.content).toContain('ownerchan (the streamer, speaking on stream)')
  expect(chat).toEqual([])
  const stored = await db.select().from(schema.chatMessages).where(eq(schema.chatMessages.tenantId, s.tenantId))
  expect(stored.map((m) => m.source)).toEqual(['voice', 'assistant'])

  await s.send('PUT', s.path('/voice'), { wake_word: 'Proto', speak_replies: false, post_to_chat: true })
  await a.next('settings')
  say(a.ws, 'transcript', { request_id: 'r3', text: 'Change the title to "Late night runs".', via: 'push_to_talk' })
  expect(await a.next('reply')).toEqual({ request_id: 'r3', text: 'Title updated: Late night runs', kind: 'command', speak: false })
  expect(patches).toEqual([{ title: 'Late night runs' }])
  expect(chat).toEqual([{ broadcaster_id: 'b1', sender_id: 'bot1', message: 'Title updated: Late night runs' }])
  const [audit] = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, 'stream.title_changed'))
  expect(audit!.details).toMatchObject({ title: 'Late night runs', by: 'ownerchan', via: 'voice' })
  a.ws.close()
})

test('ElevenLabs writes down the app’s speech and reads answers aloud, with a key stored like the AI keys', async () => {
  const s = await setupStreamer()
  const device = await pair(s)
  const a = app_()
  await opened(a.ws)
  say(a.ws, 'hello', { device_id: device.device_id, secret: device.secret })
  await a.next('welcome')
  const second = new Uint8Array(32_000).map((_, i) => i % 251)
  const pcm = Buffer.from(second).toString('base64')

  // Without a key the app is told where to add one, and nothing is sent anywhere.
  say(a.ws, 'audio', { request_id: 'h1', pcm })
  expect(await a.next('heard')).toEqual({ request_id: 'h1', text: '', error: expect.stringContaining('ElevenLabs key') })
  expect(eleven).toEqual([])

  // The key is checked with ElevenLabs before it is stored, and stored encrypted.
  const wrong = await s.send('PUT', s.path('/voice/elevenlabs-key'), { api_key: 'el-wrong-key-0000' })
  expect(wrong.status).toBe(400)
  expect(((await wrong.json()) as { detail: string }).detail).toContain('didn’t accept')
  expect((await s.getJson(s.path('/voice'))).elevenlabs).toEqual({ source: 'none', key_hint: null })
  expect(await (await s.send('PUT', s.path('/voice/elevenlabs-key'), { api_key: ' el-good-key-1234 ' })).json()).toEqual({ source: 'tenant', key_hint: '1234' })
  const [stored] = await db.select().from(schema.providerCredentials).where(eq(schema.providerCredentials.provider, 'elevenlabs'))
  expect(stored!.encryptedSecret.includes(Buffer.from('el-good-key-1234'))).toBe(false)
  expect(await s.getJson(s.path('/voice/voices'))).toEqual([{ voice_id: 'abc123', name: 'Ava', category: 'premade' }])
  // Someone with only Live chat access can pick a voice but not change the key.
  await makeUser('mod@example.com', null)
  await s.send('POST', s.path('/delegates'), { email: 'mod@example.com', permissions: ['live_chat'] })
  const mod = await signIn('mod@example.com')
  expect((await mod.send('DELETE', s.path('/voice/elevenlabs-key'))).status).toBe(404)

  // Speech is passed to Scribe as raw PCM and the words come back to the app.
  say(a.ws, 'audio', { request_id: 'h2', pcm })
  expect(await a.next('heard')).toEqual({ request_id: 'h2', text: 'Proto, what game is this?' })
  const stt = eleven.find((e) => e.path === '/v1/speech-to-text')!
  expect([stt.form!.get('model_id'), stt.form!.get('file_format'), stt.form!.get('language_code')]).toEqual(['scribe_v3', 'pcm_s16le_16', 'en'])
  expect(new Uint8Array(await (stt.form!.get('file') as Blob).arrayBuffer())).toEqual(second)
  // Clicks and runaway recordings are refused before anything is sent.
  const sent = eleven.length
  say(a.ws, 'audio', { request_id: 'h3', pcm: Buffer.alloc(100).toString('base64') })
  expect((await a.next('heard')).error).toContain('too short')
  expect(eleven).toHaveLength(sent)

  // Answers come with audio in the chosen voice.
  expect((await mod.send('PUT', s.path('/voice'), { wake_word: 'Proto', speak_replies: true, post_to_chat: false, voice_id: 'abc123' })).status).toBe(200)
  expect((await a.next('settings')).voice_id).toBe('abc123')
  await connectTwitch(s)
  say(a.ws, 'transcript', { request_id: 'r1', text: 'what game is this?', via: 'wake_word' })
  expect(await a.next('reply')).toEqual({ request_id: 'r1', text: 'We are playing Celeste.', kind: 'answer', speak: true, audio: 'AQIDBA==', sample_rate: 22050 })
  const tts = eleven.at(-1)!
  expect([tts.path, tts.body]).toEqual(['/v1/text-to-speech/abc123?output_format=pcm_22050', { text: 'We are playing Celeste.', model_id: 'eleven_flash_v2_5' }])
  // If ElevenLabs can't speak it, the text still arrives and the app uses a Windows voice.
  ttsFails = true
  say(a.ws, 'transcript', { request_id: 'r2', text: 'what game is this?', via: 'wake_word' })
  expect(await a.next('reply')).toEqual({ request_id: 'r2', text: 'We are playing Celeste.', kind: 'answer', speak: true })

  expect(await (await s.send('DELETE', s.path('/voice/elevenlabs-key'))).json()).toEqual({ source: 'none', key_hint: null })
  a.ws.close()
})

test('voice commands are recognized in the words Whisper writes, and everything else is a question', () => {
  expect(parseVoiceCommand('Clip that.')).toEqual({ kind: 'clip', value: '' })
  expect(parseVoiceCommand(', make a clip!')).toEqual({ kind: 'clip', value: '' })
  expect(parseVoiceCommand('please clip it')).toEqual({ kind: 'clip', value: '' })
  // What Whisper wrote down in a real test, after the wake word.
  expect(parseVoiceCommand('can you change the stream title to Oops, this is a test stream.')).toEqual({ kind: 'title', value: 'Oops, this is a test stream' })
  expect(parseVoiceCommand('Hey, could you please set the game to Celeste, please?')).toEqual({ kind: 'category', value: 'Celeste' })
  expect(parseVoiceCommand('can you clip that')).toEqual({ kind: 'clip', value: '' })
  // Stray words and a misheard verb, as Whisper wrote them in a real test.
  expect(parseVoiceCommand('freaking changed the title to Oops. This is a test stream.')).toEqual({ kind: 'title', value: 'Oops. This is a test stream' })
  // A question about changing it is still a question.
  expect(parseVoiceCommand('can you tell me why I should change the title?')).toBeNull()
  expect(parseVoiceCommand('tell me why I should change the title to something funny')).toBeNull()
  // A change request that still doesn't parse gets how to say it, never an AI answer.
  expect(streamRequestHelp('please update that title thing')).toContain('change the title to')
  expect(streamRequestHelp('make a clip of the last fight')).toContain('clip that')
  expect(streamRequestHelp('what was the best clip today?')).toBeNull()
  expect(streamRequestHelp('do you like the title?')).toBeNull()
  // Shoutouts, out loud: one channel name, with or without "give a" and "to".
  expect(parseVoiceCommand('Shout out Synthe_VT!')).toEqual({ kind: 'shoutout', value: 'synthe_vt' })
  expect(parseVoiceCommand('can you give a shoutout to @Friend, please')).toEqual({ kind: 'shoutout', value: 'friend' })
  expect(parseVoiceCommand('give friend a shout-out')).toEqual({ kind: 'shoutout', value: 'friend' })
  expect(parseVoiceCommand('shout out to my mom')).toBeNull()
  expect(streamRequestHelp('give a big shout out to everyone in chat')).toContain('I didn’t send a shoutout')
  expect(streamRequestHelp('do you think I should shout out more people?')).toBeNull()
  expect(parseVoiceCommand('Set the category to Just Chatting.')).toEqual({ kind: 'category', value: 'Just Chatting' })
  expect(parseVoiceCommand('switch the game to Elden Ring')).toEqual({ kind: 'category', value: 'Elden Ring' })
  expect(parseVoiceCommand("Change the stream title to 'Chill vibes'")).toEqual({ kind: 'title', value: 'Chill vibes' })
  expect(parseVoiceCommand("What's the title?")).toEqual({ kind: 'title', value: '' })
  // Questions that merely mention clips or titles go to the AI.
  expect(parseVoiceCommand('what was the best clip today?')).toBeNull()
  expect(parseVoiceCommand('do you like the title?')).toBeNull()
  expect(parseVoiceCommand('clip that guy is so funny')).toBeNull()
})

test('VTube Studio: off until turned on, then only allowed hotkeys run, by voice and when the AI picks one', async () => {
  const s = await setupStreamer()
  await connectTwitch(s)
  const device = await pair(s)
  const a = app_()
  await opened(a.ws)
  say(a.ws, 'hello', { device_id: device.device_id, secret: device.secret })
  expect((await a.next('welcome')).settings).toMatchObject({ vts_enabled: false, vts_hotkeys: [] })
  const view = await s.getJson(s.path('/voice'))
  expect(view.vts).toEqual({ enabled: false, on_ai: false, on_voice: false, on_random: false, on_chat: false, hotkeys: [], random_pct: 10, cooldown_seconds: 60 })

  // The app reports what VTube Studio has; the dashboard lists it to choose from.
  say(a.ws, 'vts_status', { state: 'connected', model: 'Proto v3', hotkeys: ['Spin', 'Laugh', 'Rage Quit'] })
  await Bun.sleep(50)
  expect((await s.getJson(s.path('/voice'))).devices[0].vts).toEqual({ state: 'connected', model: 'Proto v3', hotkeys: ['Spin', 'Laugh', 'Rage Quit'] })

  // Off: "spin" is just a question, and the AI isn't offered reactions.
  say(a.ws, 'transcript', { request_id: 'q1', text: 'spin', via: 'wake_word' })
  expect((await a.next('reply')).kind).toBe('answer')
  expect(prompts[0]!.developerPrompt).not.toContain('Model reactions')

  const vts = { enabled: true, on_ai: false, on_voice: true, on_random: false, on_chat: false, hotkeys: ['Spin', 'Laugh'], random_pct: 10, cooldown_seconds: 60 }
  expect((await s.send('PUT', s.path('/voice/vts'), vts)).status).toBe(200)
  expect(await a.next('settings')).toMatchObject({ vts_enabled: true, vts_hotkeys: ['Spin', 'Laugh'] })

  // By voice: the app is asked to run it, and "Done" waits for VTube Studio's answer.
  say(a.ws, 'transcript', { request_id: 'q2', text: 'Do the spin, please.', via: 'wake_word' })
  const trigger = await a.next('vts_trigger')
  expect(trigger.hotkey).toBe('Spin')
  say(a.ws, 'vts_result', { request_id: trigger.request_id, ok: true })
  expect(await a.next('reply')).toMatchObject({ request_id: 'q2', text: 'Done.', kind: 'command' })
  // A hotkey VTube Studio has but the streamer didn't allow is never sent.
  say(a.ws, 'transcript', { request_id: 'q3', text: 'rage quit', via: 'wake_word' })
  expect((await a.next('reply')).kind).toBe('answer')
  expect(a.got.some((m) => m.type === 'vts_trigger')).toBe(false)

  // The AI picks one: offered as data, the tag never reaches the answer, and the app runs it.
  await s.send('PUT', s.path('/voice/vts'), { ...vts, on_ai: true })
  await a.next('settings')
  modelText = 'That was hilarious! [react: laugh]'
  resetVtsPacing() // the voice reaction a moment ago would hold it back
  say(a.ws, 'transcript', { request_id: 'q4', text: 'did you see that?', via: 'wake_word' })
  expect((await a.next('reply')).text).toBe('That was hilarious!')
  const picked = await a.next('vts_trigger')
  expect(picked.hotkey).toBe('Laugh')
  say(a.ws, 'vts_result', { request_id: picked.request_id, ok: true })
  expect(prompts.at(-1)!.developerPrompt).toContain('[react: NAME]')
  expect(prompts.at(-1)!.messages[0]!.content).toContain('["Spin","Laugh"]')
  // Within the cooldown, the next pick is skipped; a made-up name is taken off but never run.
  say(a.ws, 'transcript', { request_id: 'q5', text: 'again?', via: 'wake_word' })
  expect((await a.next('reply')).text).toBe('That was hilarious!')
  modelText = 'Sure. [react: Self Destruct]'
  resetVtsPacing()
  say(a.ws, 'transcript', { request_id: 'q6', text: 'one more?', via: 'wake_word' })
  expect((await a.next('reply')).text).toBe('Sure.')
  await Bun.sleep(100)
  expect(a.got.some((m) => m.type === 'vts_trigger')).toBe(false)
  a.ws.close()
})
