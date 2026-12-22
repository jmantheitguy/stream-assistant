// Better Auth (https://www.better-auth.com) owns users, passwords, and sessions.
// Sign-up is closed: the first administrator comes from /api/auth/setup.

import { drizzleAdapter } from '@better-auth/drizzle-adapter'
import { betterAuth } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { eq } from 'drizzle-orm'
import { config } from './config'
import { db, schema } from './db'
import { appUrl, message, sendEmail } from './email'

const RESET_TTL_SECONDS = 3600

/** Sign in with Twitch uses the same Twitch application as the channel connections. */
/** Error code when a disabled account tries to sign in (email or Twitch). */
export const ACCOUNT_DISABLED = 'ACCOUNT_DISABLED'

export const twitchLoginEnabled = !!(config.TWITCH_CLIENT_ID && config.TWITCH_CLIENT_SECRET)

/** Twitch only proves who someone is, so its tokens are dropped instead of stored. */
const withoutTokens = <T extends { providerId?: string }>(data: T): T =>
  data.providerId === 'twitch' ? { ...data, accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null } : data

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
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    minPasswordLength: 12,
    maxPasswordLength: 200,
    resetPasswordTokenExpiresIn: RESET_TTL_SECONDS,
    revokeSessionsOnPasswordReset: true,
    // Not awaited, so the response takes the same time whether or not the email has an account.
    sendResetPassword: async ({ user, token }) => {
      void sendEmail(
        message(
          user.email,
          'Reset your Stream Assistant password',
          [`Hi ${user.name},`, 'Someone asked to reset the password for your Stream Assistant account. The link works once, for one hour.'],
          { label: 'Choose a new password', url: appUrl(`/reset-password?token=${encodeURIComponent(token)}`) },
          'If you did not ask for this, ignore this email. Your password stays the same.',
        ),
      )
    },
    onPasswordReset: async ({ user }) => {
      await db.insert(schema.auditLogs).values({ action: 'auth.password_reset', actorUserId: user.id, details: {} })
      void sendEmail(passwordChangedEmail(user))
    },
  },
  // Sign in with Twitch works only for an account that linked Twitch from its Account page:
  // it never creates accounts, and never links one just because the emails match.
  socialProviders: twitchLoginEnabled
    ? { twitch: { clientId: config.TWITCH_CLIENT_ID!, clientSecret: config.TWITCH_CLIENT_SECRET!, disableSignUp: true } }
    : {},
  account: {
    accountLinking: { enabled: true, disableImplicitLinking: true, trustedProviders: ['twitch'], allowDifferentEmails: true },
  },
  databaseHooks: {
    // No new session for a disabled account, whichever way it signs in.
    session: {
      create: {
        before: async (data) => {
          const [u] = await db.select({ disabledAt: schema.user.disabledAt }).from(schema.user).where(eq(schema.user.id, data.userId))
          if (u?.disabledAt) throw new APIError('FORBIDDEN', { message: 'This account is disabled', code: ACCOUNT_DISABLED })
          return { data }
        },
      },
    },
    account: {
      create: {
        before: async (data) => ({ data: withoutTokens(data) }),
        after: async (account) => {
          if (account.providerId !== 'twitch') return
          await db.insert(schema.auditLogs).values({ action: 'auth.twitch_linked', actorUserId: account.userId, details: {} })
        },
      },
      // Twitch is the only social provider, so any update carrying tokens is a Twitch re-link.
      update: {
        before: async (data) => ({
          data: 'accessToken' in data || 'idToken' in data ? { ...data, accessToken: null, refreshToken: null, idToken: null } : data,
        }),
      },
    },
  },
  hooks: {
    // After a Twitch sign-in: the same audit entry and access claiming as /api/auth/login.
    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== '/callback/:id' || !ctx.context.newSession) return
      const { user } = ctx.context.newSession
      await db.insert(schema.auditLogs).values({ action: 'auth.login', actorUserId: user.id, details: { via: 'twitch' } })
      const { claimGrants } = await import('./routes/auth')
      await claimGrants(db, user.id, user.email.toLowerCase(), null)
    }),
  },
  user: {
    additionalFields: {
      isPlatformAdmin: { type: 'boolean', defaultValue: false, input: false },
      disabledAt: { type: 'date', required: false, input: false },
    },
  },
  session: { expiresIn: config.SESSION_TTL_HOURS * 3600 },
  // Sign-in, sign-out, and password changes go through /api/auth/login, /logout, and
  // /password, which add rate limits, audit entries, and the dashboard's response shape.
  // Password resets go through /api/auth/forgot-password and /reset-password for rate limits.
  // Twitch sign-in, linking, and unlinking go through /api/auth/twitch/* for CSRF checks and rate limits.
  disabledPaths: [
    '/sign-in/email',
    '/sign-up/email',
    '/sign-out',
    '/change-password',
    '/request-password-reset',
    '/reset-password',
    '/sign-in/social',
    '/link-social',
    '/unlink-account',
    '/get-access-token',
    '/refresh-token',
  ],
  // Reset tokens are stored as hashes, so a copy of the database holds no usable links.
  verification: { storeIdentifier: 'hashed' },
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

/** Sent after any password change, so the owner notices one they did not make. */
export const passwordChangedEmail = (user: { email: string; name: string }) =>
  message(
    user.email,
    'Your Stream Assistant password was changed',
    [`Hi ${user.name},`, 'The password for your Stream Assistant account was just changed, and other devices were signed out.'],
    { label: 'Not you? Reset your password', url: appUrl('/forgot-password') },
  )

/**
 * A one-hour password reset link, the same record Better Auth creates for an emailed reset,
 * so /reset-password accepts it. For admins and the CLI when email is off.
 */
export async function createResetLink(userId: string): Promise<string> {
  const { randomBytes } = await import('node:crypto')
  const token = randomBytes(18).toString('base64url')
  await (await auth.$context).internalAdapter.createVerificationValue({
    identifier: `reset-password:${token}`,
    value: userId,
    expiresAt: new Date(Date.now() + RESET_TTL_SECONDS * 1000),
  })
  return appUrl(`/reset-password?token=${token}`)
}
