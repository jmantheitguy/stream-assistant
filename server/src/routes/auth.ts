// First-run setup, sign-in, sign-out, and the current user. Better Auth stores users,
// password hashes (scrypt), and sessions; these routes add rate limits, audit entries,
// a CSRF token, and the response shape the dashboard uses.

import { APIError } from 'better-auth'
import { asc, count, eq, sql } from 'drizzle-orm'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import { auth } from '../auth'
import { config } from '../config'
import { db, schema } from '../db'
import { type AppEnv, HttpError, audit, clientIp, parseBody, requireAuth } from '../http'
import { csrfFor, loginLimiter, safeEqual } from '../security'

const email = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email({ message: 'Enter a valid email address' }))
  .refine((v) => v.length <= 254)

const SetupBody = z.object({
  setup_token: z.string(),
  email,
  password: z.string().min(12).max(200),
  display_name: z.string().min(1).max(100),
  channel_name: z.string().min(1).max(100),
})

const LoginBody = z.object({ email, password: z.string().max(200) })

async function me(user: { id: string; email: string; name: string; isPlatformAdmin?: boolean | null }, sessionToken: string) {
  const rows = await db
    .select({ tenant_id: schema.memberships.tenantId, tenant_name: schema.tenants.name, role: schema.memberships.role })
    .from(schema.memberships)
    .innerJoin(schema.tenants, eq(schema.tenants.id, schema.memberships.tenantId))
    .where(eq(schema.memberships.userId, user.id))
    .orderBy(asc(schema.tenants.createdAt))
  return {
    id: user.id,
    email: user.email,
    display_name: user.name,
    is_platform_admin: !!user.isPlatformAdmin,
    csrf_token: csrfFor(sessionToken),
    memberships: rows,
  }
}

/** Signs in through Better Auth and copies its session cookie onto this response. */
async function signIn(c: Context<AppEnv>, emailAddress: string, password: string) {
  const { headers, response } = await auth.api.signInEmail({
    body: { email: emailAddress, password, rememberMe: true },
    headers: c.req.raw.headers,
    returnHeaders: true,
  })
  for (const cookie of headers.getSetCookie()) c.header('Set-Cookie', cookie, { append: true })
  return response
}

export const authRoutes = new Hono<AppEnv>()
  .get('/setup-status', async (c) => {
    const [row] = await db.select({ n: count() }).from(schema.user)
    return c.json({ needs_setup: row!.n === 0, setup_enabled: !!config.SETUP_TOKEN })
  })

  .post('/setup', async (c) => {
    const body = await parseBody(c, SetupBody)
    const ip = clientIp(c)
    if (!loginLimiter.allow(`setup:${ip ?? 'unknown'}`)) throw new HttpError(429, 'Too many attempts. Try again later.')
    if (!config.SETUP_TOKEN || !safeEqual(body.setup_token, config.SETUP_TOKEN)) throw new HttpError(403, 'Invalid setup token')

    const passwordHash = await (await auth.$context).password.hash(body.password)
    await db.transaction(async (tx) => {
      // Serialize concurrent setup attempts so only one can create the first account.
      await tx.execute(sql`select pg_advisory_xact_lock(4242001)`)
      const [existing] = await tx.select({ n: count() }).from(schema.user)
      if (existing!.n > 0) throw new HttpError(409, 'Setup has already been completed')
      const userId = crypto.randomUUID()
      await tx.insert(schema.user).values({ id: userId, email: body.email, name: body.display_name, isPlatformAdmin: true })
      await tx
        .insert(schema.account)
        .values({ id: crypto.randomUUID(), userId, accountId: userId, providerId: 'credential', password: passwordHash })
      const [tenant] = await tx.insert(schema.tenants).values({ name: body.channel_name }).returning()
      await tx.insert(schema.memberships).values({ userId, tenantId: tenant!.id, role: 'streamer' })
      await tx.insert(schema.personalities).values({ tenantId: tenant!.id })
      await tx.insert(schema.aiSettings).values({ tenantId: tenant!.id })
      await tx.insert(schema.budgetSettings).values({ tenantId: tenant!.id })
      await audit(tx, 'auth.setup_completed', { actorUserId: userId, tenantId: tenant!.id, ip })
    })
    const session = await signIn(c, body.email, body.password)
    return c.json(await me(session.user, session.token))
  })

  .post('/login', async (c) => {
    const body = await parseBody(c, LoginBody)
    const ip = clientIp(c) ?? 'unknown'
    if (!(loginLimiter.allow(`ip:${ip}`) && loginLimiter.allow(`email:${body.email}`))) {
      throw new HttpError(429, 'Too many sign-in attempts. Try again later.')
    }
    try {
      const session = await signIn(c, body.email, body.password)
      await audit(db, 'auth.login', { actorUserId: session.user.id, ip })
      return c.json(await me(session.user, session.token))
    } catch (err) {
      if (!(err instanceof APIError)) throw err
      const [known] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, body.email))
      await audit(db, 'auth.login_failed', { actorUserId: known?.id ?? null, ip, details: { email: body.email } })
      throw new HttpError(401, 'Incorrect email or password')
    }
  })

  .post('/logout', requireAuth, async (c) => {
    // Deletes the session row, so a copied cookie stops working too.
    const { headers } = await auth.api.signOut({ headers: c.req.raw.headers, returnHeaders: true })
    for (const cookie of headers.getSetCookie()) c.header('Set-Cookie', cookie, { append: true })
    return c.body(null, 204)
  })

  .get('/me', requireAuth, async (c) => {
    const { user, session } = c.get('auth')
    return c.json(await me(user, session.token))
  })
