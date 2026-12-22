import { afterEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db, schema } from '../src/db'
import { Client, makeUser, setupStreamer, signIn } from './helpers'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url')

/** Twitch's token endpoint, answering with an ID token for this Twitch user. */
function mockTwitch(sub: string, email: string) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url !== 'https://id.twitch.tv/oauth2/token') throw new Error(`unexpected fetch ${url}`)
    const idToken = `${b64({ alg: 'RS256' })}.${b64({ sub, email, email_verified: true, preferred_username: `user${sub}`, aud: 'test-client', iss: 'https://id.twitch.tv/oauth2' })}.sig`
    return Response.json({ access_token: 'twitch-at-secret', refresh_token: 'twitch-rt-secret', id_token: idToken, expires_in: 14000, token_type: 'bearer' })
  }) as typeof fetch
}

/** Starts a flow (sign-in or link), then plays Twitch redirecting back. Returns the final redirect. */
async function roundTrip(c: Client, start: Promise<Response>, sub: string, email: string) {
  const r = await start
  expect(r.status).toBe(200)
  const authorize = new URL(((await r.json()) as { url: string }).url)
  expect(authorize.origin + authorize.pathname).toBe('https://id.twitch.tv/oauth2/authorize')
  expect(authorize.searchParams.get('redirect_uri')).toBe('http://localhost:8000/api/auth/callback/twitch')
  mockTwitch(sub, email)
  const back = await c.request('GET', `/api/auth/callback/twitch?code=abc&state=${encodeURIComponent(authorize.searchParams.get('state')!)}`)
  globalThis.fetch = realFetch
  expect(back.status).toBe(302)
  return new URL(back.headers.get('location')!, 'http://localhost:8000')
}

const signInWithTwitch = (c: Client, sub: string, email: string) => roundTrip(c, c.request('POST', '/api/auth/twitch/sign-in'), sub, email)

test('a linked Twitch account signs in to its dashboard account, and only that one', async () => {
  const s = await setupStreamer()
  // The Twitch email can differ from the dashboard email; linking is explicit.
  const linked = await roundTrip(s, s.send('POST', '/api/auth/twitch/link'), 'tw-1', 'gamer@twitch.example')
  expect(linked.pathname + linked.search).toBe('/account?twitch=linked')
  expect((await s.getJson('/api/auth/me')).twitch_linked_at).not.toBeNull()
  // Tokens are not kept: Twitch only proves who someone is.
  const [row] = await db.select().from(schema.account).where(eq(schema.account.providerId, 'twitch'))
  expect([row!.accountId, row!.accessToken, row!.refreshToken, row!.idToken]).toEqual(['tw-1', null, null, null])

  const phone = new Client()
  const home = await signInWithTwitch(phone, 'tw-1', 'gamer@twitch.example')
  expect(home.pathname + home.search).toBe('/')
  const me = await phone.getJson('/api/auth/me')
  expect(me.email).toBe('owner@example.com')
  expect(me.memberships.length).toBe(1)
  const logins = await db.select({ details: schema.auditLogs.details }).from(schema.auditLogs).where(eq(schema.auditLogs.action, 'auth.login'))
  expect(logins.map((l) => l.details)).toContainEqual({ via: 'twitch' })
})

test('Twitch sign-in never creates or implicitly links accounts', async () => {
  await makeUser('sam@example.com', 'streamer')
  const users = async () => (await db.select({ id: schema.user.id }).from(schema.user)).length
  const before = await users()

  // Same email as an existing account, but never linked from it.
  const c = new Client()
  const sameEmail = await signInWithTwitch(c, 'tw-2', 'sam@example.com')
  expect(sameEmail.searchParams.get('error')).toBe('account_not_linked')
  // Nobody has this email.
  const unknown = await signInWithTwitch(c, 'tw-3', 'new@example.com')
  expect(unknown.searchParams.get('error')).toBe('signup_disabled')

  expect(await users()).toBe(before)
  expect((await db.select().from(schema.account).where(eq(schema.account.providerId, 'twitch'))).length).toBe(0)
  expect((await c.request('GET', '/api/auth/me')).status).toBe(401)
})

test('a Twitch account links to one dashboard account; unlinking stops its sign-in', async () => {
  const s = await setupStreamer()
  await roundTrip(s, s.send('POST', '/api/auth/twitch/link'), 'tw-1', 'gamer@twitch.example')
  await makeUser('sam@example.com', 'streamer')
  const sam = await signIn('sam@example.com')
  const taken = await roundTrip(sam, sam.send('POST', '/api/auth/twitch/link'), 'tw-1', 'gamer@twitch.example')
  expect(taken.pathname).toBe('/account')
  expect(taken.searchParams.get('error')).toBe('account_already_linked_to_different_user')
  expect((await sam.getJson('/api/auth/me')).twitch_linked_at).toBeNull()

  const r = await s.send('DELETE', '/api/auth/twitch')
  expect(r.status).toBe(200)
  expect(((await r.json()) as { twitch_linked_at: string | null }).twitch_linked_at).toBeNull()
  const after = await signInWithTwitch(new Client(), 'tw-1', 'gamer@twitch.example')
  expect(after.searchParams.get('error')).toBe('signup_disabled')
})

test("linking needs the CSRF token, and Better Auth's own social endpoints are closed", async () => {
  const s = await setupStreamer()
  expect((await s.request('POST', '/api/auth/twitch/link')).status).toBe(403)
  const origin = { Origin: 'http://localhost:8000' }
  expect((await s.request('POST', '/api/auth/sign-in/social', { provider: 'twitch' }, origin)).status).toBe(404)
  expect((await s.request('POST', '/api/auth/link-social', { provider: 'twitch' }, { ...origin, 'X-CSRF-Token': s.csrf })).status).toBe(404)
  expect((await s.request('POST', '/api/auth/unlink-account', { providerId: 'credential' }, origin)).status).toBe(404)
  expect((await s.request('POST', '/api/auth/get-access-token', { providerId: 'twitch' }, origin)).status).toBe(404)
})
