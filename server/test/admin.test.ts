import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db, schema } from '../src/db'
import { Client, PASSWORD, makeUser, outbox, setupStreamer, signIn } from './helpers'

const idOf = async (email: string) => (await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, email)))[0]!.id
const users = async (c: Client) => (await c.getJson('/api/admin/users')).users as { email: string; disabled: boolean; is_platform_admin: boolean; owns_channel: string | null; helps_with: number }[]

test('only platform admins see the user list', async () => {
  const s = await setupStreamer()
  await makeUser('streamer@example.com', 'streamer')
  const list = await users(s)
  expect(list.map((x) => [x.email, x.is_platform_admin, x.owns_channel])).toEqual([
    ['streamer@example.com', false, 'streamer@example.com-chan'],
    ['owner@example.com', true, 'ownerchan'],
  ])
  const other = await signIn('streamer@example.com')
  expect((await other.request('GET', '/api/admin/users')).status).toBe(404)
  expect((await other.send('POST', '/api/admin/invites', { email: 'x@example.com' })).status).toBe(404)
  expect((await new Client().request('GET', '/api/admin/users')).status).toBe(401)
})

test('an account invite creates an account with no channel, once, for that email only', async () => {
  const s = await setupStreamer()
  const r = await s.send('POST', '/api/admin/invites', { email: 'New@Example.com' })
  expect(r.status).toBe(201)
  const { url, emailed } = (await r.json()) as { url: string; emailed: boolean }
  expect(emailed).toBe(true)
  expect(outbox.at(-1)).toMatchObject({ to: 'new@example.com', subject: 'Owner invited you to Stream Assistant' })
  expect((await s.send('POST', '/api/admin/invites', { email: 'owner@example.com' })).status).toBe(409)
  const token = url.split('/invite/')[1]!
  expect(await new Client().getJson(`/api/invites/${token}`)).toMatchObject({ tenant_id: null, tenant_name: null, email: 'new@example.com' })
  expect((await s.getJson('/api/admin/users')).invites.map((x: { email: string }) => x.email)).toEqual(['new@example.com'])

  const created = await new Client().request('POST', `/api/invites/${token}/accept-new`, { display_name: 'Newbie', password: PASSWORD })
  expect(created.status).toBe(200)
  expect(((await created.json()) as { memberships: unknown[] }).memberships).toEqual([])
  expect((await new Client().request('POST', `/api/invites/${token}/accept-new`, { display_name: 'X', password: PASSWORD })).status).toBe(404)
  expect((await s.getJson('/api/admin/users')).invites).toEqual([])
  // The new account can then create its own channel.
  const n = await signIn('new@example.com')
  expect((await n.send('POST', '/api/channels', { name: 'newchan' })).status).toBe(201)
})

test('disabling signs the account out everywhere and blocks sign-in until enabled', async () => {
  const s = await setupStreamer()
  await makeUser('mod@example.com', 'moderator', s.tenantId)
  const mod = await signIn('mod@example.com')
  const id = await idOf('mod@example.com')
  expect((await s.send('PATCH', `/api/admin/users/${id}`, { disabled: true })).status).toBe(200)
  expect((await mod.request('GET', '/api/auth/me')).status).toBe(401)
  const again = await new Client().request('POST', '/api/auth/login', { email: 'mod@example.com', password: PASSWORD })
  expect(again.status).toBe(403)
  // A wrong password still gets the usual answer, so the disabled state needs the password.
  expect((await new Client().request('POST', '/api/auth/login', { email: 'mod@example.com', password: 'wrong password here' })).status).toBe(401)
  expect((await users(s)).find((x) => x.email === 'mod@example.com')!.disabled).toBe(true)

  expect((await s.send('PATCH', `/api/admin/users/${id}`, { disabled: false })).status).toBe(200)
  expect((await new Client().request('POST', '/api/auth/login', { email: 'mod@example.com', password: PASSWORD })).status).toBe(200)
})

test('admins cannot lock themselves out, and can grant admin to others', async () => {
  const s = await setupStreamer()
  const me = await idOf('owner@example.com')
  expect((await s.send('PATCH', `/api/admin/users/${me}`, { disabled: true })).status).toBe(409)
  expect((await s.send('PATCH', `/api/admin/users/${me}`, { is_platform_admin: false })).status).toBe(409)
  expect((await s.send('DELETE', `/api/admin/users/${me}`)).status).toBe(409)
  await makeUser('helper@example.com', null)
  expect((await s.send('PATCH', `/api/admin/users/${await idOf('helper@example.com')}`, { is_platform_admin: true })).status).toBe(200)
  const h = await signIn('helper@example.com')
  expect((await h.request('GET', '/api/admin/users')).status).toBe(200)
})

test('a reset link works for the user, and deleting refuses channel owners', async () => {
  const s = await setupStreamer()
  await makeUser('owner2@example.com', 'streamer')
  await makeUser('gone@example.com', 'moderator', s.tenantId)
  const r = await s.send('POST', `/api/admin/users/${await idOf('gone@example.com')}/reset-link`)
  const { url } = (await r.json()) as { url: string }
  const token = new URL(url).searchParams.get('token')!
  const NEW = ['brand', 'new', 'pass', 'phrase'].join(' ')
  expect((await new Client().request('POST', '/api/auth/reset-password', { token, new_password: NEW })).status).toBe(200)
  expect((await new Client().request('POST', '/api/auth/login', { email: 'gone@example.com', password: NEW })).status).toBe(200)

  expect((await s.send('DELETE', `/api/admin/users/${await idOf('owner2@example.com')}`)).status).toBe(409)
  expect((await s.send('DELETE', `/api/admin/users/${await idOf('gone@example.com')}`)).status).toBe(204)
  expect((await users(s)).map((x) => x.email).sort()).toEqual(['owner2@example.com', 'owner@example.com'])
  expect((await s.getJson(s.path('/members'))).members.map((x: { email: string }) => x.email)).toEqual(['owner@example.com'])
})

test('signing in by channel name works for its owner only, and an ambiguous name matches nobody', async () => {
  await setupStreamer()
  const byName = await new Client().request('POST', '/api/auth/login', { login: 'OwnerChan', password: PASSWORD })
  expect(byName.status).toBe(200)
  expect(((await byName.json()) as { email: string }).email).toBe('owner@example.com')
  expect((await new Client().request('POST', '/api/auth/login', { login: 'ownerchan', password: 'wrong password here' })).status).toBe(401)
  // Two channels with the same name: neither owner signs in by it.
  await makeUser('dup@example.com', 'streamer')
  await db.update(schema.tenants).set({ name: 'OWNERCHAN' }).where(eq(schema.tenants.name, 'dup@example.com-chan'))
  expect((await new Client().request('POST', '/api/auth/login', { login: 'ownerchan', password: PASSWORD })).status).toBe(401)
  // Email still works, with either field name.
  expect((await new Client().request('POST', '/api/auth/login', { login: 'Owner@Example.com', password: PASSWORD })).status).toBe(200)
  expect((await new Client().request('POST', '/api/auth/login', { email: 'owner@example.com', password: PASSWORD })).status).toBe(200)
})
