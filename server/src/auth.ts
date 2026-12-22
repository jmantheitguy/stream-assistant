// Better Auth (https://www.better-auth.com) owns users, passwords, and sessions.
// Sign-up is closed: the first administrator comes from /api/auth/setup.

import { drizzleAdapter } from '@better-auth/drizzle-adapter'
import { betterAuth } from 'better-auth'
import { config } from './config'
import { db, schema } from './db'

export const auth = betterAuth({
  appName: 'Stream Assistant',
  baseURL: config.PUBLIC_BASE_URL,
  basePath: '/api/auth',
  secret: config.BETTER_AUTH_SECRET,
  trustedOrigins: [new URL(config.PUBLIC_BASE_URL).origin],
  database: drizzleAdapter(db, {
    provider: 'pg',
    schema: { user: schema.user, session: schema.session, account: schema.account, verification: schema.verification },
  }),
  emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 12, maxPasswordLength: 200 },
  user: { additionalFields: { isPlatformAdmin: { type: 'boolean', defaultValue: false, input: false } } },
  session: { expiresIn: config.SESSION_TTL_HOURS * 3600 },
  // Sign-in, sign-out, and password changes go through /api/auth/login, /logout, and
  // /password, which add rate limits, audit entries, and the dashboard's response shape.
  disabledPaths: ['/sign-in/email', '/sign-up/email', '/sign-out', '/change-password'],
  advanced: {
    useSecureCookies: config.COOKIE_SECURE,
    cookiePrefix: 'sa',
    ipAddress: { ipAddressHeaders: ['x-forwarded-for'] },
    database: { generateId: () => crypto.randomUUID() },
  },
  telemetry: { enabled: false },
  logger: { disabled: config.ENVIRONMENT === 'test' },
})

export type AuthSession = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>
