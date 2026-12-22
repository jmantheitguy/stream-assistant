// Connecting the broadcaster and bot Twitch accounts.

import { and, eq, lt } from 'drizzle-orm'
import { type Context, Hono } from 'hono'
import { config } from '../config'
import { db, schema } from '../db'
import { type AppEnv, HttpError, audit, clientIp, allowedTo, anyMember, requireAuth } from '../http'
import { log } from '../log'
import { decryptSecret, hashToken, newToken } from '../security'
import * as oauth from '../twitch/oauth'

const STATE_TTL_MS = 10 * 60 * 1000
const t = schema.twitchConnections

function kindParam(value: string | undefined): oauth.Kind {
  if (value === 'broadcaster' || value === 'bot') return value
  throw new HttpError(404, 'Not found')
}

function connectionOut(kind: oauth.Kind, c: oauth.Connection | undefined) {
  if (!c) {
    return { kind, connected: false, login: null, twitch_user_id: null, scopes: [], missing_scopes: [], needs_reconnect: false, problem: null, last_validated_at: null }
  }
  const missing = oauth.missingScopes(c)
  return {
    kind,
    connected: true,
    login: c.login,
    twitch_user_id: c.twitchUserId,
    scopes: c.scopes,
    missing_scopes: missing,
    needs_reconnect: missing.length > 0 || !!c.invalidReason,
    problem: c.invalidReason ?? (missing.length ? `Missing permissions: ${missing.join(', ')}` : null),
    last_validated_at: c.lastValidatedAt,
  }
}

const findConnection = async (tenantId: string, kind: oauth.Kind) =>
  (await db.select().from(t).where(and(eq(t.tenantId, tenantId), eq(t.kind, kind))))[0]

/** Routes under /api/tenants/:tenantId/twitch. */
export const tenantTwitchRoutes = new Hono<AppEnv>()
  .get('/', anyMember, async (c) => {
    const rows = await db.select().from(t).where(eq(t.tenantId, c.get('access').tenantId))
    const b = rows.find((r) => r.kind === 'broadcaster')
    const bot = rows.find((r) => r.kind === 'bot')
    return c.json({
      configured: !!(config.TWITCH_CLIENT_ID && config.TWITCH_CLIENT_SECRET),
      redirect_uri: oauth.redirectUri(),
      broadcaster: connectionOut('broadcaster', b),
      bot: connectionOut('bot', bot),
      // True when both connections point at the same Twitch account.
      same_account: !!(b && bot && b.twitchUserId === bot.twitchUserId),
    })
  })

  .post('/:kind/connect', allowedTo('twitch'), async (c) => {
    // Returns the Twitch URL to send the browser to. The state is tied to this login session.
    const kind = kindParam(c.req.param('kind'))
    const state = newToken()
    let url: string
    try {
      url = oauth.authorizeUrl(kind, state)
    } catch (err) {
      if (err instanceof oauth.TwitchNotConfigured) throw new HttpError(503, err.message)
      throw err
    }
    await db.delete(schema.oauthStates).where(lt(schema.oauthStates.expiresAt, new Date()))
    await db.insert(schema.oauthStates).values({
      stateHash: hashToken(state),
      tenantId: c.get('access').tenantId,
      sessionId: c.get('auth').session.id,
      kind,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    })
    return c.json({ authorize_url: url })
  })

  .post('/:kind/check', allowedTo('twitch'), async (c) => {
    // Refreshes the token if needed and asks Twitch whether it is still valid.
    const kind = kindParam(c.req.param('kind'))
    const { tenantId } = c.get('access')
    try {
      await oauth.validateConnection(tenantId, kind)
    } catch (err) {
      if (err instanceof oauth.TwitchNotConfigured) throw new HttpError(503, err.message)
      throw err
    }
    return c.json(connectionOut(kind, await findConnection(tenantId, kind)))
  })

  .delete('/:kind', allowedTo('twitch'), async (c) => {
    const kind = kindParam(c.req.param('kind'))
    const { tenantId } = c.get('access')
    const connection = await findConnection(tenantId, kind)
    if (!connection) return c.body(null, 204)
    const token = decryptSecret(connection.encryptedAccessToken)
    await db.transaction(async (tx) => {
      await tx.delete(t).where(eq(t.id, connection.id))
      await audit(tx, 'twitch.disconnected', {
        actorUserId: c.get('auth').user.id,
        tenantId,
        ip: clientIp(c),
        details: { kind, login: connection.login },
      })
    })
    await oauth.revoke(token).catch(() => log.warn('Twitch token revocation failed', { tenant_id: tenantId, event: 'twitch.revoke_failed' }))
    return c.body(null, 204)
  })

const back = (c: Context<AppEnv>, params: Record<string, string>) =>
  c.redirect(`/twitch?${new URLSearchParams(params)}`, 303)

/** GET /api/twitch/callback, where Twitch sends the browser back. */
export const twitchCallback = new Hono<AppEnv>().get('/callback', requireAuth, async (c) => {
  const state = c.req.query('state') ?? ''
  const { user, session } = c.get('auth')
  // Single use: consume the state before doing anything else with the request.
  const [pending] = state
    ? await db.delete(schema.oauthStates).where(eq(schema.oauthStates.stateHash, hashToken(state))).returning()
    : []
  if (!pending || pending.kind === 'discord' || pending.sessionId !== session.id || pending.expiresAt < new Date()) {
    return back(c, { error: 'This Twitch sign-in link expired or was started in another session. Try again.' })
  }
  const { tenantId } = pending
  const kind = pending.kind as oauth.Kind
  if (c.req.query('error')) return back(c, { error: c.req.query('error_description') || 'Twitch authorization was cancelled.' })
  const code = c.req.query('code')
  if (!code) return back(c, { error: 'Twitch did not return an authorization code.' })

  let tokens: oauth.TokenSet
  let info: oauth.TokenInfo | null
  try {
    tokens = await oauth.exchangeCode(code)
    info = await oauth.validate(tokens.accessToken)
  } catch (err) {
    log.warn('Twitch code exchange failed', { tenant_id: tenantId, event: 'twitch.exchange_failed' })
    return back(c, { error: `Twitch sign-in failed: ${err instanceof Error ? err.message : 'unknown error'}` })
  }
  if (!info) return back(c, { error: 'Twitch returned a token it does not recognize. Try again.' })
  const missing = oauth.REQUIRED_SCOPES[kind].filter((s) => !info.scopes.includes(s))
  if (missing.length) {
    await oauth.revoke(tokens.accessToken)
    return back(c, { error: `Twitch did not grant the required permissions: ${missing.join(', ')}` })
  }

  const replaced = await db.transaction(async (tx) => {
    const [existing] = await tx.select().from(t).where(and(eq(t.tenantId, tenantId), eq(t.kind, kind))).for('update')
    const values = {
      twitchUserId: info.userId,
      login: info.login,
      scopes: info.scopes,
      invalidReason: null,
      lastValidatedAt: new Date(),
      connectedBy: user.id,
      ...oauth.encryptedTokens(tokens),
    }
    if (existing) await tx.update(t).set(values).where(eq(t.id, existing.id))
    else await tx.insert(t).values({ tenantId, kind, ...values })
    await audit(tx, 'twitch.connected', {
      actorUserId: user.id,
      tenantId,
      ip: clientIp(c),
      details: { kind, login: info.login, twitch_user_id: info.userId, scopes: info.scopes },
    })
    // A different account replaced the previous one; its grant is dropped after commit.
    return existing && existing.twitchUserId !== info.userId ? decryptSecret(existing.encryptedAccessToken) : null
  })
  if (replaced) await oauth.revoke(replaced).catch(() => undefined)
  return back(c, { connected: kind })
})
