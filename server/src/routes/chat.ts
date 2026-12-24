// Live Twitch chat: the on/off switch, engagement settings, status, and recent messages.

import { and, desc, eq, inArray, isNotNull, or } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { config } from '../config'
import { db, schema } from '../db'
import { ChatAccessBody, referencedRoles } from '../permissions'
import { type AppEnv, HttpError, allowedTo, anyMember, audit, clientIp, parseBody } from '../http'
import { chatBots } from '../twitch/chatbot'
import * as oauth from '../twitch/oauth'
import { streamInfo } from '../twitch/stream'

const s = schema.chatSettings
const login = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^@?[a-z0-9_]{1,25}$/, 'Twitch usernames use letters, numbers, and underscores')
  .transform((v) => v.replace(/^@/, ''))

const SettingsBody = z.object({
  enabled: z.boolean(),
  reply_to_mentions: z.boolean(),
  reply_to_shared_chat: z.boolean().optional(),
  shoutouts_enabled: z.boolean().optional(),
  auto_shoutout_raids: z.boolean().optional(),
  random_reply_pct: z.number().int().min(0).max(50),
  cooldown_seconds: z.number().int().min(5).max(3600),
  user_cooldown_seconds: z.number().int().min(0).max(3600),
  ignored_users: z.array(login).max(200),
  access: ChatAccessBody,
})
const PauseBody = z.object({ minutes: z.number().int().min(1).max(24 * 60) })

/** What the dashboard shows about live chat, from first-time setup to running. */
async function status(tenantId: string) {
  const [settings] = await db.select().from(s).where(eq(s.tenantId, tenantId))
  const conns = await db.select().from(schema.twitchConnections).where(eq(schema.twitchConnections.tenantId, tenantId))
  const broadcaster = conns.find((c) => c.kind === 'broadcaster')
  const bot = conns.find((c) => c.kind === 'bot')
  const pausedUntil = settings!.pausedUntil && settings!.pausedUntil > new Date() ? settings!.pausedUntil : null
  let state: string
  let detail: string | null = null
  if (!config.TWITCH_CLIENT_ID || !config.TWITCH_CLIENT_SECRET) state = 'unavailable'
  else if (!broadcaster || !bot) state = 'needs_accounts'
  else if (broadcaster.invalidReason || bot.invalidReason || oauth.missingScopes(bot).length) state = 'needs_reconnect'
  else if (!settings!.enabled) state = 'off'
  else {
    const live = chatBots.status(tenantId)
    state = live?.state ?? 'connecting'
    detail = live?.detail ?? null
  }
  return {
    state,
    detail,
    paused_until: pausedUntil,
    bot_login: bot?.login ?? null,
    channel_login: broadcaster?.login ?? null,
    // Custom roles, so people with live chat access can pick them in command rules.
    roles: await db
      .select({ id: schema.teamRoles.id, name: schema.teamRoles.name })
      .from(schema.teamRoles)
      .where(eq(schema.teamRoles.tenantId, tenantId)),
    settings: {
      enabled: settings!.enabled,
      reply_to_mentions: settings!.replyToMentions,
      reply_to_shared_chat: settings!.replyToSharedChat,
      shoutouts_enabled: settings!.shoutoutsEnabled,
      auto_shoutout_raids: settings!.autoShoutoutRaids,
      random_reply_pct: settings!.randomReplyPct,
      cooldown_seconds: settings!.cooldownSeconds,
      user_cooldown_seconds: settings!.userCooldownSeconds,
      ignored_users: settings!.ignoredUsers,
      access: settings!.access,
    },
    // What the bot knows about the stream, when the channel account is connected.
    stream: state === 'unavailable' || state === 'needs_accounts' ? null : await streamInfo(tenantId),
    // The channel account needs extra permissions for the title, category, and clip commands.
    can_edit_stream: !!broadcaster && !broadcaster.invalidReason && oauth.STREAM_COMMAND_SCOPES.every((x) => broadcaster.scopes.includes(x)),
    // Twitch's shoutout card needs one more permission, asked for only when connecting.
    can_shoutout: !!broadcaster && !broadcaster.invalidReason && broadcaster.scopes.includes(oauth.SHOUTOUT_SCOPE),
  }
}

/** Routes under /api/tenants/:tenantId/chat. */
export const chatRoutes = new Hono<AppEnv>()
  .get('/', anyMember, async (c) => c.json(await status(c.get('access').tenantId)))

  .put('/', allowedTo('live_chat'), async (c) => {
    const body = await parseBody(c, SettingsBody)
    const { tenantId } = c.get('access')
    const roleIds = [...referencedRoles(body.access)]
    if (roleIds.length) {
      const found = await db
        .select({ id: schema.teamRoles.id })
        .from(schema.teamRoles)
        .where(and(eq(schema.teamRoles.tenantId, tenantId), inArray(schema.teamRoles.id, roleIds)))
      if (found.length !== roleIds.length) throw new HttpError(422, 'A role in these rules no longer exists. Reload the page.')
    }
    await db.transaction(async (tx) => {
      const [before] = await tx.select({ enabled: s.enabled }).from(s).where(eq(s.tenantId, tenantId))
      await tx
        .update(s)
        .set({
          enabled: body.enabled,
          replyToMentions: body.reply_to_mentions,
          ...(body.reply_to_shared_chat !== undefined && { replyToSharedChat: body.reply_to_shared_chat }),
          ...(body.shoutouts_enabled !== undefined && { shoutoutsEnabled: body.shoutouts_enabled }),
          ...(body.auto_shoutout_raids !== undefined && { autoShoutoutRaids: body.auto_shoutout_raids }),
          randomReplyPct: body.random_reply_pct,
          cooldownSeconds: body.cooldown_seconds,
          userCooldownSeconds: body.user_cooldown_seconds,
          ignoredUsers: [...new Set(body.ignored_users)],
          access: body.access,
          // Turning replies on again ends a pause.
          ...(body.enabled && !before!.enabled ? { pausedUntil: null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(s.tenantId, tenantId))
      const action = before!.enabled === body.enabled ? 'chat.settings_updated' : body.enabled ? 'chat.enabled' : 'chat.disabled'
      await audit(tx, action, { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c) })
    })
    await chatBots.sync()
    await chatBots.settingsChanged(tenantId)
    return c.json(await status(tenantId))
  })

  .post('/pause', allowedTo('live_chat'), async (c) => {
    const { minutes } = await parseBody(c, PauseBody)
    const { tenantId } = c.get('access')
    await db.transaction(async (tx) => {
      await tx.update(s).set({ pausedUntil: new Date(Date.now() + minutes * 60_000) }).where(eq(s.tenantId, tenantId))
      await audit(tx, 'chat.paused', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { minutes } })
    })
    return c.json(await status(tenantId))
  })

  .post('/resume', allowedTo('live_chat'), async (c) => {
    const { tenantId } = c.get('access')
    await db.transaction(async (tx) => {
      await tx.update(s).set({ pausedUntil: null }).where(eq(s.tenantId, tenantId))
      await audit(tx, 'chat.resumed', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c) })
    })
    return c.json(await status(tenantId))
  })

  .get('/recent', anyMember, async (c) => {
    // The bot's latest replies, with the message each one answered where known.
    const m = schema.chatMessages
    const rows = await db
      .select({ id: m.id, source: m.source, author: m.authorName, text: m.content, created_at: m.createdAt, delivery_error: m.deliveryError, sent: isNotNull(m.externalId) })
      .from(m)
      .where(and(eq(m.tenantId, c.get('access').tenantId), eq(m.isSimulated, false), or(eq(m.source, 'twitch_chat'), eq(m.source, 'assistant'))))
      .orderBy(desc(m.createdAt))
      .limit(30)
    return c.json(rows.reverse().map((r) => ({ ...r, from_assistant: r.source === 'assistant' })))
  })
