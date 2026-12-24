// First-run setup, sign-in, sign-out, and the current user. Better Auth stores users,
// password hashes (scrypt), and sessions; these routes add rate limits, audit entries,
// a CSRF token, and the response shape the dashboard uses.

import { APIError } from 'better-auth'
import { and, asc, count, eq, gt, isNull, sql } from 'drizzle-orm'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import { ACCOUNT_DISABLED, auth, passwordChangedEmail, twitchLoginEnabled } from '../auth'
import { config } from '../config'
import { db, schema } from '../db'
import { emailEnabled, sendEmail } from '../email'
import { PERMISSIONS } from '../permissions'
import { type AppEnv, HttpError, audit, clientIp, effectivePermissions, parseBody, requireAuth } from '../http'
import { csrfFor, loginLimiter, resetEmailLimiter, safeEqual } from '../security'

export const email = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email({ message: 'Enter a valid email address' }))
  .refine((v) => v.length <= 254)

export const newPassword = z.string().min(12, 'Use at least 12 characters').max(200)

const SetupBody = z.object({
  setup_token: z.string(),
  email,
  password: newPassword,
  display_name: z.string().min(1).max(100),
  channel_name: z.string().min(1).max(100),
})

// `login` is an email, or the name of the channel the account owns. `email` is the older field name.
const LoginBody = z
  .object({ login: z.string().trim().min(1).max(254).optional(), email: z.string().trim().min(1).max(254).optional(), password: z.string().max(200) })
  .refine((b) => b.login ?? b.email, 'Enter your email or channel name')
  .transform((b) => ({ login: (b.login ?? b.email)!.toLowerCase(), password: b.password }))

/**
 * The email to sign in with. A channel name only counts when exactly one owner's channel has it;
 * otherwise it matches nothing and the sign-in fails like a wrong password.
 */
async function loginEmail(login: string): Promise<string> {
  if (login.includes('@')) return login
  const owners = await db
    .select({ email: schema.user.email })
    .from(schema.tenants)
    .innerJoin(schema.memberships, and(eq(schema.memberships.tenantId, schema.tenants.id), eq(schema.memberships.role, 'streamer')))
    .innerJoin(schema.user, eq(schema.user.id, schema.memberships.userId))
    .where(sql`lower(${schema.tenants.name}) = ${login}`)
    .limit(2)
  return owners.length === 1 ? owners[0]!.email : `${login}@unknown.invalid`
}

const PasswordBody = z.object({ current_password: z.string().max(200), new_password: newPassword })

const ForgotBody = z.object({ email })
const ResetBody = z.object({ token: z.string().min(1).max(200), new_password: newPassword })

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Inserts a Better Auth user with an email-and-password account. */
export async function createCredentialUser(
  tx: Tx,
  input: { email: string; name: string; password: string; isPlatformAdmin?: boolean },
): Promise<string> {
  const passwordHash = await (await auth.$context).password.hash(input.password)
  const userId = crypto.randomUUID()
  await tx.insert(schema.user).values({ id: userId, email: input.email, name: input.name, isPlatformAdmin: !!input.isPlatformAdmin })
  await tx
    .insert(schema.account)
    .values({ id: crypto.randomUUID(), userId, accountId: userId, providerId: 'credential', password: passwordHash })
  return userId
}

/** Creates a channel with default settings, owned by `userId`. */
export async function createChannel(tx: Tx, userId: string, name: string): Promise<string> {
  const [tenant] = await tx.insert(schema.tenants).values({ name }).returning()
  await tx.insert(schema.memberships).values({ userId, tenantId: tenant!.id, role: 'streamer' })
  await tx.insert(schema.personalities).values({ tenantId: tenant!.id })
  await tx.insert(schema.aiSettings).values({ tenantId: tenant!.id })
  await tx.insert(schema.budgetSettings).values({ tenantId: tenant!.id })
  await tx.insert(schema.chatSettings).values({ tenantId: tenant!.id })
  return tenant!.id
}

/**
 * Turns pending access granted to this email into memberships. Runs when the account is
 * created and at each sign-in, so a grant made before the account existed is never lost.
 */
export async function claimGrants(tx: Tx | typeof db, userId: string, emailAddress: string, ip: string | null): Promise<void> {
  const i = schema.invites
  const pending = await tx
    .select()
    .from(i)
    .where(and(eq(i.email, emailAddress), isNull(i.acceptedAt), gt(i.expiresAt, new Date())))
  for (const grant of pending) {
    // An account invite only creates the account; it is used up once that happens.
    if (!grant.tenantId || !grant.role) {
      await tx.update(i).set({ acceptedBy: userId, acceptedAt: new Date() }).where(eq(i.id, grant.id))
      continue
    }
    const joined = await tx
      .insert(schema.memberships)
      .values({ userId, tenantId: grant.tenantId, role: grant.role, permissions: grant.permissions, teamRoleId: grant.teamRoleId })
      .onConflictDoNothing()
      .returning({ tenantId: schema.memberships.tenantId })
    await tx.update(i).set({ acceptedBy: userId, acceptedAt: new Date() }).where(eq(i.id, grant.id))
    if (joined.length) await audit(tx, 'member.joined', { actorUserId: userId, tenantId: grant.tenantId, ip, details: { permissions: grant.permissions } })
  }
}

/** Copies Better Auth's Set-Cookie headers onto this response. */
const forwardCookies = (c: Context<AppEnv>, headers: Headers) => {
  for (const cookie of headers.getSetCookie()) c.header('Set-Cookie', cookie, { append: true })
}

export async function me(user: { id: string; email: string; name: string; isPlatformAdmin?: boolean | null }, sessionToken: string) {
  const rows = await db
    .select({
      tenant_id: schema.memberships.tenantId,
      tenant_name: schema.tenants.name,
      role: schema.memberships.role,
      team_role: schema.teamRoles.name,
      permissions: effectivePermissions,
    })
    .from(schema.memberships)
    .innerJoin(schema.tenants, eq(schema.tenants.id, schema.memberships.tenantId))
    .leftJoin(schema.teamRoles, eq(schema.teamRoles.id, schema.memberships.teamRoleId))
    .where(eq(schema.memberships.userId, user.id))
    .orderBy(asc(schema.memberships.createdAt))
  // Platform admins manage every channel, so they also get the ones they are not a member of.
  const others = user.isPlatformAdmin
    ? (await db.select({ tenant_id: schema.tenants.id, tenant_name: schema.tenants.name }).from(schema.tenants).orderBy(asc(schema.tenants.name))).filter(
        (t) => !rows.some((r) => r.tenant_id === t.tenant_id),
      )
    : []
  const [twitch] = await db
    .select({ linked_at: schema.account.createdAt })
    .from(schema.account)
    .where(and(eq(schema.account.userId, user.id), eq(schema.account.providerId, 'twitch')))
  return {
    id: user.id,
    email: user.email,
    display_name: user.name,
    is_platform_admin: !!user.isPlatformAdmin,
    csrf_token: csrfFor(sessionToken),
    twitch_linked_at: twitch?.linked_at ?? null,
    // Owners hold every permission; the dashboard shows and hides controls from this list.
    memberships: rows.map((r) => ({ ...r, permissions: r.role === 'streamer' ? [...PERMISSIONS] : r.permissions })),
    admin_channels: others,
  }
}

/** Signs in through Better Auth and copies its session cookie onto this response. */
export async function signIn(c: Context<AppEnv>, emailAddress: string, password: string) {
  const { headers, response } = await auth.api.signInEmail({
    body: { email: emailAddress, password, rememberMe: true },
    headers: c.req.raw.headers,
    returnHeaders: true,
  })
  forwardCookies(c, headers)
  return response
}

export const authRoutes = new Hono<AppEnv>()
  .get('/setup-status', async (c) => {
    const [row] = await db.select({ n: count() }).from(schema.user)
    return c.json({ needs_setup: row!.n === 0, setup_enabled: !!config.SETUP_TOKEN, email_enabled: emailEnabled(), twitch_login_enabled: twitchLoginEnabled })
  })

  .post('/setup', async (c) => {
    const body = await parseBody(c, SetupBody)
    const ip = clientIp(c)
    if (!(await loginLimiter.allow(`setup:${ip ?? 'unknown'}`))) throw new HttpError(429, 'Too many attempts. Try again later.')
    if (!config.SETUP_TOKEN || !safeEqual(body.setup_token, config.SETUP_TOKEN)) throw new HttpError(403, 'Invalid setup token')

    await db.transaction(async (tx) => {
      // Serialize concurrent setup attempts so only one can create the first account.
      await tx.execute(sql`select pg_advisory_xact_lock(4242001)`)
      const [existing] = await tx.select({ n: count() }).from(schema.user)
      if (existing!.n > 0) throw new HttpError(409, 'Setup has already been completed')
      const userId = await createCredentialUser(tx, { email: body.email, name: body.display_name, password: body.password, isPlatformAdmin: true })
      const tenantId = await createChannel(tx, userId, body.channel_name)
      await audit(tx, 'auth.setup_completed', { actorUserId: userId, tenantId, ip })
    })
    const session = await signIn(c, body.email, body.password)
    return c.json(await me(session.user, session.token))
  })

  .post('/login', async (c) => {
    const body = await parseBody(c, LoginBody)
    const ip = clientIp(c) ?? 'unknown'
    const address = await loginEmail(body.login)
    if (!((await loginLimiter.allow(`ip:${ip}`)) && (await loginLimiter.allow(`email:${address}`)))) {
      throw new HttpError(429, 'Too many sign-in attempts. Try again later.')
    }
    try {
      const session = await signIn(c, address, body.password)
      await audit(db, 'auth.login', { actorUserId: session.user.id, ip })
      await claimGrants(db, session.user.id, session.user.email, ip)
      return c.json(await me(session.user, session.token))
    } catch (err) {
      if (!(err instanceof APIError)) throw err
      // Raised by the session hook in auth.ts, only after the password matched.
      if (err.body?.code === ACCOUNT_DISABLED) throw new HttpError(403, 'This account is disabled. Contact the administrator.')
      const [known] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, address))
      await audit(db, 'auth.login_failed', { actorUserId: known?.id ?? null, ip, details: { login: body.login } })
      throw new HttpError(401, 'Incorrect email, channel name, or password')
    }
  })

  .post('/logout', requireAuth, async (c) => {
    // Deletes the session row, so a copied cookie stops working too.
    const { headers } = await auth.api.signOut({ headers: c.req.raw.headers, returnHeaders: true })
    forwardCookies(c, headers)
    return c.body(null, 204)
  })

  .post('/password', requireAuth, async (c) => {
    const body = await parseBody(c, PasswordBody)
    const { user, session } = c.get('auth')
    if (!(await loginLimiter.allow(`password:${user.id}`))) throw new HttpError(429, 'Too many attempts. Try again later.')
    let result: { headers: Headers; response: { token: string | null } }
    try {
      // Signs out every other device; this one gets a fresh session.
      result = await auth.api.changePassword({
        body: { currentPassword: body.current_password, newPassword: body.new_password, revokeOtherSessions: true },
        headers: c.req.raw.headers,
        returnHeaders: true,
      })
    } catch (err) {
      if (err instanceof APIError) throw new HttpError(400, 'Your current password is incorrect')
      throw err
    }
    forwardCookies(c, result.headers)
    await audit(db, 'auth.password_changed', { actorUserId: user.id, tenantId: null, ip: clientIp(c) })
    void sendEmail(passwordChangedEmail(user))
    return c.json(await me(user, result.response.token ?? session.token))
  })

  .post('/forgot-password', async (c) => {
    // Same answer whether or not the email has an account, so addresses cannot be probed.
    const body = await parseBody(c, ForgotBody)
    if (!emailEnabled()) throw new HttpError(503, 'Password reset by email is not set up on this server. Ask its administrator for a reset link.')
    const ip = clientIp(c) ?? 'unknown'
    if (!((await loginLimiter.allow(`reset:ip:${ip}`)) && (await resetEmailLimiter.allow(`reset:email:${body.email}`)))) {
      throw new HttpError(429, 'Too many reset requests. Try again later.')
    }
    await auth.api.requestPasswordReset({ body: { email: body.email }, headers: c.req.raw.headers })
    return c.json({ status: 'sent' })
  })

  .post('/reset-password', async (c) => {
    const body = await parseBody(c, ResetBody)
    if (!(await loginLimiter.allow(`reset:ip:${clientIp(c) ?? 'unknown'}`))) throw new HttpError(429, 'Too many attempts. Try again later.')
    try {
      // Signs out every device and emails a notice (see auth.ts).
      await auth.api.resetPassword({ body: { token: body.token, newPassword: body.new_password }, headers: c.req.raw.headers })
    } catch (err) {
      if (err instanceof APIError) throw new HttpError(400, 'This reset link is invalid, was already used, or has expired. Request a new one.')
      throw err
    }
    return c.json({ status: 'reset' })
  })

  // Better Auth's link-redirect endpoint; this dashboard links straight to its own page.
  .get('/reset-password/:token', (c) => c.json({ detail: 'Not found' }, 404))

  .post('/twitch/sign-in', async (c) => {
    // Returns Twitch's authorization URL. Better Auth sets the state cookie and finishes the
    // sign-in at /api/auth/callback/twitch, then sends the browser to / (or /?error=...).
    if (!twitchLoginEnabled) throw new HttpError(503, 'Sign in with Twitch is not set up on this server')
    if (!(await loginLimiter.allow(`twitch:${clientIp(c) ?? 'unknown'}`))) throw new HttpError(429, 'Too many sign-in attempts. Try again later.')
    const { headers, response } = await auth.api.signInSocial({
      body: { provider: 'twitch', callbackURL: '/', errorCallbackURL: '/', disableRedirect: true },
      headers: c.req.raw.headers,
      returnHeaders: true,
    })
    forwardCookies(c, headers)
    return c.json({ url: response.url })
  })

  .post('/twitch/link', requireAuth, async (c) => {
    if (!twitchLoginEnabled) throw new HttpError(503, 'Sign in with Twitch is not set up on this server')
    const { headers, response } = await auth.api.linkSocialAccount({
      body: { provider: 'twitch', callbackURL: '/account?twitch=linked', errorCallbackURL: '/account', disableRedirect: true },
      headers: c.req.raw.headers,
      returnHeaders: true,
    })
    forwardCookies(c, headers)
    return c.json({ url: response.url })
  })

  .delete('/twitch', requireAuth, async (c) => {
    // The email-and-password login always remains, so unlinking never locks anyone out.
    const { user, session } = c.get('auth')
    const removed = await db
      .delete(schema.account)
      .where(and(eq(schema.account.userId, user.id), eq(schema.account.providerId, 'twitch')))
      .returning({ id: schema.account.id })
    if (removed.length) await audit(db, 'auth.twitch_unlinked', { actorUserId: user.id, ip: clientIp(c) })
    return c.json(await me(user, session.token))
  })

  .get('/me', requireAuth, async (c) => {
    const { user, session } = c.get('auth')
    return c.json(await me(user, session.token))
  })
