import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db, schema } from '../src/db'
import { Client, PASSWORD, makeUser, outbox, setupStreamer, signIn } from './helpers'

const NEW_PASSWORD = ['another', 'long', 'pass', 'phrase'].join(' ')

test('changing the password needs the current one and signs out other devices', async () => {
  const s = await setupStreamer()
  const laptop = await signIn('owner@example.com')
  const wrong = await s.send('POST', '/api/auth/password', { current_password: 'not my password', new_password: NEW_PASSWORD })
  expect(wrong.status).toBe(400)

  const r = await s.send('POST', '/api/auth/password', { current_password: PASSWORD, new_password: NEW_PASSWORD })
  expect(r.status).toBe(200)
  s.adopt((await r.json()) as Parameters<Client['adopt']>[0])
  // This device keeps working with the new session and CSRF token.
  expect((await s.request('GET', '/api/auth/me')).status).toBe(200)
  expect((await s.send('DELETE', s.path('/playground/messages'))).status).toBe(204)
  // The other device was signed out.
  expect((await laptop.request('GET', '/api/auth/me')).status).toBe(401)

  const old = await new Client().request('POST', '/api/auth/login', { email: 'owner@example.com', password: PASSWORD })
  expect(old.status).toBe(401)
  const fresh = await new Client().request('POST', '/api/auth/login', { email: 'owner@example.com', password: NEW_PASSWORD })
  expect(fresh.status).toBe(200)
})

test("Better Auth's own change-password endpoint is closed", async () => {
  const s = await setupStreamer()
  const r = await s.request('POST', '/api/auth/change-password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, { Origin: 'http://localhost:8000' })
  expect(r.status).toBe(404)
})

async function grant(s: Client, emailAddress: string, role: 'manager' | 'moderator') {
  const r = await s.send('POST', s.path('/delegates'), { email: emailAddress, role })
  expect(r.status).toBe(201)
  return (await r.json()) as { status: 'granted' | 'pending'; url?: string; emailed?: boolean }
}

const tokenOf = (url: string) => url.split('/invite/')[1]!

const tenants = (me: { memberships: { tenant_id: string; role: string }[] }) => me.memberships.map((x) => [x.tenant_id, x.role])

test('granting an existing account gives access at once, next to its own channel', async () => {
  const s = await setupStreamer()
  const ownChannel = await makeUser('ally@example.com', 'streamer')
  expect(await grant(s, 'Ally@Example.com', 'manager')).toEqual({ status: 'granted', emailed: true })
  const ally = await signIn('ally@example.com')
  expect(tenants(await ally.getJson('/api/auth/me'))).toEqual([
    [ownChannel, 'streamer'],
    [s.tenantId, 'manager'],
  ])
  // Granting the same account twice is refused, not duplicated.
  expect((await s.send('POST', s.path('/delegates'), { email: 'ally@example.com', role: 'moderator' })).status).toBe(409)
})

test('a grant to a new email gives a sign-up link only that email can use, once', async () => {
  const s = await setupStreamer()
  const { status, url } = await grant(s, 'newmod@example.com', 'moderator')
  expect(status).toBe('pending')
  const token = tokenOf(url!)
  expect(await new Client().getJson(`/api/invites/${token}`)).toMatchObject({ tenant_name: 'ownerchan', role: 'moderator', email: 'newmod@example.com', invited_by: 'Owner' })

  const r = await new Client().request('POST', `/api/invites/${token}/accept-new`, { display_name: 'Mo', password: PASSWORD })
  expect(r.status).toBe(200)
  const body = (await r.json()) as { email: string; memberships: { tenant_id: string; role: string }[] }
  expect(body.email).toBe('newmod@example.com')
  expect(tenants(body)).toEqual([[s.tenantId, 'moderator']])

  expect((await new Client().request('POST', `/api/invites/${token}/accept-new`, { display_name: 'X', password: PASSWORD })).status).toBe(404)
  const team = await s.getJson(s.path('/members'))
  expect(team.members.map((x: { email: string }) => x.email)).toEqual(['owner@example.com', 'newmod@example.com'])
  expect(team.pending).toEqual([])
})

test('a pending grant is claimed when that email signs in, and a cancelled one is not', async () => {
  const s = await setupStreamer()
  // Created before the account existed, as if the account were made some other way.
  await db.insert(schema.invites).values({ tenantId: s.tenantId, email: 'late@example.com', tokenHash: Buffer.from('x'), role: 'manager', expiresAt: new Date(Date.now() + 60_000) })
  const { url } = await grant(s, 'cancelled@example.com', 'manager')
  const { pending } = await s.getJson(s.path('/members'))
  const cancelled = pending.find((p: { email: string }) => p.email === 'cancelled@example.com')
  expect((await s.send('DELETE', s.path(`/delegates/pending/${cancelled.id}`))).status).toBe(204)
  expect((await new Client().request('GET', `/api/invites/${tokenOf(url!)}`)).status).toBe(404)

  await makeUser('late@example.com', null)
  expect(tenants(await (await signIn('late@example.com')).getJson('/api/auth/me'))).toEqual([[s.tenantId, 'manager']])
})

test('a signed-in account cannot accept an invite meant for another email', async () => {
  const s = await setupStreamer()
  const { url } = await grant(s, 'intended@example.com', 'manager')
  await makeUser('wrong@example.com', null)
  const wrong = await signIn('wrong@example.com')
  expect((await wrong.send('POST', `/api/invites/${tokenOf(url!)}/accept`)).status).toBe(403)
  expect(tenants(await wrong.getJson('/api/auth/me'))).toEqual([])
})

test('managers edit settings but not keys, Twitch, or access; moderators only read', async () => {
  const s = await setupStreamer()
  await makeUser('manager@example.com', null)
  await makeUser('mod@example.com', null)
  await grant(s, 'manager@example.com', 'manager')
  await grant(s, 'mod@example.com', 'moderator')
  const mgr = await signIn('manager@example.com')
  const mod = await signIn('mod@example.com')

  const personality = await mgr.getJson(s.path('/personality'))
  expect((await mgr.send('PUT', s.path('/personality'), { ...personality, assistant_name: 'Pixel' })).status).toBe(200)
  const budget = { monthly_cap_usd: '5', daily_cap_usd: null, hourly_request_limit: 100, nonessential_cutoff_pct: 90 }
  expect((await mgr.send('PUT', s.path('/budget'), budget)).status).toBe(200)
  expect((await mgr.request('GET', s.path('/audit-logs'))).status).toBe(200)
  expect((await mgr.send('PUT', s.path('/credentials/openai'), { api_key: 'sk-manager-key-1234' })).status).toBe(404)
  expect((await mgr.send('POST', s.path('/twitch/bot/connect'))).status).toBe(404)
  expect((await mgr.request('GET', s.path('/members'))).status).toBe(404)
  expect((await mgr.send('POST', s.path('/delegates'), { email: 'x@example.com', role: 'manager' })).status).toBe(404)

  expect((await mod.send('PUT', s.path('/personality'), personality)).status).toBe(404)
  expect((await mod.send('POST', s.path('/playground/messages'), { author: 'a', text: 'hi' })).status).toBe(404)
  // Moderators learn whether replies can run, but never see key details.
  expect(await mod.getJson(s.path('/ai-status'))).toEqual({ has_key: true })
  expect((await mod.request('GET', s.path('/credentials'))).status).toBe(404)

  // Promoting the moderator takes effect on their next request.
  const { members } = await s.getJson(s.path('/members'))
  const modId = members.find((x: { email: string }) => x.email === 'mod@example.com').user_id
  expect((await s.send('PATCH', s.path(`/members/${modId}`), { role: 'manager' })).status).toBe(204)
  expect((await mod.send('PUT', s.path('/personality'), personality)).status).toBe(200)
})

test('owners remove delegates and delegates can leave; the owner cannot be removed', async () => {
  const s = await setupStreamer()
  await makeUser('a@example.com', null)
  await makeUser('b@example.com', null)
  await grant(s, 'a@example.com', 'manager')
  await grant(s, 'b@example.com', 'moderator')
  const a = await signIn('a@example.com')
  const b = await signIn('b@example.com')
  const { members } = await s.getJson(s.path('/members'))
  const id = (e: string) => members.find((x: { email: string }) => x.email === e).user_id

  expect((await s.send('DELETE', s.path(`/members/${id('owner@example.com')}`))).status).toBe(409)
  expect((await s.send('PATCH', s.path(`/members/${id('owner@example.com')}`), { role: 'moderator' })).status).toBe(409)
  expect((await s.send('POST', s.path('/leave'))).status).toBe(409)

  expect((await s.send('DELETE', s.path(`/members/${id('a@example.com')}`))).status).toBe(204)
  expect((await a.request('GET', s.path('/personality'))).status).toBe(404)
  const left = await b.send('POST', s.path('/leave'))
  expect(left.status).toBe(200)
  expect(((await left.json()) as { memberships: unknown[] }).memberships).toEqual([])
  expect((await b.request('GET', s.path('/personality'))).status).toBe(404)
})

test('any account can create one channel, which must bring its own AI key', async () => {
  const s = await setupStreamer()
  await makeUser('solo@example.com', null)
  const solo = await signIn('solo@example.com')
  const r = await solo.send('POST', '/api/channels', { name: 'solochan' })
  expect(r.status).toBe(201)
  solo.adopt((await r.json()) as Parameters<Client['adopt']>[0])
  expect((await solo.send('POST', '/api/channels', { name: 'again' })).status).toBe(409)
  // Two requests at once still make only one channel.
  await makeUser('quick@example.com', null)
  const quick = await signIn('quick@example.com')
  const both = await Promise.all([1, 2].map((n) => quick.send('POST', '/api/channels', { name: `quick${n}` })))
  expect(both.map((x) => x.status).sort()).toEqual([201, 409])
  // The server's own key pays only for the administrator's channels.
  expect(await solo.getJson(solo.path('/credentials'))).toEqual([{ provider: 'openai', source: 'none', key_hint: null }])
  expect(await s.getJson(s.path('/credentials'))).toEqual([{ provider: 'openai', source: 'platform', key_hint: '0000' }])
})

test("another channel's owner cannot manage this channel's access", async () => {
  const s = await setupStreamer()
  await makeUser('rival@example.com', 'streamer')
  const rival = await signIn('rival@example.com')
  expect((await rival.request('GET', s.path('/members'))).status).toBe(404)
  expect((await rival.send('POST', s.path('/delegates'), { email: 'rival@example.com', role: 'manager' })).status).toBe(404)
})

async function userId(emailAddress: string) {
  const [row] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, emailAddress))
  return row!.id
}

test('the owner can hand the channel to a delegate and stays on as a manager', async () => {
  const s = await setupStreamer()
  await makeUser('heir@example.com', null)
  await grant(s, 'heir@example.com', 'moderator')
  const heirId = await userId('heir@example.com')
  outbox.length = 0

  const wrong = await s.send('POST', s.path('/transfer'), { user_id: heirId, password: 'not my password' })
  expect(wrong.status).toBe(400)
  const r = await s.send('POST', s.path('/transfer'), { user_id: heirId, password: PASSWORD })
  expect(r.status).toBe(200)
  expect(tenants((await r.json()) as Parameters<typeof tenants>[0])).toEqual([[s.tenantId, 'manager']])

  const heir = await signIn('heir@example.com')
  expect(tenants(await heir.getJson('/api/auth/me'))).toEqual([[s.tenantId, 'streamer']])
  expect((await heir.request('GET', s.path('/members'))).status).toBe(200)
  // Only the new owner is listed as owner; the old one is now a manager.
  const team = await heir.getJson(s.path('/members'))
  expect(team.members.map((x: { email: string; role: string }) => [x.email, x.role])).toEqual([
    ['owner@example.com', 'manager'],
    ['heir@example.com', 'streamer'],
  ])
  expect(outbox.map((x) => [x.to, x.subject])).toEqual([['heir@example.com', 'You now own ownerchan on Stream Assistant']])
  // The old owner can no longer transfer it.
  expect((await s.send('POST', s.path('/transfer'), { user_id: heirId, password: PASSWORD })).status).toBe(403)
})

test('a transfer needs a delegate of this channel who owns no channel yet', async () => {
  const s = await setupStreamer()
  const otherChannel = await makeUser('busy@example.com', 'streamer')
  await grant(s, 'busy@example.com', 'manager')
  await makeUser('stranger@example.com', null)
  const busy = await userId('busy@example.com')

  expect((await s.send('POST', s.path('/transfer'), { user_id: busy, password: PASSWORD })).status).toBe(409)
  expect((await s.send('POST', s.path('/transfer'), { user_id: await userId('stranger@example.com'), password: PASSWORD })).status).toBe(404)
  expect((await s.send('POST', s.path('/transfer'), { user_id: await userId('owner@example.com'), password: PASSWORD })).status).toBe(404)
  // Nothing changed.
  const team = await s.getJson(s.path('/members'))
  expect(team.members.map((x: { role: string }) => x.role)).toEqual(['streamer', 'manager'])
  const b = await signIn('busy@example.com')
  expect(tenants(await b.getJson('/api/auth/me'))).toEqual([
    [otherChannel, 'streamer'],
    [s.tenantId, 'manager'],
  ])
  // A manager cannot transfer, and a platform admin cannot transfer a channel they do not own.
  expect((await b.send('POST', s.path('/transfer'), { user_id: busy, password: PASSWORD })).status).toBe(404)
  const [a] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, 'owner@example.com'))
  await db.insert(schema.memberships).values({ userId: a!.id, tenantId: otherChannel, role: 'moderator' })
  await makeUser('helper@example.com', 'moderator', otherChannel)
  const helper = await userId('helper@example.com')
  expect((await s.send('POST', `/api/tenants/${otherChannel}/transfer`, { user_id: helper, password: PASSWORD })).status).toBe(403)
})
