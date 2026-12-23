// Entry point: API routes, Better Auth, security headers, the compiled dashboard, the
// hourly Twitch token validator, and the live chat bots.

import { resolve, sep } from 'node:path'
import { sql as dsql } from 'drizzle-orm'
import { Hono } from 'hono'
import { auth } from './auth'
import { config } from './config'
import { db, schema } from './db'
import { type AppEnv, HttpError, requireAuth } from './http'
import { startDailyCleanup } from './jobs'
import { log } from './log'
import { adminRoutes } from './routes/admin'
import { authRoutes } from './routes/auth'
import { chatRoutes } from './routes/chat'
import { configured as discordConfigured, idle as discordIdle } from './discord'
import { DiscordPresence, statusText } from './discord-gateway'
import { discordCallback, tenantDiscordRoutes } from './routes/discord'
import { playgroundRoutes } from './routes/playground'
import { settingsRoutes } from './routes/settings'
import { channelRoutes, inviteRoutes, teamRoutes } from './routes/team'
import { tenantTwitchRoutes, twitchCallback } from './routes/twitch'
import { usageRoutes } from './routes/usage'
import { companionPairRoutes, voiceRoutes } from './routes/voice'
import { companionSocket, upgradeCompanion } from './companion'
import { chatBots } from './twitch/chatbot'
import * as oauth from './twitch/oauth'

const STATIC_DIR = resolve(import.meta.dir, '..', 'static')

const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
  "script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"

export const app = new Hono<AppEnv>()

app.use(async (c, next) => {
  await next()
  c.header('Content-Security-Policy', CSP)
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('X-Frame-Options', 'DENY')
  c.header('Referrer-Policy', 'same-origin')
  if (config.ENVIRONMENT === 'production') c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store')
})

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ detail: err.detail }, err.status as 400)
  log.error(`Unhandled error on ${c.req.method} ${c.req.path}`, { exc: err })
  return c.json({ detail: 'Internal server error' }, 500)
})

app.get('/api/health/live', (c) => c.json({ status: 'ok' }))
app.get('/api/health/ready', async (c) => {
  try {
    await db.execute(dsql`select 1`)
    return c.json({ status: 'ok', database: 'up' })
  } catch (err) {
    log.error('Readiness check failed', { exc: err })
    return c.json({ status: 'unavailable', database: 'down' }, 503)
  }
})

// Custom routes first; anything else under /api/auth goes to Better Auth.
app.route('/api/auth', authRoutes)
app.all('/api/auth/*', (c) => auth.handler(c.req.raw))

const tenant = new Hono<AppEnv>()
tenant.use(requireAuth)
tenant.route('/', settingsRoutes)
tenant.route('/', usageRoutes)
tenant.route('/', teamRoutes)
tenant.route('/playground', playgroundRoutes)
tenant.route('/twitch', tenantTwitchRoutes)
tenant.route('/chat', chatRoutes)
tenant.route('/discord', tenantDiscordRoutes)
tenant.route('/voice', voiceRoutes)
app.route('/api/tenants/:tenantId', tenant)
app.route('/api/twitch', twitchCallback)
app.route('/api/discord', discordCallback)
app.route('/api/invites', inviteRoutes)
app.route('/api/channels', channelRoutes)
app.route('/api/admin', adminRoutes)
app.route('/api/companion', companionPairRoutes)

app.all('/api/*', (c) => c.json({ detail: 'Not found' }, 404))

// The compiled dashboard. Unknown non-API paths return index.html for client-side routing.
app.get('*', async (c) => {
  const file = resolve(STATIC_DIR, '.' + decodeURIComponent(c.req.path))
  if (file.startsWith(STATIC_DIR + sep)) {
    const asset = Bun.file(file)
    if (await asset.exists()) {
      const immutable = c.req.path.startsWith('/assets/')
      return new Response(asset, { headers: immutable ? { 'Cache-Control': 'public, max-age=31536000, immutable' } : {} })
    }
  }
  const index = Bun.file(resolve(STATIC_DIR, 'index.html'))
  if (!(await index.exists())) return c.text('Dashboard not built. Run npm run build in frontend/.', 404)
  return new Response(index, { headers: { 'Cache-Control': 'no-cache', 'Content-Type': 'text/html; charset=utf-8' } })
})

async function validateTwitchTokens() {
  try {
    const pairs = await db.select({ tenantId: schema.twitchConnections.tenantId, kind: schema.twitchConnections.kind }).from(schema.twitchConnections)
    for (const { tenantId, kind } of pairs) await oauth.validateConnection(tenantId, kind)
  } catch (err) {
    log.error('Twitch token validation pass failed', { exc: err })
  }
}

if (import.meta.main) {
  const server = Bun.serve({
    port: config.PORT,
    // The Windows companion's live connection; everything else is the Hono app.
    fetch: (req, srv) => (upgradeCompanion(req, srv) ? undefined : app.fetch(req, { requestIP: (r: Request) => srv.requestIP(r) })),
    websocket: companionSocket,
  })
  log.info(`Listening on ${server.port}`, { event: 'app.start' })
  const validating = setInterval(validateTwitchTokens, 3600_000)
  void validateTwitchTokens()
  startDailyCleanup()

  // Live chat: start and stop each channel's connection to match its settings and accounts.
  // Shows the Discord bot as online, with how many channels' chats it is in. Clip posts don't depend on it.
  const presence = discordConfigured() ? new DiscordPresence(config.DISCORD_BOT_TOKEN!) : null
  presence?.start()
  const syncChat = () =>
    chatBots
      .sync()
      .catch((err) => log.error('Chat bot sync failed', { exc: err }))
      .finally(() => presence?.setStatus(statusText(chatBots.connectedCount())))
  const syncing = setInterval(syncChat, 30_000)
  void syncChat()

  // Railway sends SIGTERM once the new version is up: leave chat for good, give requests a few
  // seconds to finish, then exit. Open WebSockets (the Windows app) would otherwise keep this
  // old version alive, and the app reconnects to the new one on its own.
  process.once('SIGTERM', async () => {
    log.info('Shutting down', { event: 'app.stop' })
    clearInterval(syncing)
    clearInterval(validating)
    chatBots.shutdown()
    presence?.stop()
    await Promise.race([server.stop(), Bun.sleep(5_000)])
    await server.stop(true)
    await Promise.race([discordIdle(), Bun.sleep(5_000)])
    process.exit(0)
  })
}
