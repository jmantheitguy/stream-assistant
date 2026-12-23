import { afterEach, beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { config } from '../src/config'
import { db, schema } from '../src/db'
import * as discord from '../src/discord'
import { DiscordPresence, gatewayTiming, statusText } from '../src/discord-gateway'
import * as oauth from '../src/twitch/oauth'
import { type Client, makeUser, setupStreamer, signIn } from './helpers'

const realFetch = globalThis.fetch
let calls: { method: string; url: string; body: string; auth: string | null }[] = []
let guild: { id: string; name: string } | undefined
let postStatus = 200
let nickStatus = 200

// Discord's API: token exchange and revoke, channel list, messages, and leaving a server.
beforeEach(() => {
  calls = []
  guild = { id: '900', name: 'Owner’s Hangout' }
  postStatus = 200
  nickStatus = 200
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'
    calls.push({ method, url, body: String(init?.body ?? ''), auth: new Headers(init?.headers).get('authorization') })
    if (url === discord.TOKEN_URL) return Response.json({ access_token: 'user-token', token_type: 'Bearer', scope: '', guild })
    if (url === discord.REVOKE_URL) return new Response(null, { status: 200 })
    if (url === `${discord.API}/guilds/900/channels`) {
      return Response.json([
        { id: '12', name: 'clips', type: 0, position: 2 },
        { id: '11', name: 'general', type: 0, position: 1 },
        { id: '13', name: 'Voice', type: 2, position: 3 },
        { id: '14', name: 'announcements', type: 5, position: 4 },
      ])
    }
    if (url.endsWith('/messages') && method === 'POST') return Response.json({ message: 'Missing Access' }, { status: postStatus })
    if (url.endsWith('/members/@me') && method === 'PATCH') return Response.json({ message: 'Missing Permissions' }, { status: nickStatus })
    if (url.startsWith(`${discord.API}/users/@me/guilds/`) && method === 'DELETE') return new Response(null, { status: 204 })
    throw new Error(`unexpected fetch ${method} ${url}`)
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
})

async function start(s: Client): Promise<URLSearchParams> {
  const r = await s.send('POST', s.path('/discord/connect'))
  expect(r.status).toBe(200)
  return new URL(((await r.json()) as { authorize_url: string }).authorize_url).searchParams
}

const callback = (c: Client, state: string, extra = '&code=abc&guild_id=900') => c.request('GET', `/api/discord/callback?state=${encodeURIComponent(state)}${extra}`)

async function addBot(s: Client) {
  const q = await start(s)
  const r = await callback(s, q.get('state')!)
  expect(r.headers.get('location')).toBe('/twitch?discord=connected#discord')
}

test('adding the bot stores the server Discord reports, not the one in the URL, and drops the user token', async () => {
  const s = await setupStreamer()
  const q = await start(s)
  expect(Object.fromEntries(q)).toMatchObject({ client_id: 'discord-client', scope: 'bot', permissions: String(1024 + 2048 + 16384 + 67108864), response_type: 'code', redirect_uri: 'http://localhost:8000/api/discord/callback' })

  // The guild_id on the redirect is only a hint; the token exchange decides.
  const r = await callback(s, q.get('state')!, '&code=abc&guild_id=666')
  expect(r.status).toBe(303)
  expect(await s.getJson(s.path('/discord'))).toMatchObject({ configured: true, connected: true, guild_name: 'Owner’s Hangout', channel_id: null })
  const [row] = await db.select().from(schema.discordConnections)
  expect(row!.guildId).toBe('900')
  expect(calls.find((c) => c.url === discord.TOKEN_URL)!.auth).toBe(`Basic ${Buffer.from('discord-client:discord-secret').toString('base64')}`)
  expect(calls.find((c) => c.url === discord.REVOKE_URL)!.body).toBe('token=user-token')

  // The state is single use.
  expect((await callback(s, q.get('state')!)).headers.get('location')).toContain('discord_error=')
})

test('Discord and Twitch sign-in states cannot stand in for each other', async () => {
  const s = await setupStreamer()
  const q = await start(s)
  const twitch = await s.request('GET', `/api/twitch/callback?code=abc&state=${q.get('state')}`)
  expect(twitch.headers.get('location')).toContain('error=')
  // Consumed by the failed attempt, so it can't be replayed at Discord either.
  expect((await callback(s, q.get('state')!)).headers.get('location')).toContain('discord_error=')

  const t = await s.send('POST', s.path('/twitch/bot/connect'))
  const tState = new URL(((await t.json()) as { authorize_url: string }).authorize_url).searchParams.get('state')!
  expect((await callback(s, tState)).headers.get('location')).toContain('discord_error=')
  expect(await db.select().from(schema.discordConnections)).toEqual([])
  expect(calls.filter((c) => c.url === discord.TOKEN_URL || c.url === oauth.TOKEN_URL)).toEqual([])
})

test('a server Discord does not confirm is refused', async () => {
  const s = await setupStreamer()
  guild = undefined
  const q = await start(s)
  expect((await callback(s, q.get('state')!)).headers.get('location')).toContain('Requires+OAuth2+Code+Grant')
  expect((await s.getJson(s.path('/discord'))).connected).toBe(false)
})

test('only text channels in that server can be chosen, and clips post there without pings', async () => {
  const s = await setupStreamer()
  await addBot(s)
  expect(await s.getJson(s.path('/discord/channels'))).toEqual([
    { id: '11', name: 'general' },
    { id: '12', name: 'clips' },
    { id: '14', name: 'announcements' },
  ])
  expect((await s.send('PUT', s.path('/discord/channel'), { channel_id: '13' })).status).toBe(422)
  expect((await s.send('PUT', s.path('/discord/channel'), { channel_id: '777' })).status).toBe(422)
  const r = await s.send('PUT', s.path('/discord/channel'), { channel_id: '12' })
  expect(await r.json()).toMatchObject({ channel_id: '12', channel_name: 'clips' })

  await discord.announceClip(s.tenantId, 'night_owl_44', 'https://clips.twitch.tv/Clip1')
  const sent = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/messages'))
  expect(sent.map((c) => [c.url, c.auth, JSON.parse(c.body)])).toEqual([
    [
      `${discord.API}/channels/12/messages`,
      'Bot discord-bot-token',
      { content: '🎬 New clip, made by **night\\_owl\\_44** in chat\nhttps://clips.twitch.tv/Clip1', allowed_mentions: { parse: [] } },
    ],
  ])
  expect((await s.getJson(s.path('/discord'))).last_posted_at).not.toBeNull()
})

test('a post Discord refuses shows on the dashboard until one works', async () => {
  const s = await setupStreamer()
  await addBot(s)
  await s.send('PUT', s.path('/discord/channel'), { channel_id: '12' })
  postStatus = 403
  await discord.announceClip(s.tenantId, 'modsam', 'https://clips.twitch.tv/Clip1')
  expect((await s.getJson(s.path('/discord'))).problem).toContain('isn’t allowed to post there')
  expect((await s.send('POST', s.path('/discord/test'))).status).toBe(502)
  postStatus = 200
  expect(await (await s.send('POST', s.path('/discord/test'))).json()).toMatchObject({ problem: null })
})

test('removing the bot leaves the server unless another channel still posts there', async () => {
  const s = await setupStreamer()
  await addBot(s)
  const other = await makeUser('other@example.com', 'streamer')
  await db.insert(schema.discordConnections).values({ tenantId: other, guildId: '900', guildName: 'Owner’s Hangout' })
  expect((await s.send('DELETE', s.path('/discord'))).status).toBe(204)
  expect(calls.filter((c) => c.method === 'DELETE')).toEqual([])

  const o = await signIn('other@example.com')
  expect((await o.send('DELETE', `/api/tenants/${other}/discord`)).status).toBe(204)
  expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([`${discord.API}/users/@me/guilds/900`])
  expect(await db.select().from(schema.discordConnections)).toEqual([])
})

test('the Discord permission gates every change, and without the bot configured nothing is offered', async () => {
  const s = await setupStreamer()
  await addBot(s)
  await makeUser('helper@example.com', null)
  expect((await s.send('POST', s.path('/delegates'), { email: 'helper@example.com', permissions: ['twitch'] })).status).toBe(201)
  const h = await signIn('helper@example.com')
  expect((await h.getJson(s.path('/discord'))).guild_name).toBe('Owner’s Hangout')
  for (const [method, path] of [['POST', '/discord/connect'], ['GET', '/discord/channels'], ['POST', '/discord/test'], ['DELETE', '/discord']] as const) {
    expect((await h.send(method, s.path(path))).status).toBe(404)
  }
  expect((await h.send('PUT', s.path('/discord/channel'), { channel_id: '12' })).status).toBe(404)
  expect((await h.send('PUT', s.path('/discord/bot-name'), { name: 'Hijacked' })).status).toBe(404)
  const [m] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, 'helper@example.com'))
  expect((await s.send('PATCH', s.path(`/members/${m!.id}`), { permissions: ['discord'] })).status).toBe(204)
  expect((await h.send('PUT', s.path('/discord/channel'), { channel_id: '12' })).status).toBe(200)

  const saved = config.DISCORD_BOT_TOKEN
  config.DISCORD_BOT_TOKEN = undefined
  try {
    expect((await s.getJson(s.path('/discord'))).configured).toBe(false)
    expect((await s.send('POST', s.path('/discord/connect'))).status).toBe(503)
    await discord.announceClip(s.tenantId, 'x', 'https://clips.twitch.tv/C')
    expect(calls.some((c) => c.url.endsWith('/messages'))).toBe(false)
  } finally {
    config.DISCORD_BOT_TOKEN = saved
  }
})

test('the bot can be named per server, and a server that refuses leaves the name unchanged', async () => {
  const s = await setupStreamer()
  await addBot(s)
  await s.send('PUT', s.path('/discord/channel'), { channel_id: '12' })
  const nicks = () => calls.filter((c) => c.method === 'PATCH').map((c) => [c.url.replace(discord.API, ''), JSON.parse(c.body).nick])

  const r = await s.send('PUT', s.path('/discord/bot-name'), { name: '  Proto ' })
  expect(r.status).toBe(200)
  expect(((await r.json()) as { bot_name: string }).bot_name).toBe('Proto')
  expect(nicks()).toEqual([['/guilds/900/members/@me', 'Proto']])
  await s.send('POST', s.path('/discord/test'))
  expect(JSON.parse(calls.filter((c) => c.url.endsWith('/messages')).at(-1)!.body).content).toBe('👋 Proto will post new clips in this channel.')

  // Discord limits nicknames to 32 characters.
  expect((await s.send('PUT', s.path('/discord/bot-name'), { name: 'x'.repeat(33) })).status).toBe(422)
  nickStatus = 403
  const refused = await s.send('PUT', s.path('/discord/bot-name'), { name: 'Other' })
  expect(refused.status).toBe(502)
  expect(((await refused.json()) as { detail: string }).detail).toContain('Change Nickname')
  expect((await s.getJson(s.path('/discord'))).bot_name).toBe('Proto')
  nickStatus = 200

  // Removed and added back to the same server: Discord forgot the nickname, so it is set again.
  await addBot(s)
  expect(nicks().at(-1)).toEqual(['/guilds/900/members/@me', 'Proto'])
  // A different server starts with the account name.
  guild = { id: '901', name: 'Other server' }
  const before = nicks().length
  await addBot(s)
  expect((await s.getJson(s.path('/discord'))).bot_name).toBeNull()
  expect(nicks().length).toBe(before)

  // Clearing the field goes back to the account name.
  expect((await s.send('PUT', s.path('/discord/bot-name'), { name: '' })).status).toBe(200)
  expect(nicks().at(-1)).toEqual(['/guilds/901/members/@me', null])
  expect((await s.getJson(s.path('/discord'))).bot_name).toBeNull()
})

async function until(check: () => boolean, ms = 4000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(20)
  }
}

/** A stand-in for Discord's Gateway: says hello, records what the bot sends, and acks heartbeats when told to. */
function fakeGateway(opts: { ack: boolean; closeWith?: number }) {
  const sent: { conn: number; op: number; d: any }[] = []
  let conns = 0
  const server = Bun.serve<{ conn: number }, never>({
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req, { data: { conn: ++conns } }) ? undefined : new Response('no', { status: 400 })),
    websocket: {
      open(ws) {
        if (opts.closeWith) return void ws.close(opts.closeWith, 'Authentication failed.')
        ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60 }, s: null, t: null }))
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw))
        sent.push({ conn: ws.data.conn, op: msg.op, d: msg.d })
        if (msg.op === 2) ws.send(JSON.stringify({ op: 0, d: { v: 10 }, s: 1, t: 'READY' }))
        if (msg.op === 1 && opts.ack) ws.send(JSON.stringify({ op: 11, d: null, s: null, t: null }))
      },
    },
  })
  return { url: `ws://localhost:${server.port}`, sent, server, connections: () => conns }
}

test('the bot goes online, keeps heartbeating, and updates its stream count only when it changes', async () => {
  const gw = fakeGateway({ ack: true })
  const presence = new DiscordPresence('bot-token', gw.url)
  presence.start()
  try {
    await until(() => gw.sent.filter((m) => m.op === 1).length >= 3)
    const identify = gw.sent.find((m) => m.op === 2)!.d
    expect(identify.token).toBe('bot-token')
    // No events requested, so no privileged intents are needed.
    expect(identify.intents).toBe(0)
    expect(identify.presence).toMatchObject({ status: 'online', activities: [{ type: 4, state: 'Active in 0 streams' }] })
    // Heartbeats after READY carry its sequence number.
    expect(gw.sent.filter((m) => m.op === 1).at(-1)!.d).toBe(1)
    expect(gw.connections()).toBe(1)

    presence.setStatus(statusText(1))
    presence.setStatus(statusText(1))
    presence.setStatus(statusText(3))
    await until(() => gw.sent.filter((m) => m.op === 3).length >= 2)
    await Bun.sleep(100)
    expect(gw.sent.filter((m) => m.op === 3).map((m) => m.d.activities[0].state)).toEqual(['Active in 1 stream', 'Active in 3 streams'])
  } finally {
    presence.stop()
    gw.server.stop(true)
  }
})

test('an unanswered heartbeat reconnects, and a refused token stops retrying', async () => {
  const saved = { ...gatewayTiming }
  Object.assign(gatewayTiming, { firstBackoffMs: 20 })
  const silent = fakeGateway({ ack: false })
  const refused = fakeGateway({ ack: true, closeWith: 4004 })
  const a = new DiscordPresence('bot-token', silent.url)
  const b = new DiscordPresence('bad-token', refused.url)
  a.start()
  b.start()
  try {
    // A fresh connection identifies again.
    await until(() => silent.sent.some((m) => m.op === 2 && m.conn === 2))
    await Bun.sleep(300)
    expect(refused.connections()).toBe(1)
  } finally {
    a.stop()
    b.stop()
    Object.assign(gatewayTiming, saved)
    silent.server.stop(true)
    refused.server.stop(true)
  }
})
