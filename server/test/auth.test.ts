import { expect, test } from 'bun:test'
import { Client, PASSWORD, makeUser, setupStreamer, signIn } from './helpers'

test('setup works once', async () => {
  const s = await setupStreamer()
  const r = await s.request('POST', '/api/auth/setup', {
    setup_token: 'test-setup-token',
    email: 'second@example.com',
    password: PASSWORD,
    display_name: 'X',
    channel_name: 'x',
  })
  expect(r.status).toBe(409)
})

test('setup rejects a wrong token', async () => {
  const r = await new Client().request('POST', '/api/auth/setup', {
    setup_token: 'wrong',
    email: 'a@example.com',
    password: PASSWORD,
    display_name: 'A',
    channel_name: 'a',
  })
  expect(r.status).toBe(403)
})

test('mutations require the CSRF header', async () => {
  const s = await setupStreamer()
  const body = await s.getJson(s.path('/personality'))
  expect((await s.request('PUT', s.path('/personality'), body)).status).toBe(403)
  expect((await s.send('PUT', s.path('/personality'), body)).status).toBe(200)
})

test("another tenant's streamer cannot see or change this tenant", async () => {
  const s = await setupStreamer()
  await makeUser('rival@example.com', 'streamer')
  const rival = await signIn('rival@example.com')
  expect(rival.tenantId).not.toBe(s.tenantId)
  for (const [method, p] of [
    ['GET', '/personality'],
    ['GET', '/usage/summary'],
    ['GET', '/twitch'],
    ['DELETE', '/credentials/openai'],
  ] as const) {
    expect([method, p, (await rival.send(method, s.path(p))).status]).toEqual([method, p, 404])
  }
})

test('a moderator can read but not change configuration', async () => {
  const s = await setupStreamer()
  await makeUser('mod@example.com', 'moderator', s.tenantId)
  const mod = await signIn('mod@example.com')
  const body = await mod.getJson(s.path('/personality'))
  expect(body.assistant_name).toBe('Assistant')
  expect((await mod.send('PUT', s.path('/personality'), body)).status).toBe(404)
  expect((await mod.request('GET', s.path('/credentials'))).status).toBe(404)
})

test('a disabled provider cannot be selected', async () => {
  const s = await setupStreamer()
  const settings = await s.getJson(s.path('/ai-settings'))
  expect((await s.send('PUT', s.path('/ai-settings'), { ...settings, provider: 'anthropic' })).status).toBe(422)
  const providers = Object.fromEntries(
    ((await s.getJson(s.path('/providers'))) as { name: string; enabled: boolean }[]).map((p) => [p.name, p.enabled]),
  )
  expect(providers.openai).toBe(true)
  expect(providers.anthropic).toBe(false)
})

test('the platform key is never returned in full', async () => {
  const s = await setupStreamer()
  const r = await s.request('GET', s.path('/credentials'))
  const text = await r.text()
  expect(JSON.parse(text)).toEqual([{ provider: 'openai', source: 'platform', key_hint: '0000' }])
  expect(text).not.toContain('sk-test')
})

test('logout revokes the session server-side', async () => {
  const s = await setupStreamer()
  const saved = new Map(s.cookies)
  expect((await s.send('POST', '/api/auth/logout')).status).toBe(204)
  // Replaying the old cookie must fail, not just the browser forgetting it.
  s.cookies = saved
  expect((await s.request('GET', '/api/auth/me')).status).toBe(401)
})

test('login is rate limited per email', async () => {
  await setupStreamer()
  const c = new Client()
  const statuses = []
  for (let i = 0; i < 11; i++) {
    statuses.push((await c.request('POST', '/api/auth/login', { email: 'owner@example.com', password: 'wrong password!' })).status)
  }
  expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true)
  expect(statuses[10]).toBe(429)
})

test("Better Auth's own sign-up endpoint is closed", async () => {
  const r = await new Client().request(
    'POST',
    '/api/auth/sign-up/email',
    { email: 'x@example.com', password: PASSWORD, name: 'x' },
    { Origin: 'http://localhost:8000' },
  )
  expect(r.status).toBe(404)
})

test('cleanup removes expired sessions and stale counters but keeps live ones', async () => {
  const { cleanup } = await import('../src/jobs')
  const { db, schema } = await import('../src/db')
  const s = await setupStreamer()
  await new Client().request('POST', '/api/auth/login', { email: 'owner@example.com', password: 'wrong password!' })
  const [{ userId }] = (await db.select({ userId: schema.session.userId }).from(schema.session)) as [{ userId: string }]
  await db.insert(schema.session).values({ id: 'old', userId, token: 'old-token', expiresAt: new Date(Date.now() - 1000) })
  const counts = await cleanup(new Date(Date.now() + 2 * 24 * 3600 * 1000 - 60_000))
  // The live session expires in seven days, so only the expired one goes; counters are two days old.
  expect(counts.sessions).toBe(1)
  expect(counts.rate_limits).toBeGreaterThan(0)
  expect((await s.request('GET', '/api/auth/me')).status).toBe(200)
})
