// Discord bot that posts each new clip to a text channel in the streamer's own server.
// Posts use REST calls with the bot token. discord-gateway.ts keeps the bot shown as online.
// Docs: https://docs.discord.com/developers/topics/oauth2#advanced-bot-authorization
//       https://docs.discord.com/developers/resources/message#create-message

import { and, eq, ne } from 'drizzle-orm'
import { config } from './config'
import { db, schema } from './db'
import { log } from './log'

export const API = 'https://discord.com/api/v10'
export const AUTHORIZE_URL = 'https://discord.com/oauth2/authorize'
export const TOKEN_URL = `${API}/oauth2/token`
export const REVOKE_URL = `${API}/oauth2/token/revoke`

// View Channel, Send Messages, and Embed Links: enough to post a clip link with its preview.
// Change Nickname lets the streamer name the bot in their server from the dashboard.
export const BOT_PERMISSIONS = String((1 << 10) | (1 << 11) | (1 << 14) | (1 << 26))
// Guild text and announcement channels.
const POSTABLE_TYPES = [0, 5]

export class DiscordError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message)
  }
}
export class DiscordNotConfigured extends DiscordError {}

export const configured = () => !!(config.DISCORD_CLIENT_ID && config.DISCORD_CLIENT_SECRET && config.DISCORD_BOT_TOKEN)

function app(): { clientId: string; secret: string; botToken: string } {
  if (!configured()) throw new DiscordNotConfigured('Discord is not set up on this server (DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, DISCORD_BOT_TOKEN)')
  return { clientId: config.DISCORD_CLIENT_ID!, secret: config.DISCORD_CLIENT_SECRET!, botToken: config.DISCORD_BOT_TOKEN! }
}

export const redirectUri = () => `${config.PUBLIC_BASE_URL.replace(/\/+$/, '')}/api/discord/callback`

/** Discord's "add to server" screen. The code grant makes Discord tell us which server it was. */
export function authorizeUrl(state: string): string {
  const query = new URLSearchParams({
    client_id: app().clientId,
    scope: 'bot',
    permissions: BOT_PERMISSIONS,
    response_type: 'code',
    redirect_uri: redirectUri(),
    integration_type: '0',
    state,
  })
  return `${AUTHORIZE_URL}?${query}`
}

const basic = () => `Basic ${Buffer.from(`${app().clientId}:${app().secret}`).toString('base64')}`

/** Exchanges the code for the server the bot was added to, then drops the user token we don't need. */
export async function exchangeCode(code: string): Promise<{ id: string; name: string }> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { authorization: basic() },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri() }),
    signal: AbortSignal.timeout(15_000),
  })
  const body = (await response.json().catch(() => ({}))) as { access_token?: string; guild?: { id?: string; name?: string }; error_description?: string }
  if (!response.ok) throw new DiscordError(body.error_description ?? `Discord token request failed (${response.status})`, response.status)
  if (body.access_token) {
    await fetch(REVOKE_URL, { method: 'POST', headers: { authorization: basic() }, body: new URLSearchParams({ token: body.access_token }), signal: AbortSignal.timeout(10_000) }).catch(
      () => undefined,
    )
  }
  if (!body.guild?.id) throw new DiscordError('Discord didn’t say which server the bot joined. Turn on “Requires OAuth2 Code Grant” for the bot.')
  return { id: body.guild.id, name: (body.guild.name ?? 'Discord server').slice(0, 100) }
}

async function bot<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bot ${app().botToken}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  })
  if (response.status === 204) return undefined as T
  const data = (await response.json().catch(() => ({}))) as T & { message?: string }
  if (!response.ok) {
    // 403 and 404 mean the bot was removed or can't see the channel; say it in the streamer's terms.
    if (response.status === 403) throw new DiscordError('The bot isn’t allowed to post there. Give it Send Messages and View Channel in that channel.', 403)
    if (response.status === 404) throw new DiscordError('The bot can’t find that channel or server anymore. It may have been removed.', 404)
    throw new DiscordError(data.message ?? `Discord request failed (${response.status})`, response.status)
  }
  return data
}

export interface Channel {
  id: string
  name: string
}

/** Text channels in a server, in Discord's order. */
export async function listChannels(guildId: string): Promise<Channel[]> {
  const rows = await bot<{ id: string; name: string; type: number; position?: number }[]>('GET', `/guilds/${guildId}/channels`)
  return rows
    .filter((c) => POSTABLE_TYPES.includes(c.type))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((c) => ({ id: c.id, name: c.name }))
}

/** Escapes Discord markdown in text that came from Twitch, such as underscores in usernames. */
const plain = (text: string) => text.replace(/[\\*_~`|>[\]()]/g, (ch) => `\\${ch}`)

export async function post(channelId: string, content: string): Promise<void> {
  // No pings: names from chat can't turn into @everyone or role mentions.
  await bot('POST', `/channels/${channelId}/messages`, { content, allowed_mentions: { parse: [] } })
}

/** Sets the bot's nickname in one server; null goes back to its account name. */
export async function setNickname(guildId: string, name: string | null): Promise<void> {
  try {
    await bot('PATCH', `/guilds/${guildId}/members/@me`, { nick: name })
  } catch (err) {
    if (err instanceof DiscordError && err.status === 403) {
      throw new DiscordError('Your server doesn’t let the bot change its nickname. Give it the Change Nickname permission in Server Settings, then try again.', 403)
    }
    throw err
  }
}

export const clipMessage = (by: string, url: string) => `🎬 New clip, made by **${plain(by)}** in chat\n${url}`

const inflight = new Set<Promise<void>>()

/** Posts a new clip to the channel's Discord, if it has one. Never rejects; failures show on the dashboard. */
export function announceClip(tenantId: string, by: string, url: string): Promise<void> {
  const p = postClip(tenantId, by, url).catch((err) => log.error('Discord clip post crashed', { tenant_id: tenantId, event: 'discord.post_crashed', error: err }))
  inflight.add(p)
  void p.finally(() => inflight.delete(p))
  return p
}

/** Resolves once every clip post started so far has finished (for tests and shutdown). */
export const idle = () => Promise.all(inflight).then(() => undefined)

async function postClip(tenantId: string, by: string, url: string) {
  if (!configured()) return
  const d = schema.discordConnections
  const [c] = await db.select().from(d).where(eq(d.tenantId, tenantId))
  if (!c?.channelId) return
  try {
    await post(c.channelId, clipMessage(by, url))
    await db.update(d).set({ lastPostedAt: new Date(), lastError: null }).where(eq(d.tenantId, tenantId))
  } catch (err) {
    const message = err instanceof Error ? err.message.slice(0, 300) : 'Discord request failed'
    log.warn('Discord clip post failed', { tenant_id: tenantId, event: 'discord.post_failed', error: message })
    await db.update(d).set({ lastError: message }).where(eq(d.tenantId, tenantId))
  }
}

/** Takes the bot out of a server, unless another channel on this platform still posts there. */
export async function leaveIfUnused(guildId: string, tenantId: string): Promise<void> {
  const d = schema.discordConnections
  const [other] = await db.select({ t: d.tenantId }).from(d).where(and(eq(d.guildId, guildId), ne(d.tenantId, tenantId))).limit(1)
  if (other) return
  await bot('DELETE', `/users/@me/guilds/${guildId}`).catch((err) => log.warn('Discord leave failed', { event: 'discord.leave_failed', error: String(err) }))
}
