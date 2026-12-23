// Adding the Discord bot to the streamer's server and choosing where it posts clips.

import { eq, lt } from 'drizzle-orm'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import { db, schema } from '../db'
import * as discord from '../discord'
import { type AppEnv, HttpError, allowedTo, anyMember, audit, clientIp, parseBody, requireAuth } from '../http'
import { log } from '../log'
import { hashToken, newToken } from '../security'

const STATE_TTL_MS = 10 * 60 * 1000
const d = schema.discordConnections

const find = async (tenantId: string) => (await db.select().from(d).where(eq(d.tenantId, tenantId)))[0]

function out(c: typeof d.$inferSelect | undefined) {
  return {
    configured: discord.configured(),
    connected: !!c,
    guild_name: c?.guildName ?? null,
    channel_id: c?.channelId ?? null,
    channel_name: c?.channelName ?? null,
    bot_name: c?.botName ?? null,
    last_posted_at: c?.lastPostedAt ?? null,
    problem: c?.lastError ?? null,
  }
}

/** Turns Discord failures into answers the dashboard can show. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof discord.DiscordNotConfigured) throw new HttpError(503, err.message)
    if (err instanceof discord.DiscordError) throw new HttpError(502, err.message)
    throw err
  }
}

async function connected(tenantId: string) {
  const c = await find(tenantId)
  if (!c) throw new HttpError(409, 'Add the bot to your Discord server first')
  return c
}

const ChannelBody = z.object({ channel_id: z.string().regex(/^\d{1,32}$/) })
// Discord nicknames are 1 to 32 characters. Empty goes back to the bot's account name.
const BotNameBody = z.object({ name: z.string().trim().max(32) })

/** Routes under /api/tenants/:tenantId/discord. */
export const tenantDiscordRoutes = new Hono<AppEnv>()
  .get('/', anyMember, async (c) => c.json(out(await find(c.get('access').tenantId))))

  .post('/connect', allowedTo('discord'), async (c) => {
    const state = newToken()
    const url = await call(async () => discord.authorizeUrl(state))
    await db.delete(schema.oauthStates).where(lt(schema.oauthStates.expiresAt, new Date()))
    await db.insert(schema.oauthStates).values({
      stateHash: hashToken(state),
      tenantId: c.get('access').tenantId,
      sessionId: c.get('auth').session.id,
      kind: 'discord',
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    })
    return c.json({ authorize_url: url })
  })

  .get('/channels', allowedTo('discord'), async (c) => {
    const conn = await connected(c.get('access').tenantId)
    return c.json(await call(() => discord.listChannels(conn.guildId)))
  })

  .put('/channel', allowedTo('discord'), async (c) => {
    // Only a channel in the server the bot was added to; the list comes from Discord, not the browser.
    const body = await parseBody(c, ChannelBody)
    const { tenantId } = c.get('access')
    const conn = await connected(tenantId)
    const channel = (await call(() => discord.listChannels(conn.guildId))).find((x) => x.id === body.channel_id)
    if (!channel) throw new HttpError(422, 'That channel isn’t a text channel in your server')
    const [row] = await db.transaction(async (tx) => {
      const rows = await tx.update(d).set({ channelId: channel.id, channelName: channel.name.slice(0, 100), lastError: null }).where(eq(d.tenantId, tenantId)).returning()
      await audit(tx, 'discord.channel_set', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { guild: conn.guildName, channel: channel.name } })
      return rows
    })
    return c.json(out(row))
  })

  .put('/bot-name', allowedTo('discord'), async (c) => {
    const body = await parseBody(c, BotNameBody)
    const { tenantId } = c.get('access')
    const conn = await connected(tenantId)
    const name = body.name || null
    // Discord first, so the dashboard only shows a name the server accepted.
    await call(() => discord.setNickname(conn.guildId, name))
    const [row] = await db.transaction(async (tx) => {
      const rows = await tx.update(d).set({ botName: name }).where(eq(d.tenantId, tenantId)).returning()
      await audit(tx, 'discord.bot_named', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { guild: conn.guildName, name } })
      return rows
    })
    return c.json(out(row))
  })

  .post('/test', allowedTo('discord'), async (c) => {
    const { tenantId } = c.get('access')
    const conn = await connected(tenantId)
    if (!conn.channelId) throw new HttpError(409, 'Choose a channel first')
    try {
      await call(() => discord.post(conn.channelId!, `👋 ${conn.botName ?? 'Stream Assistant'} will post new clips in this channel.`))
    } catch (err) {
      await db.update(d).set({ lastError: (err as Error).message.slice(0, 300) }).where(eq(d.tenantId, tenantId))
      throw err
    }
    const [row] = await db.update(d).set({ lastError: null }).where(eq(d.tenantId, tenantId)).returning()
    return c.json(out(row))
  })

  .delete('/', allowedTo('discord'), async (c) => {
    const { tenantId } = c.get('access')
    const [gone] = await db.transaction(async (tx) => {
      const rows = await tx.delete(d).where(eq(d.tenantId, tenantId)).returning()
      if (rows[0]) await audit(tx, 'discord.disconnected', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { guild: rows[0].guildName } })
      return rows
    })
    if (gone) await discord.leaveIfUnused(gone.guildId, tenantId)
    return c.body(null, 204)
  })

const back = (c: Context<AppEnv>, params: Record<string, string>) => c.redirect(`/twitch?${new URLSearchParams(params)}#discord`, 303)

/** GET /api/discord/callback, where Discord sends the browser back after adding the bot. */
export const discordCallback = new Hono<AppEnv>().get('/callback', requireAuth, async (c) => {
  const state = c.req.query('state') ?? ''
  const { user, session } = c.get('auth')
  // Single use: consume the state before anything else.
  const [pending] = state ? await db.delete(schema.oauthStates).where(eq(schema.oauthStates.stateHash, hashToken(state))).returning() : []
  if (!pending || pending.kind !== 'discord' || pending.sessionId !== session.id || pending.expiresAt < new Date()) {
    return back(c, { discord_error: 'This Discord link expired or was started in another session. Try again.' })
  }
  const { tenantId } = pending
  if (c.req.query('error')) return back(c, { discord_error: c.req.query('error_description') || 'Adding the bot was cancelled.' })
  const code = c.req.query('code')
  if (!code) return back(c, { discord_error: 'Discord did not return an authorization code.' })

  let guild: { id: string; name: string }
  try {
    guild = await discord.exchangeCode(code)
  } catch (err) {
    log.warn('Discord code exchange failed', { tenant_id: tenantId, event: 'discord.exchange_failed' })
    return back(c, { discord_error: err instanceof Error ? err.message : 'Adding the bot failed.' })
  }

  const { previous, keptName } = await db.transaction(async (tx) => {
    const [existing] = await tx.select().from(d).where(eq(d.tenantId, tenantId)).for('update')
    const sameGuild = existing?.guildId === guild.id
    const values = {
      guildId: guild.id,
      guildName: guild.name,
      // A different server starts without a channel; the same one keeps its choice.
      channelId: sameGuild ? existing!.channelId : null,
      channelName: sameGuild ? existing!.channelName : null,
      // A nickname belongs to one server, so a different server starts with the account name.
      botName: sameGuild ? existing!.botName : null,
      connectedBy: user.id,
      lastError: null,
    }
    if (existing) await tx.update(d).set(values).where(eq(d.tenantId, tenantId))
    else await tx.insert(d).values({ tenantId, ...values })
    await audit(tx, 'discord.connected', { actorUserId: user.id, tenantId, ip: clientIp(c), details: { guild: guild.name, guild_id: guild.id } })
    return { previous: existing && !sameGuild ? existing.guildId : null, keptName: values.botName }
  })
  if (previous) await discord.leaveIfUnused(previous, tenantId)
  // Discord forgets the nickname when a bot is removed and added back; put the saved one back.
  if (keptName) await discord.setNickname(guild.id, keptName).catch((err) => log.warn('Discord nickname restore failed', { tenant_id: tenantId, event: 'discord.nick_failed', error: String(err) }))
  return back(c, { discord: 'connected' })
})
