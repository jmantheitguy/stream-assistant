// Delegate access, like StreamElements managers. Every account is its own and may own one
// channel; owners grant other accounts access to theirs by email. An existing account gets
// access at once. Otherwise the grant waits, with a sign-up link only that email can use,
// and is claimed when an account with that email is created or signs in.

import { and, asc, count, eq, gt, isNull, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { auth } from '../auth'
import { db, schema } from '../db'
import { appUrl, message, sendEmail } from '../email'
import { type AppEnv, HttpError, anyMember, audit, clientIp, effectivePermissions, isUniqueViolation, ownerOnly, parseBody, requireAuth } from '../http'
import { COMMANDS, type ChatAccess, PERMISSIONS, type Permission, PermissionList, roleFor } from '../permissions'
import { hashToken, loginLimiter, newToken } from '../security'
import { claimGrants, createChannel, createCredentialUser, email, me, newPassword, signIn } from './auth'

const INVITE_TTL_MS = 14 * 24 * 3600 * 1000
const i = schema.invites
const m = schema.memberships

/** A chat access setting with one custom role taken out of every rule. */
function withoutRole(a: ChatAccess, roleId: string): ChatAccess {
  const drop = (r: { level: ChatAccess['groups'][number]['rule']['level']; roles: string[] }) => ({ ...r, roles: r.roles.filter((x) => x !== roleId) })
  return {
    groups: a.groups.map((g) => ({ ...g, rule: drop(g.rule) })),
    commands: Object.fromEntries(COMMANDS.map((k) => [k, { ...a.commands[k], rule: drop(a.commands[k].rule) }])) as ChatAccess['commands'],
  }
}

const inviteUrl = (token: string) => appUrl(`/invite/${token}`)

/** How a set of permissions reads in an email. */
const PERMISSION_LABEL: Record<Permission, string> = {
  personality: 'the personality',
  ai_budget: 'AI and budget settings',
  playground: 'the chat playground',
  live_chat: 'live chat replies',
  activity: 'the activity log',
  api_keys: 'API keys',
  twitch: 'Twitch connections',
  discord: 'the Discord clips channel',
}
const canDo = (p: Permission[]) =>
  p.length ? `You can work on ${p.map((x) => PERMISSION_LABEL[x]).join(', ')}.` : 'You can see how the channel’s co-host is doing, without changing anything.'

// A delegate gets either a custom role or their own list of permissions. Ownership itself is
// never delegated, and managing the team stays with the owner.
const AccessBody = z.union([z.object({ team_role_id: z.uuid() }), z.object({ permissions: PermissionList })])
const GrantBody = z.intersection(z.object({ email }), AccessBody)

/** What to store for an access choice, checking a custom role belongs to this channel. */
async function resolveAccess(tenantId: string, body: z.infer<typeof AccessBody>) {
  if ('permissions' in body) return { teamRoleId: null, permissions: body.permissions, effective: body.permissions, label: null as string | null }
  const [r] = await db
    .select()
    .from(schema.teamRoles)
    .where(and(eq(schema.teamRoles.id, body.team_role_id), eq(schema.teamRoles.tenantId, tenantId)))
  if (!r) throw new HttpError(404, 'That role no longer exists')
  return { teamRoleId: r.id, permissions: [] as Permission[], effective: r.permissions, label: r.name }
}

const RoleBody = z.object({
  name: z.string().trim().min(1).max(40),
  permissions: PermissionList,
  twitch_logins: z
    .array(z.string().trim().toLowerCase().regex(/^@?[a-z0-9_]{1,25}$/, 'Twitch usernames use letters, numbers, and underscores').transform((v) => v.replace(/^@/, '')))
    .max(500)
    .transform((l) => [...new Set(l)]),
})
const roleOut = (r: typeof schema.teamRoles.$inferSelect, members: number) => ({
  id: r.id,
  name: r.name,
  permissions: r.permissions,
  twitch_logins: r.twitchLogins,
  members,
})
const TransferBody = z.object({ user_id: z.uuid(), password: z.string().max(200) })

async function delegate(tenantId: string, userId: string) {
  const [target] = await db
    .select({ role: m.role, name: schema.user.name, permissions: effectivePermissions, team_role: schema.teamRoles.name })
    .from(m)
    .innerJoin(schema.user, eq(schema.user.id, m.userId))
    .leftJoin(schema.teamRoles, eq(schema.teamRoles.id, m.teamRoleId))
    .where(and(eq(m.tenantId, tenantId), eq(m.userId, userId)))
  if (!target) throw new HttpError(404, 'Not found')
  if (target.role === 'streamer') throw new HttpError(409, 'The channel owner’s access cannot be changed')
  return target
}

/** Routes under /api/tenants/:tenantId. */
export const teamRoutes = new Hono<AppEnv>()
  .get('/members', ownerOnly, async (c) => {
    const { tenantId } = c.get('access')
    const members = await db
      .select({
        user_id: m.userId,
        display_name: schema.user.name,
        email: schema.user.email,
        role: m.role,
        team_role_id: m.teamRoleId,
        permissions: effectivePermissions,
        joined_at: m.createdAt,
      })
      .from(m)
      .innerJoin(schema.user, eq(schema.user.id, m.userId))
      .leftJoin(schema.teamRoles, eq(schema.teamRoles.id, m.teamRoleId))
      .where(eq(m.tenantId, tenantId))
      .orderBy(asc(m.createdAt))
    const pending = await db
      .select({
        id: i.id,
        email: i.email,
        role: i.role,
        team_role_id: i.teamRoleId,
        permissions: sql<Permission[]>`coalesce(${schema.teamRoles.permissions}, ${i.permissions})`,
        created_at: i.createdAt,
        expires_at: i.expiresAt,
        created_by_name: schema.user.name,
      })
      .from(i)
      .leftJoin(schema.user, eq(schema.user.id, i.createdBy))
      .leftJoin(schema.teamRoles, eq(schema.teamRoles.id, i.teamRoleId))
      .where(and(eq(i.tenantId, tenantId), isNull(i.acceptedAt), gt(i.expiresAt, new Date())))
      .orderBy(asc(i.createdAt))
    return c.json({ members, pending })
  })

  .post('/delegates', ownerOnly, async (c) => {
    const body = await parseBody(c, GrantBody)
    const { tenantId } = c.get('access')
    const actor = c.get('auth').user
    // Each grant can send an email, so one account cannot use this to mail many strangers.
    if (!(await loginLimiter.allow(`grant:${actor.id}`))) throw new HttpError(429, 'Too many invites. Try again later.')
    const access = await resolveAccess(tenantId, body)
    const role = roleFor(access.effective)
    const details = { email: body.email, permissions: access.effective, team_role: access.label }
    const [channel] = await db.select({ name: schema.tenants.name }).from(schema.tenants).where(eq(schema.tenants.id, tenantId))
    const intro = `${actor.name} gave you access to ${channel!.name} on Stream Assistant${access.label ? ` as ${access.label}` : ''}. ${canDo(access.effective)}`
    const [existing] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, body.email))
    if (existing) {
      await db.transaction(async (tx) => {
        const [current] = await tx.select({ role: m.role }).from(m).where(and(eq(m.tenantId, tenantId), eq(m.userId, existing.id)))
        if (current) throw new HttpError(409, current.role === 'streamer' ? 'That’s the channel owner' : 'That account already has access. Change what it can do in the list.')
        await tx.insert(m).values({ userId: existing.id, tenantId, role, permissions: access.permissions, teamRoleId: access.teamRoleId })
        await audit(tx, 'member.granted', { actorUserId: actor.id, tenantId, ip: clientIp(c), details })
      })
      const emailed = await sendEmail(
        message(body.email, `You can now help run ${channel!.name}`, [intro, 'Sign in and pick the channel from the channel menu.'], {
          label: 'Open Stream Assistant',
          url: appUrl(),
        }),
      )
      return c.json({ status: 'granted', emailed }, 201)
    }
    const token = newToken()
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS)
    await db.transaction(async (tx) => {
      // A new grant for the same email replaces the old one, and its link.
      await tx.delete(i).where(and(eq(i.tenantId, tenantId), eq(i.email, body.email), isNull(i.acceptedAt)))
      await tx.insert(i).values({ tenantId, email: body.email, tokenHash: hashToken(token), role, permissions: access.permissions, teamRoleId: access.teamRoleId, createdBy: actor.id, expiresAt })
      await audit(tx, 'member.granted', { actorUserId: actor.id, tenantId, ip: clientIp(c), details: { ...details, pending: true } })
    })
    const emailed = await sendEmail(
      message(
        body.email,
        `${actor.name} invited you to help run ${channel!.name}`,
        [intro, 'Create your account with this email to get started. The link expires in 14 days.'],
        { label: 'Create your account', url: inviteUrl(token) },
        'If you were not expecting this, you can ignore it.',
      ),
    )
    // The link is returned either way, so the owner can still copy it if the email bounces.
    return c.json({ status: 'pending', url: inviteUrl(token), expires_at: expiresAt, emailed }, 201)
  })

  .delete('/delegates/pending/:inviteId', ownerOnly, async (c) => {
    const { tenantId } = c.get('access')
    const inviteId = c.req.param('inviteId')
    if (!z.uuid().safeParse(inviteId).success) throw new HttpError(404, 'Not found')
    await db.transaction(async (tx) => {
      const deleted = await tx
        .delete(i)
        .where(and(eq(i.id, inviteId), eq(i.tenantId, tenantId), isNull(i.acceptedAt)))
        .returning({ email: i.email })
      if (deleted.length) {
        await audit(tx, 'member.grant_cancelled', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { email: deleted[0]!.email } })
      }
    })
    return c.body(null, 204)
  })

  .patch('/members/:userId', ownerOnly, async (c) => {
    const body = await parseBody(c, AccessBody)
    const { tenantId } = c.get('access')
    const userId = c.req.param('userId')
    const target = await delegate(tenantId, userId)
    const access = await resolveAccess(tenantId, body)
    await db.transaction(async (tx) => {
      await tx
        .update(m)
        .set({ role: roleFor(access.effective), permissions: access.permissions, teamRoleId: access.teamRoleId })
        .where(and(eq(m.tenantId, tenantId), eq(m.userId, userId)))
      await audit(tx, 'member.role_changed', {
        actorUserId: c.get('auth').user.id,
        tenantId,
        ip: clientIp(c),
        details: { name: target.name, from: target.team_role ?? target.permissions, to: access.label ?? access.effective },
      })
    })
    return c.body(null, 204)
  })

  .delete('/members/:userId', ownerOnly, async (c) => {
    const { tenantId } = c.get('access')
    const userId = c.req.param('userId')
    const target = await delegate(tenantId, userId)
    await db.transaction(async (tx) => {
      await tx.delete(m).where(and(eq(m.tenantId, tenantId), eq(m.userId, userId)))
      await audit(tx, 'member.removed', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { name: target.name } })
    })
    return c.body(null, 204)
  })

  .get('/roles', ownerOnly, async (c) => {
    const { tenantId } = c.get('access')
    const roles = await db.select().from(schema.teamRoles).where(eq(schema.teamRoles.tenantId, tenantId)).orderBy(asc(schema.teamRoles.name))
    const counts = await db
      .select({ id: m.teamRoleId, n: count() })
      .from(m)
      .where(eq(m.tenantId, tenantId))
      .groupBy(m.teamRoleId)
    return c.json(roles.map((r) => roleOut(r, counts.find((x) => x.id === r.id)?.n ?? 0)))
  })

  .post('/roles', ownerOnly, async (c) => {
    const body = await parseBody(c, RoleBody)
    const { tenantId } = c.get('access')
    const [r] = await db.transaction(async (tx) => {
      const rows = await tx
        .insert(schema.teamRoles)
        .values({ tenantId, name: body.name, permissions: body.permissions, twitchLogins: body.twitch_logins })
        .returning()
      await audit(tx, 'role.created', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { name: body.name } })
      return rows
    }).catch((err) => {
      if (isUniqueViolation(err)) throw new HttpError(409, 'A role with that name already exists')
      throw err
    })
    return c.json(roleOut(r!, 0), 201)
  })

  .put('/roles/:roleId', ownerOnly, async (c) => {
    // Members who hold the role get the new permissions on their next request.
    const body = await parseBody(c, RoleBody)
    const { tenantId } = c.get('access')
    const roleId = c.req.param('roleId')
    if (!z.uuid().safeParse(roleId).success) throw new HttpError(404, 'Not found')
    const [r] = await db.transaction(async (tx) => {
      const rows = await tx
        .update(schema.teamRoles)
        .set({ name: body.name, permissions: body.permissions, twitchLogins: body.twitch_logins })
        .where(and(eq(schema.teamRoles.id, roleId), eq(schema.teamRoles.tenantId, tenantId)))
        .returning()
      if (!rows.length) throw new HttpError(404, 'Not found')
      await audit(tx, 'role.updated', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { name: body.name, permissions: body.permissions } })
      return rows
    }).catch((err) => {
      if (isUniqueViolation(err)) throw new HttpError(409, 'A role with that name already exists')
      throw err
    })
    const [{ n }] = (await db.select({ n: count() }).from(m).where(eq(m.teamRoleId, roleId))) as [{ n: number }]
    return c.json(roleOut(r!, n))
  })

  .delete('/roles/:roleId', ownerOnly, async (c) => {
    // People who held it keep access with no permissions (read-only), and chat rules forget it.
    const { tenantId } = c.get('access')
    const roleId = c.req.param('roleId')
    if (!z.uuid().safeParse(roleId).success) throw new HttpError(404, 'Not found')
    await db.transaction(async (tx) => {
      // Their own permission list is empty while a role sets it, so they become read-only.
      await tx.update(m).set({ role: 'moderator' }).where(and(eq(m.tenantId, tenantId), eq(m.teamRoleId, roleId)))
      const deleted = await tx
        .delete(schema.teamRoles)
        .where(and(eq(schema.teamRoles.id, roleId), eq(schema.teamRoles.tenantId, tenantId)))
        .returning({ name: schema.teamRoles.name })
      if (!deleted.length) return
      const [settings] = await tx.select({ access: schema.chatSettings.access }).from(schema.chatSettings).where(eq(schema.chatSettings.tenantId, tenantId)).for('update')
      if (settings) await tx.update(schema.chatSettings).set({ access: withoutRole(settings.access, roleId) }).where(eq(schema.chatSettings.tenantId, tenantId))
      await audit(tx, 'role.deleted', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { name: deleted[0]!.name } })
    })
    return c.body(null, 204)
  })

  .post('/transfer', ownerOnly, async (c) => {
    // Hands the channel, with its keys and Twitch connections, to someone who already has
    // access. The old owner stays on as a manager. Needs the owner's password.
    const body = await parseBody(c, TransferBody)
    const { tenantId } = c.get('access')
    const { user, session } = c.get('auth')
    if (!(await loginLimiter.allow(`password:${user.id}`))) throw new HttpError(429, 'Too many attempts. Try again later.')
    const [credential] = await db
      .select({ hash: schema.account.password })
      .from(schema.account)
      .where(and(eq(schema.account.userId, user.id), eq(schema.account.providerId, 'credential')))
    const ctx = await auth.$context
    if (!credential?.hash || !(await ctx.password.verify({ hash: credential.hash, password: body.password }))) {
      throw new HttpError(400, 'Your password is incorrect')
    }
    // Only the signed-in owner can transfer, even though platform admins pass ownerOnly.
    const target = await db.transaction(async (tx) => {
      const rows = await tx.select({ userId: m.userId, role: m.role }).from(m).where(eq(m.tenantId, tenantId)).for('update')
      if (!rows.some((r) => r.userId === user.id && r.role === 'streamer')) throw new HttpError(403, 'Only the channel owner can transfer it')
      const next = rows.find((r) => r.userId === body.user_id)
      if (!next || next.role === 'streamer') throw new HttpError(404, 'Pick someone who already has access to this channel')
      // The old owner keeps every permission; only team management and ownership move.
      await tx.update(m).set({ role: 'manager', permissions: [...PERMISSIONS], teamRoleId: null }).where(and(eq(m.tenantId, tenantId), eq(m.userId, user.id)))
      await tx.update(m).set({ role: 'streamer', permissions: [], teamRoleId: null }).where(and(eq(m.tenantId, tenantId), eq(m.userId, body.user_id)))
      const [person] = await tx.select({ name: schema.user.name, email: schema.user.email }).from(schema.user).where(eq(schema.user.id, body.user_id))
      await audit(tx, 'channel.transferred', { actorUserId: user.id, tenantId, ip: clientIp(c), details: { to: person!.name, from_role: next.role } })
      return person!
    }).catch((err) => {
      // A unique index keeps each account to one owned channel, even under concurrent requests.
      if (isUniqueViolation(err)) throw new HttpError(409, 'That person already owns a channel. Each account can own one.')
      throw err
    })
    const [channel] = await db.select({ name: schema.tenants.name }).from(schema.tenants).where(eq(schema.tenants.id, tenantId))
    void sendEmail(
      message(
        target.email,
        `You now own ${channel!.name} on Stream Assistant`,
        [
          `${user.name} transferred ${channel!.name} to you. You now control its AI keys, Twitch connections, and who has access.`,
          `${user.name} stays on with full access except managing the team. You can change that on the Team access page.`,
        ],
        { label: 'Open Stream Assistant', url: appUrl() },
      ),
    )
    return c.json(await me(user, session.token))
  })

  .post('/leave', anyMember, async (c) => {
    // A delegate gives up their own access. Owners cannot leave their channel.
    const { tenantId } = c.get('access')
    const { user, session } = c.get('auth')
    await delegate(tenantId, user.id)
    await db.transaction(async (tx) => {
      await tx.delete(m).where(and(eq(m.tenantId, tenantId), eq(m.userId, user.id)))
      await audit(tx, 'member.left', { actorUserId: user.id, tenantId, ip: clientIp(c) })
    })
    return c.json(await me(user, session.token))
  })

const ChannelBody = z.object({ name: z.string().trim().min(1).max(100) })

/** POST /api/channels: any account can create the one channel it owns. */
export const channelRoutes = new Hono<AppEnv>().post('/', requireAuth, async (c) => {
  const body = await parseBody(c, ChannelBody)
  const { user, session } = c.get('auth')
  await db
    .transaction(async (tx) => {
      const tenantId = await createChannel(tx, user.id, body.name)
      await audit(tx, 'channel.created', { actorUserId: user.id, tenantId, ip: clientIp(c) })
    })
    .catch((err) => {
      // The one-owned-channel index also stops two quick clicks from making two channels.
      if (isUniqueViolation(err)) throw new HttpError(409, 'You already have your own channel')
      throw err
    })
  return c.json(await me(user, session.token), 201)
})

const INVALID = 'This invite link is invalid, was already used, or has expired. Ask the streamer for a new one.'

async function findInvite(token: string) {
  const [invite] = await db
    .select({ invite: i, tenant_name: schema.tenants.name, invited_by: schema.user.name })
    .from(i)
    .innerJoin(schema.tenants, eq(schema.tenants.id, i.tenantId))
    .leftJoin(schema.user, eq(schema.user.id, i.createdBy))
    .where(and(eq(i.tokenHash, hashToken(token)), isNull(i.acceptedAt), gt(i.expiresAt, new Date())))
  if (!invite) throw new HttpError(404, INVALID)
  return invite
}

const NewAccountBody = z.object({ display_name: z.string().trim().min(1).max(100), password: newPassword })

/** Public routes under /api/invites, opened from a sign-up link. */
export const inviteRoutes = new Hono<AppEnv>()
  .get('/:token', async (c) => {
    const { invite, tenant_name, invited_by } = await findInvite(c.req.param('token'))
    const [team_role] = invite.teamRoleId ? await db.select().from(schema.teamRoles).where(eq(schema.teamRoles.id, invite.teamRoleId)) : []
    return c.json({ tenant_id: invite.tenantId, tenant_name, invited_by, role: invite.role, permissions: team_role?.permissions ?? invite.permissions, team_role: team_role?.name ?? null, email: invite.email, expires_at: invite.expiresAt })
  })

  .post('/:token/accept', requireAuth, async (c) => {
    // For someone who made an account with this email some other way and is signed in.
    const { user, session } = c.get('auth')
    const { invite } = await findInvite(c.req.param('token'))
    if (invite.email !== user.email.toLowerCase()) throw new HttpError(403, `This invite is for ${invite.email}. Sign in with that account.`)
    await db.transaction((tx) => claimGrants(tx, user.id, user.email.toLowerCase(), clientIp(c)))
    return c.json(await me(user, session.token))
  })

  .post('/:token/accept-new', async (c) => {
    // Creates the account for the invited email, claims every grant for it, and signs in.
    const body = await parseBody(c, NewAccountBody)
    const ip = clientIp(c)
    if (!(await loginLimiter.allow(`invite:${ip ?? 'unknown'}`))) throw new HttpError(429, 'Too many attempts. Try again later.')
    const { invite } = await findInvite(c.req.param('token'))
    await db.transaction(async (tx) => {
      const [existing] = await tx.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, invite.email))
      if (existing) throw new HttpError(409, 'An account with this email already exists. Sign in instead.')
      const userId = await createCredentialUser(tx, { email: invite.email, name: body.display_name, password: body.password })
      await claimGrants(tx, userId, invite.email, ip)
    })
    const session = await signIn(c, invite.email, body.password)
    return c.json(await me(session.user, session.token))
  })
