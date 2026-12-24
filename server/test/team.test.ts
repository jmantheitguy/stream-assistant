import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db, schema } from '../src/db'
import { PRESETS, type Permission } from '../src/permissions'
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

/** Grants a preset (Manager: settings; Moderator: read-only) or an exact permission list. */
async function grant(s: Client, emailAddress: string, access: keyof typeof PRESETS | Permission[]) {
  const permissions = Array.isArray(access) ? access : PRESETS[access]
  const r = await s.send('POST', s.path('/delegates'), { email: emailAddress, permissions })
  expect(r.status).toBe(201)
  return (await r.json()) as { status: 'granted' | 'pending'; url?: string; emailed?: boolean }
}

const tokenOf = (url: string) => url.split('/invite/')[1]!

const tenants = (me: { memberships: { tenant_id: string; role: string }[] }) => me.memberships.map((x) => [x.tenant_id, x.role])

test('granting an existing account gives access at once, next to its own channel', async () => {
  const s = await setupStreamer()
  const ownChannel = await makeUser('ally@example.com', 'streamer')
  // No email for this: the free Resend quota is kept for sign-up links and resets.
  expect(await grant(s, 'Ally@Example.com', 'manager')).toEqual({ status: 'granted', emailed: false })
  expect(outbox).toEqual([])
  const ally = await signIn('ally@example.com')
  expect(tenants(await ally.getJson('/api/auth/me'))).toEqual([
    [ownChannel, 'streamer'],
    [s.tenantId, 'manager'],
  ])
  // Granting the same account twice is refused, not duplicated.
  expect((await s.send('POST', s.path('/delegates'), { email: 'ally@example.com', permissions: [] })).status).toBe(409)
})

test('a grant to a new email gives a sign-up link only that email can use, once', async () => {
  const s = await setupStreamer()
  const { status, url } = await grant(s, 'newmod@example.com', 'moderator')
  expect(status).toBe('pending')
  const token = tokenOf(url!)
  expect(await new Client().getJson(`/api/invites/${token}`)).toMatchObject({ tenant_name: 'ownerchan', role: 'moderator', permissions: [], email: 'newmod@example.com', invited_by: 'Owner' })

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
  expect((await mgr.send('POST', s.path('/delegates'), { email: 'x@example.com', permissions: [] })).status).toBe(404)

  expect((await mod.send('PUT', s.path('/personality'), personality)).status).toBe(404)
  expect((await mod.send('POST', s.path('/playground/messages'), { author: 'a', text: 'hi' })).status).toBe(404)
  // Moderators learn whether replies can run, but never see key details.
  expect(await mod.getJson(s.path('/ai-status'))).toEqual({ has_key: true })
  expect((await mod.request('GET', s.path('/credentials'))).status).toBe(404)

  // Promoting the moderator takes effect on their next request.
  const { members } = await s.getJson(s.path('/members'))
  const modId = members.find((x: { email: string }) => x.email === 'mod@example.com').user_id
  expect((await s.send('PATCH', s.path(`/members/${modId}`), { permissions: PRESETS.manager })).status).toBe(204)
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
  expect((await s.send('PATCH', s.path(`/members/${id('owner@example.com')}`), { permissions: [] })).status).toBe(409)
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
  expect((await rival.send('POST', s.path('/delegates'), { email: 'rival@example.com', permissions: [] })).status).toBe(404)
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
  expect(outbox).toEqual([])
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
  // A manager cannot transfer.
  expect((await b.send('POST', s.path('/transfer'), { user_id: busy, password: PASSWORD })).status).toBe(404)
})

test('a platform admin sees every channel and can transfer one they are not part of', async () => {
  const s = await setupStreamer()
  const otherChannel = await makeUser('busy@example.com', 'streamer')
  await makeUser('helper@example.com', 'moderator', otherChannel)
  const me = await s.getJson('/api/auth/me')
  expect(me.admin_channels).toEqual([{ tenant_id: otherChannel, tenant_name: 'busy@example.com-chan' }])
  // Not for anyone else: the other owner sees only their own channel.
  const b = await signIn('busy@example.com')
  expect((await b.getJson('/api/auth/me')).admin_channels).toEqual([])
  // Owner-only switches too, such as the voice app's log sharing.
  const voice = { wake_word: 'Proto', speak_replies: true, post_to_chat: false, share_log: true }
  expect((await s.send('PUT', `/api/tenants/${otherChannel}/voice`, voice)).status).toBe(200)
  expect((await b.getJson(`/api/tenants/${otherChannel}/voice`)).settings.share_log).toBe(true)
  // The admin's own password, not the owner's.
  expect((await s.send('POST', `/api/tenants/${otherChannel}/transfer`, { user_id: await userId('helper@example.com'), password: 'wrong password here' })).status).toBe(400)
  expect((await s.send('POST', `/api/tenants/${otherChannel}/transfer`, { user_id: await userId('helper@example.com'), password: PASSWORD })).status).toBe(200)
  expect(tenants(await b.getJson('/api/auth/me'))).toEqual([[otherChannel, 'manager']])
  expect(tenants(await (await signIn('helper@example.com')).getJson('/api/auth/me'))).toEqual([[otherChannel, 'streamer']])
})

test('each permission opens exactly its own area, and changes take effect on the next request', async () => {
  const s = await setupStreamer()
  await makeUser('keys@example.com', null)
  await grant(s, 'keys@example.com', ['api_keys', 'twitch'])
  const d = await signIn('keys@example.com')
  const me = await d.getJson('/api/auth/me')
  expect(me.memberships).toEqual([{ tenant_id: s.tenantId, tenant_name: 'ownerchan', role: 'manager', permissions: ['api_keys', 'twitch'], team_role: null }])

  // Granted: API keys and Twitch connections.
  // (Saving a key checks it with the provider, so removing one stands in for both.)
  expect((await d.send('DELETE', s.path('/credentials/openai'))).status).toBe(204)
  expect((await d.request('GET', s.path('/credentials'))).status).toBe(200)
  expect((await d.send('POST', s.path('/twitch/bot/connect'))).status).toBe(200)
  // Not granted: every other area, while reading stays open.
  const personality = await d.getJson(s.path('/personality'))
  expect((await d.send('PUT', s.path('/personality'), personality)).status).toBe(404)
  // The API key card needs the model settings, so key holders read them but cannot change them.
  const ai = await d.getJson(s.path('/ai-settings'))
  expect((await d.send('PUT', s.path('/ai-settings'), ai)).status).toBe(404)
  expect((await d.send('POST', s.path('/playground/messages'), { author: 'a', text: 'hi' })).status).toBe(404)
  expect((await d.request('GET', s.path('/audit-logs'))).status).toBe(404)
  const chat = await d.getJson(s.path('/chat'))
  expect((await d.send('PUT', s.path('/chat'), chat.settings)).status).toBe(404)
  expect((await d.send('POST', s.path('/chat/pause'), { minutes: 5 })).status).toBe(404)
  // Even with every permission, the team and the channel stay with the owner.
  const id = me.id
  expect((await s.send('PATCH', s.path(`/members/${id}`), { permissions: ['personality', 'ai_budget', 'playground', 'live_chat', 'activity', 'api_keys', 'twitch'] })).status).toBe(204)
  expect((await d.send('PUT', s.path('/personality'), personality)).status).toBe(200)
  expect((await d.send('PUT', s.path('/chat'), chat.settings)).status).toBe(200)
  expect((await d.request('GET', s.path('/members'))).status).toBe(404)
  expect((await d.send('PATCH', s.path(`/members/${id}`), { permissions: [] })).status).toBe(404)
  expect((await d.send('POST', s.path('/transfer'), { user_id: id, password: PASSWORD })).status).toBe(404)
  // Taking everything away leaves read-only access, at once.
  expect((await s.send('PATCH', s.path(`/members/${id}`), { permissions: [] })).status).toBe(204)
  expect((await d.send('DELETE', s.path('/credentials/openai'))).status).toBe(404)
  expect((await d.request('GET', s.path('/usage/summary'))).status).toBe(200)
})

test('unknown permissions are refused, and a pending grant carries its permissions to the new account', async () => {
  const s = await setupStreamer()
  expect((await s.send('POST', s.path('/delegates'), { email: 'x@example.com', permissions: ['team'] })).status).toBe(422)
  const { url } = await grant(s, 'newbie@example.com', ['live_chat', 'playground'])
  expect(await new Client().getJson(`/api/invites/${tokenOf(url!)}`)).toMatchObject({ permissions: ['playground', 'live_chat'] })
  const r = await new Client().request('POST', `/api/invites/${tokenOf(url!)}/accept-new`, { display_name: 'New', password: PASSWORD })
  const body = (await r.json()) as { memberships: { permissions: string[] }[] }
  expect(body.memberships[0]!.permissions).toEqual(['playground', 'live_chat'])
})

test('a custom role sets the dashboard permissions of everyone holding it, and deleting it leaves them read-only', async () => {
  const s = await setupStreamer()
  const r = await s.send('POST', s.path('/roles'), { name: 'Editors', permissions: ['personality'], twitch_logins: ['@Some_Mod'] })
  expect(r.status).toBe(201)
  const role = (await r.json()) as { id: string; twitch_logins: string[] }
  expect(role.twitch_logins).toEqual(['some_mod'])
  expect((await s.send('POST', s.path('/roles'), { name: 'Editors', permissions: [], twitch_logins: [] })).status).toBe(409)

  await makeUser('ed@example.com', null)
  expect((await s.send('POST', s.path('/delegates'), { email: 'ed@example.com', team_role_id: role.id })).status).toBe(201)
  const d = await signIn('ed@example.com')
  expect((await d.getJson('/api/auth/me')).memberships[0]).toMatchObject({ permissions: ['personality'], team_role: 'Editors' })
  const personality = await d.getJson(s.path('/personality'))
  expect((await d.send('PUT', s.path('/personality'), personality)).status).toBe(200)
  expect((await d.request('GET', s.path('/audit-logs'))).status).toBe(404)

  // Editing the role changes what its holders can do on their next request.
  expect((await s.send('PUT', s.path(`/roles/${role.id}`), { name: 'Editors', permissions: ['activity'], twitch_logins: [] })).status).toBe(200)
  expect((await d.send('PUT', s.path('/personality'), personality)).status).toBe(404)
  expect((await d.request('GET', s.path('/audit-logs'))).status).toBe(200)
  // Only the owner manages roles.
  expect((await d.request('GET', s.path('/roles'))).status).toBe(404)

  expect((await s.send('DELETE', s.path(`/roles/${role.id}`))).status).toBe(204)
  expect((await d.getJson('/api/auth/me')).memberships[0]).toMatchObject({ role: 'moderator', permissions: [], team_role: null })
  expect((await d.request('GET', s.path('/audit-logs'))).status).toBe(404)
  expect((await d.request('GET', s.path('/usage/summary'))).status).toBe(200)
})

test("a role from another channel cannot be granted", async () => {
  const s = await setupStreamer()
  const other = await makeUser('other@example.com', 'streamer')
  const o = await signIn('other@example.com')
  const r = await o.send('POST', `/api/tenants/${other}/roles`, { name: 'Theirs', permissions: ['api_keys'], twitch_logins: [] })
  const theirs = (await r.json()) as { id: string }
  expect((await s.send('POST', s.path('/delegates'), { email: 'x@example.com', team_role_id: theirs.id })).status).toBe(404)
})
