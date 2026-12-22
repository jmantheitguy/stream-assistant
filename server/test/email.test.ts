import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { config } from '../src/config'
import { db, schema, sql } from '../src/db'
import { Client, PASSWORD, makeUser, outbox, setupStreamer, signIn } from './helpers'

const NEW_PASSWORD = ['brand', 'new', 'reset', 'phrase'].join(' ')

const resetToken = (text: string) => decodeURIComponent(/reset-password\?token=([^\s"&]+)/.exec(text)![1]!)

test('a reset link sets a new password once and signs out every device', async () => {
  await makeUser('sam@example.com', 'streamer')
  const phone = await signIn('sam@example.com')

  const r = await new Client().request('POST', '/api/auth/forgot-password', { email: 'Sam@Example.com' })
  expect(r.status).toBe(200)
  expect(outbox.map((m) => m.to)).toEqual(['sam@example.com'])
  const token = resetToken(outbox[0]!.text)
  expect(outbox[0]!.html).toContain(`http://localhost:8000/reset-password?token=`)

  // Stored hashed: the database never holds the token from the email.
  const rows = await sql<{ identifier: string }[]>`select identifier from verification`
  expect(rows.length).toBe(1)
  expect(rows[0]!.identifier).not.toContain(token)

  const tooShort = await new Client().request('POST', '/api/auth/reset-password', { token, new_password: 'short' })
  expect(tooShort.status).toBe(422)
  const ok = await new Client().request('POST', '/api/auth/reset-password', { token, new_password: NEW_PASSWORD })
  expect(ok.status).toBe(200)
  expect((await phone.request('GET', '/api/auth/me')).status).toBe(401)
  expect((await new Client().request('POST', '/api/auth/login', { email: 'sam@example.com', password: PASSWORD })).status).toBe(401)
  expect((await new Client().request('POST', '/api/auth/login', { email: 'sam@example.com', password: NEW_PASSWORD })).status).toBe(200)

  const again = await new Client().request('POST', '/api/auth/reset-password', { token, new_password: PASSWORD })
  expect(again.status).toBe(400)
  // Password-changed notice, plus an audit entry.
  expect(outbox.at(-1)!.subject).toBe('Your Stream Assistant password was changed')
  const [user] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, 'sam@example.com'))
  const actions = await db.select({ action: schema.auditLogs.action }).from(schema.auditLogs).where(eq(schema.auditLogs.actorUserId, user!.id))
  expect(actions.map((a) => a.action)).toContain('auth.password_reset')
})

test('an unknown email gets the same answer and no message', async () => {
  const r = await new Client().request('POST', '/api/auth/forgot-password', { email: 'nobody@example.com' })
  expect(r.status).toBe(200)
  expect(await r.json()).toEqual({ status: 'sent' })
  expect(outbox).toEqual([])
})

test("Better Auth's own reset endpoints are closed", async () => {
  await makeUser('sam@example.com', 'streamer')
  const origin = { Origin: 'http://localhost:8000' }
  const c = new Client()
  expect((await c.request('POST', '/api/auth/request-password-reset', { email: 'sam@example.com' }, origin)).status).toBe(404)
  expect(outbox).toEqual([])
  expect((await c.request('GET', '/api/auth/reset-password/abc?callbackURL=/')).status).toBe(404)
})

test('changing the password emails a notice', async () => {
  const s = await setupStreamer()
  const r = await s.send('POST', '/api/auth/password', { current_password: PASSWORD, new_password: NEW_PASSWORD })
  expect(r.status).toBe(200)
  expect(outbox.map((m) => [m.to, m.subject])).toEqual([['owner@example.com', 'Your Stream Assistant password was changed']])
})

test('a pending grant emails the sign-up link, with names escaped', async () => {
  const s = await setupStreamer()
  await db.update(schema.tenants).set({ name: '<b>Owner & co</b>' }).where(eq(schema.tenants.id, s.tenantId))
  const r = await s.send('POST', s.path('/delegates'), { email: 'newmod@example.com', permissions: [] })
  const body = (await r.json()) as { url: string; emailed: boolean }
  expect(body.emailed).toBe(true)
  const [mail] = outbox
  expect(mail!.to).toBe('newmod@example.com')
  expect(mail!.text).toContain(body.url)
  expect(mail!.text).toContain('Owner gave you access to <b>Owner & co</b> on Stream Assistant. You can see how')
  expect(mail!.html).toContain('&lt;b&gt;Owner &amp; co&lt;/b&gt;')
  expect(mail!.html).not.toContain('<b>Owner')
})

test('without a Resend key, reset is unavailable and grants fall back to the copied link', async () => {
  const s = await setupStreamer()
  const saved = config.RESEND_API_KEY
  config.RESEND_API_KEY = undefined
  try {
    expect(await new Client().getJson('/api/auth/setup-status')).toMatchObject({ email_enabled: false })
    expect((await new Client().request('POST', '/api/auth/forgot-password', { email: 'owner@example.com' })).status).toBe(503)
    const r = await s.send('POST', s.path('/delegates'), { email: 'newmod@example.com', permissions: [] })
    expect(await r.json()).toMatchObject({ status: 'pending', emailed: false, url: expect.stringContaining('/invite/') })
    expect(outbox).toEqual([])
  } finally {
    config.RESEND_API_KEY = saved
  }
})

test('reset requests are rate limited per email', async () => {
  await makeUser('sam@example.com', 'streamer')
  const statuses: number[] = []
  for (let n = 0; n < 6; n++) {
    statuses.push((await new Client().request('POST', '/api/auth/forgot-password', { email: 'sam@example.com' }, { 'X-Forwarded-For': `10.0.0.${n}` })).status)
  }
  expect(statuses.slice(0, 5).every((x) => x === 200)).toBe(true)
  expect(statuses[5]).toBe(429)
  expect(outbox.length).toBe(5)
})
