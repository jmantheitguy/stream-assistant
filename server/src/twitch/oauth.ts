// Twitch OAuth (authorization code flow) and token lifecycle.
// Docs: https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/
//       https://dev.twitch.tv/docs/chat/authenticating/

import { and, eq } from 'drizzle-orm'
import { config } from '../config'
import { db, schema } from '../db'
import { decryptSecret, encryptSecret } from '../security'

export const AUTHORIZE_URL = 'https://id.twitch.tv/oauth2/authorize'
export const TOKEN_URL = 'https://id.twitch.tv/oauth2/token'
export const VALIDATE_URL = 'https://id.twitch.tv/oauth2/validate'
export const REVOKE_URL = 'https://id.twitch.tv/oauth2/revoke'

export type Kind = 'broadcaster' | 'bot'
export const KINDS: Kind[] = ['broadcaster', 'bot']
export type Connection = typeof schema.twitchConnections.$inferSelect

// Minimum scopes for a cloud chatbot. Later phases add scopes here; connections missing
// any of them show "Reconnect needed" in the dashboard. channel:manage:broadcast and
// clips:edit let the streamer and mods change the title and category and make clips.
export const STREAM_COMMAND_SCOPES = ['channel:manage:broadcast', 'clips:edit']
export const REQUIRED_SCOPES: Record<Kind, string[]> = {
  broadcaster: ['channel:bot', ...STREAM_COMMAND_SCOPES],
  bot: ['user:read:chat', 'user:write:chat', 'user:bot'],
}
// Asked for when connecting, but not required: only Twitch's shoutout card needs it, so older
// connections keep working and are only asked to reconnect once shoutouts are turned on.
export const SHOUTOUT_SCOPE = 'moderator:manage:shoutouts'
const REQUESTED_SCOPES: Record<Kind, string[]> = { broadcaster: [...REQUIRED_SCOPES.broadcaster, SHOUTOUT_SCOPE], bot: REQUIRED_SCOPES.bot }

// Refresh this long before Twitch's stated expiry, to absorb clock skew and slow requests.
const REFRESH_MARGIN_MS = 5 * 60 * 1000

export class TwitchAuthError extends Error {}
export class TwitchNotConfigured extends TwitchAuthError {}

function appCredentials(): [string, string] {
  if (!config.TWITCH_CLIENT_ID || !config.TWITCH_CLIENT_SECRET) {
    throw new TwitchNotConfigured('Twitch is not configured on this server (TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET)')
  }
  return [config.TWITCH_CLIENT_ID, config.TWITCH_CLIENT_SECRET]
}

export const redirectUri = () => `${config.PUBLIC_BASE_URL.replace(/\/+$/, '')}/api/twitch/callback`

export function authorizeUrl(kind: Kind, state: string): string {
  const [clientId] = appCredentials()
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri(),
    scope: REQUESTED_SCOPES[kind].join(' '),
    state,
    // Always show Twitch's account screen, so the streamer can pick the bot account
    // instead of silently reusing whichever account their browser is signed in to.
    force_verify: 'true',
  })
  return `${AUTHORIZE_URL}?${query}`
}

export interface TokenSet {
  accessToken: string
  refreshToken: string
  expiresIn: number
}

export interface TokenInfo {
  userId: string
  login: string
  scopes: string[]
  clientId: string
}

async function postForm(data: Record<string, string>): Promise<TokenSet> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    body: new URLSearchParams(data),
    signal: AbortSignal.timeout(15_000),
  })
  const body = (await response.json().catch(() => ({}))) as Record<string, any>
  if (response.status >= 400) {
    throw new TwitchAuthError(String(body.message ?? `Twitch token request failed (${response.status})`))
  }
  if (typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string') {
    throw new TwitchAuthError('Twitch returned an unexpected token response')
  }
  return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresIn: Number(body.expires_in ?? 0) }
}

export function exchangeCode(code: string): Promise<TokenSet> {
  const [clientId, clientSecret] = appCredentials()
  return postForm({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri(),
  })
}

export function refresh(refreshToken: string): Promise<TokenSet> {
  const [clientId, clientSecret] = appCredentials()
  return postForm({ client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken })
}

/** The token's owner and scopes, or null when Twitch says it is invalid. */
export async function validate(accessToken: string): Promise<TokenInfo | null> {
  const response = await fetch(VALIDATE_URL, {
    headers: { Authorization: `OAuth ${accessToken}` },
    signal: AbortSignal.timeout(15_000),
  })
  if (response.status === 401) return null
  if (response.status >= 400) throw new TwitchAuthError(`Twitch token validation failed (${response.status})`)
  const data = (await response.json()) as Record<string, any>
  return { userId: data.user_id, login: data.login, scopes: [...(data.scopes ?? [])], clientId: data.client_id }
}

/** Best effort: a token Twitch already considers invalid needs no revocation. */
export async function revoke(accessToken: string): Promise<void> {
  const [clientId] = appCredentials()
  await fetch(REVOKE_URL, {
    method: 'POST',
    body: new URLSearchParams({ client_id: clientId, token: accessToken }),
    signal: AbortSignal.timeout(15_000),
  })
}

export const missingScopes = (c: Pick<Connection, 'kind' | 'scopes'>) => REQUIRED_SCOPES[c.kind].filter((s) => !c.scopes.includes(s))

export const encryptedTokens = (tokens: TokenSet) => ({
  encryptedAccessToken: encryptSecret(tokens.accessToken),
  encryptedRefreshToken: encryptSecret(tokens.refreshToken),
  accessExpiresAt: new Date(Date.now() + tokens.expiresIn * 1000),
})

/**
 * A usable access token, refreshed first when it is close to expiry.
 *
 * The row lock makes concurrent callers wait for one refresh, because Twitch refresh
 * tokens may be single use and a second refresh with the old token would fail.
 */
export async function getAccessToken(tenantId: string, kind: Kind): Promise<string> {
  const t = schema.twitchConnections
  const outcome = await db.transaction(async (tx) => {
    const [c] = await tx
      .select()
      .from(t)
      .where(and(eq(t.tenantId, tenantId), eq(t.kind, kind)))
      .for('update')
    if (!c) return { error: new TwitchAuthError(`The ${kind} Twitch account is not connected`) }
    if (c.invalidReason) return { error: new TwitchAuthError(`The ${kind} Twitch account must be reconnected: ${c.invalidReason}`) }
    if (c.accessExpiresAt.getTime() - REFRESH_MARGIN_MS > Date.now()) return { token: decryptSecret(c.encryptedAccessToken) }
    try {
      const tokens = await refresh(decryptSecret(c.encryptedRefreshToken))
      await tx.update(t).set(encryptedTokens(tokens)).where(eq(t.id, c.id))
      return { token: tokens.accessToken }
    } catch (err) {
      if (!(err instanceof TwitchAuthError)) throw err
      // Committed with the transaction, so the dashboard shows why.
      await tx.update(t).set({ invalidReason: err.message.slice(0, 200) }).where(eq(t.id, c.id))
      return { error: err }
    }
  })
  if ('error' in outcome) throw outcome.error
  return outcome.token!
}

/** Twitch requires apps that keep tokens to validate them at least hourly. */
export async function validateConnection(tenantId: string, kind: Kind): Promise<void> {
  let token: string
  try {
    token = await getAccessToken(tenantId, kind)
  } catch (err) {
    if (err instanceof TwitchAuthError && !(err instanceof TwitchNotConfigured)) return // already recorded
    throw err
  }
  const info = await validate(token)
  const t = schema.twitchConnections
  const where = and(eq(t.tenantId, tenantId), eq(t.kind, kind))
  if (!info) await db.update(t).set({ invalidReason: 'Twitch revoked access. Reconnect the account.' }).where(where)
  else await db.update(t).set({ scopes: info.scopes, lastValidatedAt: new Date() }).where(where)
}
