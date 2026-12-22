// Request helpers shared by routes: errors, body validation, sessions, CSRF, and tenant roles.

import { and, eq, sql } from 'drizzle-orm'
import type { Context, MiddlewareHandler } from 'hono'
import { createMiddleware } from 'hono/factory'
import type { z } from 'zod'
import { auth, type AuthSession } from './auth'
import { db, schema } from './db'
import { PERMISSIONS, type Permission } from './permissions'
import { csrfFor, safeEqual } from './security'

export type Role = 'streamer' | 'manager' | 'moderator'

export interface TenantAccess {
  tenantId: string
  role: Role | null // null when a platform admin acts on a tenant they are not a member of
  permissions: Permission[] // everything for the owner and platform admins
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
  // Disabling deletes sessions; this also covers one created in the same instant.
  if (session.user.disabledAt) throw new HttpError(401, 'Not signed in')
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

/** A delegate's permissions: their custom role's when they have one. Needs a left join on team_roles. */
export const effectivePermissions = sql<Permission[]>`coalesce(${schema.teamRoles.permissions}, ${schema.memberships.permissions})`

type Rule = { owner: true } | { anyOf: Permission[] } | { member: true }

/**
 * Grants access by the user's membership in the path's tenant: the owner can do everything,
 * delegates what their permissions allow, and platform admins everything everywhere.
 */
function requireTenant(rule: Rule): MiddlewareHandler<AppEnv> {
  return createMiddleware<AppEnv>(async (c, next) => {
    const tenantId = c.req.param('tenantId') ?? ''
    const { user } = c.get('auth')
    if (UUID.test(tenantId)) {
      const [row] = await db
        .select({ role: schema.memberships.role, permissions: effectivePermissions })
        .from(schema.memberships)
        .leftJoin(schema.teamRoles, eq(schema.teamRoles.id, schema.memberships.teamRoleId))
        .where(and(eq(schema.memberships.userId, user.id), eq(schema.memberships.tenantId, tenantId)))
      const role = row?.role ?? null
      const permissions: Permission[] = role === 'streamer' || user.isPlatformAdmin ? [...PERMISSIONS] : (row?.permissions ?? [])
      const allowed =
        user.isPlatformAdmin ||
        (!!role && ('member' in rule || ('owner' in rule ? role === 'streamer' : rule.anyOf.some((p) => permissions.includes(p)))))
      if (allowed) {
        c.set('access', { tenantId, role, permissions })
        return next()
      }
    }
    // Same response whether the tenant exists or not, so IDs cannot be probed.
    throw new HttpError(404, 'Not found')
  })
}

/** Platform administrators only: managing every account on this server. */
export const platformAdmin: MiddlewareHandler<AppEnv> = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.get('auth').user.isPlatformAdmin) throw new HttpError(404, 'Not found')
  await next()
})

/** The channel owner: who has access, and transferring the channel. */
export const ownerOnly = requireTenant({ owner: true })
/** Owner, and delegates given this permission. */
export const allowedTo = (permission: Permission) => requireTenant({ anyOf: [permission] })
/** Owner, and delegates given any of these permissions. */
export const anyAllowed = (...permissions: Permission[]) => requireTenant({ anyOf: permissions })
/** Everyone with access, including delegates with no permissions (read-only). */
export const anyMember = requireTenant({ member: true })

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
