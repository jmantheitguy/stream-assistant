import { afterEach, beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { config } from '../src/config'
import { db, schema } from '../src/db'
import * as discord from '../src/discord'
import * as oauth from '../src/twitch/oauth'
import { type Client, makeUser, setupStreamer, signIn } from './helpers'

const realFetch = globalThis.fetch
let calls: { method: string; url: string; body: string; auth: string | null }[] = []
let guild: { id: string; name: string } | undefined
let postStatus = 200

// Discord's API: token exchange and revoke, channel list, messages, and leaving a server.
beforeEach(() => {
  calls = []
  guild = { id: '900', name: 'Owner’s Hangout' }
  postStatus = 200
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
  expect(Object.fromEntries(q)).toMatchObject({ client_id: 'discord-client', scope: 'bot', permissions: '19456', response_type: 'code', redirect_uri: 'http://localhost:8000/api/discord/callback' })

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
