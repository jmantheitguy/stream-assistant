// Platform administration: every account on this server. Only platform admins reach these
// routes; everyone else gets 404, as for any unknown path.

import { and, desc, eq, isNull, max, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { createResetLink } from '../auth'
import { db, schema } from '../db'
import { appUrl, message, sendEmail } from '../email'
import { type AppEnv, HttpError, audit, clientIp, parseBody, platformAdmin, requireAuth } from '../http'
import { hashToken, newToken } from '../security'
import { email } from './auth'

const INVITE_TTL_MS = 14 * 24 * 3600 * 1000
const u = schema.user
const i = schema.invites
const m = schema.memberships

const InviteBody = z.object({ email })
const UserPatch = z.object({ disabled: z.boolean().optional(), is_platform_admin: z.boolean().optional() }).refine((b) => Object.keys(b).length > 0, 'Nothing to change')

async function target(userId: string) {
  const [row] = z.string().min(1).max(100).safeParse(userId).success ? await db.select().from(u).where(eq(u.id, userId)) : []
  if (!row) throw new HttpError(404, 'Not found')
  return row
}

async function listUsers() {
  const lastLogin = db
    .select({ userId: schema.auditLogs.actorUserId, at: max(schema.auditLogs.createdAt).as('at') })
    .from(schema.auditLogs)
    .where(eq(schema.auditLogs.action, 'auth.login'))
    .groupBy(schema.auditLogs.actorUserId)
    .as('last_login')
  const users = await db
    .select({ id: u.id, email: u.email, name: u.name, isPlatformAdmin: u.isPlatformAdmin, disabledAt: u.disabledAt, createdAt: u.createdAt, lastLogin: lastLogin.at })
    .from(u)
    .leftJoin(lastLogin, eq(lastLogin.userId, u.id))
    .orderBy(desc(u.createdAt))
  const channels = await db
    .select({ userId: m.userId, role: m.role, name: schema.tenants.name })
    .from(m)
    .innerJoin(schema.tenants, eq(schema.tenants.id, m.tenantId))
  const twitch = await db.select({ userId: schema.account.userId }).from(schema.account).where(eq(schema.account.providerId, 'twitch'))
  return users.map((x) => ({
    id: x.id,
    email: x.email,
    display_name: x.name,
    is_platform_admin: x.isPlatformAdmin,
    disabled: !!x.disabledAt,
    created_at: x.createdAt,
    last_sign_in_at: x.lastLogin,
    owns_channel: channels.find((c) => c.userId === x.id && c.role === 'streamer')?.name ?? null,
    helps_with: channels.filter((c) => c.userId === x.id && c.role !== 'streamer').length,
    twitch_linked: twitch.some((t) => t.userId === x.id),
  }))
}

const pendingInvites = () =>
  db
    .select({ id: i.id, email: i.email, created_at: i.createdAt, expires_at: i.expiresAt })
    .from(i)
    .where(and(isNull(i.tenantId), isNull(i.acceptedAt), sql`${i.expiresAt} > now()`))
    .orderBy(desc(i.createdAt))

/** Routes under /api/admin. */
export const adminRoutes = new Hono<AppEnv>()
  .use(requireAuth, platformAdmin)

  .get('/users', async (c) => c.json({ users: await listUsers(), invites: await pendingInvites() }))

  .post('/invites', async (c) => {
    // A sign-up link for a new account. Once in, they create their own channel or get access to one.
    const body = await parseBody(c, InviteBody)
    const actor = c.get('auth').user
    const [existing] = await db.select({ id: u.id }).from(u).where(eq(u.email, body.email))
    if (existing) throw new HttpError(409, 'An account with this email already exists')
    const token = newToken()
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS)
    await db.transaction(async (tx) => {
      // A new invite for the same email replaces the old one, and its link.
      await tx.delete(i).where(and(isNull(i.tenantId), eq(i.email, body.email), isNull(i.acceptedAt)))
      await tx.insert(i).values({ tenantId: null, role: null, email: body.email, tokenHash: hashToken(token), createdBy: actor.id, expiresAt })
      await audit(tx, 'admin.user_invited', { actorUserId: actor.id, ip: clientIp(c), details: { email: body.email } })
    })
    const url = appUrl(`/invite/${token}`)
    const emailed = await sendEmail(
      message(
        body.email,
        `${actor.name} invited you to Stream Assistant`,
        [`${actor.name} invited you to create a Stream Assistant account, an AI co-host for your Twitch chat.`, 'Create your account with this email to get started. The link expires in 14 days.'],
        { label: 'Create your account', url },
        'If you were not expecting this, you can ignore it.',
      ),
    )
    return c.json({ url, expires_at: expiresAt, emailed }, 201)
  })

  .delete('/invites/:inviteId', async (c) => {
    const id = c.req.param('inviteId')
    if (!z.uuid().safeParse(id).success) throw new HttpError(404, 'Not found')
    const gone = await db.delete(i).where(and(eq(i.id, id), isNull(i.tenantId), isNull(i.acceptedAt))).returning({ email: i.email })
    if (gone[0]) await audit(db, 'admin.invite_cancelled', { actorUserId: c.get('auth').user.id, ip: clientIp(c), details: { email: gone[0].email } })
    return c.body(null, 204)
  })

  .patch('/users/:userId', async (c) => {
    const body = await parseBody(c, UserPatch)
    const actor = c.get('auth').user
    const t = await target(c.req.param('userId'))
    // Nobody locks themselves out, so there is always an admin who can undo a mistake.
    if (t.id === actor.id) throw new HttpError(409, 'You can’t disable your own account or remove your own admin access')
    await db.transaction(async (tx) => {
      if (body.disabled !== undefined) {
        await tx.update(u).set({ disabledAt: body.disabled ? new Date() : null }).where(eq(u.id, t.id))
        // Signs them out everywhere at once.
        if (body.disabled) await tx.delete(schema.session).where(eq(schema.session.userId, t.id))
        await audit(tx, body.disabled ? 'admin.user_disabled' : 'admin.user_enabled', { actorUserId: actor.id, ip: clientIp(c), details: { email: t.email } })
      }
      if (body.is_platform_admin !== undefined) {
        await tx.update(u).set({ isPlatformAdmin: body.is_platform_admin }).where(eq(u.id, t.id))
        await audit(tx, body.is_platform_admin ? 'admin.admin_granted' : 'admin.admin_revoked', { actorUserId: actor.id, ip: clientIp(c), details: { email: t.email } })
      }
    })
    return c.json({ users: await listUsers(), invites: await pendingInvites() })
  })

  .post('/users/:userId/reset-link', async (c) => {
    // Emails the link when email is set up, and returns it either way so the admin can pass it on.
    const t = await target(c.req.param('userId'))
    if (t.disabledAt) throw new HttpError(409, 'Enable the account first')
    const url = await createResetLink(t.id)
    await audit(db, 'auth.reset_link_created', { actorUserId: c.get('auth').user.id, ip: clientIp(c), details: { via: 'admin', email: t.email } })
    const emailed = await sendEmail(
      message(t.email, 'Reset your Stream Assistant password', [`Hi ${t.name},`, 'An administrator sent you a link to choose a new password. It works once, for one hour.'], {
        label: 'Choose a new password',
        url,
      }),
    )
    return c.json({ url, emailed })
  })

  .delete('/users/:userId', async (c) => {
    // Removes the account with its sessions and access. A channel owner transfers the channel first.
    const actor = c.get('auth').user
    const t = await target(c.req.param('userId'))
    if (t.id === actor.id) throw new HttpError(409, 'You can’t delete your own account')
    await db.transaction(async (tx) => {
      const [owned] = await tx
        .select({ name: schema.tenants.name })
        .from(m)
        .innerJoin(schema.tenants, eq(schema.tenants.id, m.tenantId))
        .where(and(eq(m.userId, t.id), eq(m.role, 'streamer')))
      if (owned) throw new HttpError(409, `${t.name} owns ${owned.name}. They need to transfer it to someone first.`)
      await tx.delete(u).where(eq(u.id, t.id))
      await audit(tx, 'admin.user_deleted', { actorUserId: actor.id, ip: clientIp(c), details: { email: t.email, name: t.name } })
    })
    return c.body(null, 204)
  })
