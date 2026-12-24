import { afterEach, expect, test } from 'bun:test'
import { db, schema } from '../src/db'
import * as oauth from '../src/twitch/oauth'
import { type Client, makeUser, setupStreamer, signIn } from './helpers'

const realFetch = globalThis.fetch
let calls: string[] = []

afterEach(() => {
  globalThis.fetch = realFetch
  calls = []
})

/** Answers Twitch's token, validate, and revoke endpoints; every other URL fails the test. */
function mockTwitch(scopes: string[], userId = '1001', login = 'mybot') {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    calls.push(url)
    if (url === oauth.TOKEN_URL) return Response.json({ access_token: 'at-secret', refresh_token: 'rt-secret', expires_in: 14000 })
    if (url === oauth.VALIDATE_URL) return Response.json({ client_id: 'test-client', login, user_id: userId, scopes })
    if (url === oauth.REVOKE_URL) return new Response(null, { status: 200 })
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
}

async function start(s: Client, kind: oauth.Kind): Promise<string> {
  const r = await s.send('POST', s.path(`/twitch/${kind}/connect`))
  expect(r.status).toBe(200)
  const query = new URL(((await r.json()) as { authorize_url: string }).authorize_url).searchParams
  // The channel account is also asked for shoutouts, which connections without it can skip.
  const asked = kind === 'broadcaster' ? [...oauth.REQUIRED_SCOPES.broadcaster, oauth.SHOUTOUT_SCOPE] : oauth.REQUIRED_SCOPES.bot
  expect(query.get('scope')).toBe(asked.join(' '))
  expect(query.get('force_verify')).toBe('true')
  return query.get('state')!
}

const callback = (c: Client, state: string) => c.request('GET', `/api/twitch/callback?code=abc&state=${encodeURIComponent(state)}`)

test('a bot connection is stored encrypted', async () => {
  const s = await setupStreamer()
  const state = await start(s, 'bot')
  mockTwitch(['user:read:chat', 'user:write:chat', 'user:bot'])
  const r = await callback(s, state)
  expect(r.status).toBe(303)
  expect(r.headers.get('location')).toBe('/twitch?connected=bot')

  const status = (await s.getJson(s.path('/twitch')))
  expect(status.bot).toMatchObject({ connected: true, login: 'mybot', needs_reconnect: false })
  expect(status.broadcaster.connected).toBe(false)
  const [row] = await db.select().from(schema.twitchConnections)
  expect(row!.encryptedAccessToken.includes(Buffer.from('at-secret'))).toBe(false)
  expect(row!.encryptedRefreshToken.includes(Buffer.from('rt-secret'))).toBe(false)
})

test('the state is single use', async () => {
  const s = await setupStreamer()
  const state = await start(s, 'bot')
  mockTwitch(['user:read:chat', 'user:write:chat', 'user:bot'])
  await callback(s, state)
  expect((await callback(s, state)).headers.get('location')).toContain('error=')
})

test('a state from another session is rejected', async () => {
  const s = await setupStreamer()
  const state = await start(s, 'broadcaster')
  await makeUser('other@example.com', null)
  const other = await signIn('other@example.com')
  mockTwitch(['channel:bot'])
  expect((await callback(other, state)).headers.get('location')).toContain('error=')
  expect(await db.select().from(schema.twitchConnections)).toEqual([])
  expect(calls).toEqual([]) // the code was never exchanged
})

test('missing scopes are rejected and the token revoked', async () => {
  const s = await setupStreamer()
  const state = await start(s, 'bot')
  mockTwitch(['user:read:chat'])
  const location = (await callback(s, state)).headers.get('location')!
  expect(decodeURIComponent(location.replaceAll('+', ' '))).toContain('required permissions')
  expect(calls.at(-1)).toBe(oauth.REVOKE_URL)
  expect(await db.select().from(schema.twitchConnections)).toEqual([])
})
