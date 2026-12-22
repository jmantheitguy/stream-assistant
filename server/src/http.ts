// Request helpers shared by routes: errors, body validation, sessions, CSRF, and tenant roles.

import { and, eq } from 'drizzle-orm'
import type { Context, MiddlewareHandler } from 'hono'
import { createMiddleware } from 'hono/factory'
import type { z } from 'zod'
import { auth, type AuthSession } from './auth'
import { db, schema } from './db'
import { csrfFor, safeEqual } from './security'

export type Role = 'streamer' | 'manager' | 'moderator'

export interface TenantAccess {
  tenantId: string
  role: Role | null // null when a platform admin acts on a tenant they are not a member of
}

export type AppEnv = {
  Bindings: { requestIP?: (req: Request) => { address: string } | null }
  Variables: { auth: AuthSession; access: TenantAccess }
}

/** Becomes a `{detail}` JSON response, the shape the dashboard expects. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: unknown,
  ) {
    super(typeof detail === 'string' ? detail : 'Request failed')
  }
}

export async function parseBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  const raw = await c.req.json().catch(() => {
    throw new HttpError(422, 'Request body must be JSON')
  })
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new HttpError(
      422,
      parsed.error.issues.map((i) => ({ loc: ['body', ...i.path], msg: i.message })),
    )
  }
  return parsed.data
}

export function clientIp(c: Context<AppEnv>): string | null {
  // Railway's edge proxy appends the client address, so the last entry is the trustworthy one.
  const forwarded = c.req.header('x-forwarded-for')
  if (forwarded) return forwarded.split(',').at(-1)!.trim() || null
  return c.env?.requestIP?.(c.req.raw)?.address ?? null
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Requires a signed-in user. Mutating requests must also carry the session's CSRF token. */
export const requireAuth: MiddlewareHandler<AppEnv> = createMiddleware<AppEnv>(async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) throw new HttpError(401, 'Not signed in')
  // Cookies are SameSite=Lax; the header additionally blocks cross-site form posts.
  if (!SAFE_METHODS.has(c.req.method)) {
    if (!safeEqual(c.req.header('x-csrf-token') ?? '', csrfFor(session.session.token))) {
      throw new HttpError(403, 'Missing or invalid CSRF token')
    }
  }
  c.set('auth', session)
  await next()
})

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Grants access when the user holds one of `allowed` in the path's tenant, or is a platform admin. */
export function requireTenantRole(...allowed: Role[]): MiddlewareHandler<AppEnv> {
  return createMiddleware<AppEnv>(async (c, next) => {
    const tenantId = c.req.param('tenantId') ?? ''
    const { user } = c.get('auth')
    let role: Role | null = null
    if (UUID.test(tenantId)) {
      const [row] = await db
        .select({ role: schema.memberships.role })
        .from(schema.memberships)
        .where(and(eq(schema.memberships.userId, user.id), eq(schema.memberships.tenantId, tenantId)))
      role = row?.role ?? null
      if ((role && allowed.includes(role)) || user.isPlatformAdmin) {
        c.set('access', { tenantId, role })
        return next()
      }
    }
    // Same response whether the tenant exists or not, so IDs cannot be probed.
    throw new HttpError(404, 'Not found')
  })
}

/** The channel owner: API keys, Twitch connections, and who has access. */
export const ownerOnly = requireTenantRole('streamer')
/** Owner and managers: personality, AI and budget settings, playground, activity log. */
export const editors = requireTenantRole('streamer', 'manager')
/** Everyone with access, including read-only moderators. */
export const anyMember = requireTenantRole('streamer', 'manager', 'moderator')

export async function audit(
  tx: Pick<typeof db, 'insert'>,
  action: string,
  entry: { actorUserId: string | null; tenantId?: string | null; ip?: string | null; details?: Record<string, unknown> },
) {
  await tx.insert(schema.auditLogs).values({
    action,
    actorUserId: entry.actorUserId,
    tenantId: entry.tenantId ?? null,
    ip: entry.ip ?? null,
    details: entry.details ?? {},
  })
}

/** True when a query failed on a unique index, such as the one-owner rules on memberships. */
export function isUniqueViolation(err: unknown): boolean {
  for (let e = err; e instanceof Error; e = e.cause) if ((e as { code?: string }).code === '23505') return true
  return false
}
