// Twitch Helix calls the chatbot makes with the bot account's user token.
// Docs: https://dev.twitch.tv/docs/api/reference/#send-chat-message
//       https://dev.twitch.tv/docs/eventsub/handling-websocket-events/

import { config } from '../config'

export const HELIX = 'https://api.twitch.tv/helix'

export class HelixError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

async function helix(path: string, token: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<any> {
  const res = await fetch(`${HELIX}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Client-Id': config.TWITCH_CLIENT_ID ?? '', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  const data: any = res.status === 204 ? {} : await res.json().catch(() => ({}))
  if (!res.ok) throw new HelixError(res.status, `Twitch ${path.split('?')[0]} responded ${res.status}: ${String(data.message ?? '').slice(0, 150)}`)
  return data
}

export interface StreamInfo {
  title: string
  category: string
  live: boolean
  started_at: string | null
  viewers: number | null
}

/** The channel's title and category, and whether it is live. */
export async function getStreamInfo(token: string, broadcasterId: string): Promise<StreamInfo> {
  const id = encodeURIComponent(broadcasterId)
  const [channel, streams] = await Promise.all([helix(`/channels?broadcaster_id=${id}`, token), helix(`/streams?user_id=${id}&type=live`, token)])
  const c = channel.data?.[0] ?? {}
  const live = streams.data?.[0]
  return {
    title: String(c.title ?? ''),
    category: String(c.game_name ?? ''),
    live: !!live,
    started_at: live?.started_at ?? null,
    viewers: live ? Number(live.viewer_count) : null,
  }
}

/** Finds a category by name: an exact match first, otherwise Twitch's best search result. */
export async function findCategory(token: string, name: string): Promise<{ id: string; name: string } | null> {
  const exact = await helix(`/games?name=${encodeURIComponent(name)}`, token)
  const hit = exact.data?.[0] ?? (await helix(`/search/categories?first=1&query=${encodeURIComponent(name)}`, token)).data?.[0]
  return hit ? { id: String(hit.id), name: String(hit.name) } : null
}

/** Changes the title or category. Needs the broadcaster's token with channel:manage:broadcast. */
export async function updateChannel(token: string, broadcasterId: string, change: { title?: string; game_id?: string }): Promise<void> {
  await helix(`/channels?broadcaster_id=${encodeURIComponent(broadcasterId)}`, token, change, 'PATCH')
}

/** A channel by its login, with what it last streamed, or null when there is no such channel. */
export async function findChannel(token: string, login: string): Promise<{ id: string; login: string; name: string; game: string } | null> {
  const user = (await helix(`/users?login=${encodeURIComponent(login)}`, token)).data?.[0]
  if (!user) return null
  const channel = (await helix(`/channels?broadcaster_id=${encodeURIComponent(user.id)}`, token)).data?.[0]
  return { id: String(user.id), login: String(user.login), name: String(user.display_name || user.login), game: String(channel?.game_name ?? '') }
}

/**
 * Twitch's own shoutout, the card viewers can follow from. The broadcaster must be live, and
 * Twitch allows one every 2 minutes and the same channel once an hour. Needs moderator:manage:shoutouts.
 */
export async function sendShoutout(token: string, broadcasterId: string, toId: string): Promise<void> {
  const q = new URLSearchParams({ from_broadcaster_id: broadcasterId, to_broadcaster_id: toId, moderator_id: broadcasterId })
  await helix(`/chat/shoutouts?${q}`, token, undefined, 'POST')
}

/** Raids into this channel. Needs no permission, so the bot's token can subscribe. */
export async function subscribeToRaids(token: string, sessionId: string, broadcasterId: string): Promise<void> {
  await helix('/eventsub/subscriptions', token, {
    type: 'channel.raid',
    version: '1',
    condition: { to_broadcaster_user_id: broadcasterId },
    transport: { method: 'websocket', session_id: sessionId },
  })
}

/** Subscribes a WebSocket session to the bot's view of one channel's chat. */
export async function subscribeToChat(token: string, sessionId: string, broadcasterId: string, botId: string): Promise<void> {
  await helix('/eventsub/subscriptions', token, {
    type: 'channel.chat.message',
    version: '1',
    condition: { broadcaster_user_id: broadcasterId, user_id: botId },
    transport: { method: 'websocket', session_id: sessionId },
  })
}

export type SendResult = { sent: true; messageId: string } | { sent: false; reason: string }

/** Posts as the bot. Twitch can accept the request and still drop the message, so check `sent`. */
export async function sendChatMessage(token: string, broadcasterId: string, botId: string, message: string, replyTo?: string): Promise<SendResult> {
  const data = await helix('/chat/messages', token, {
    broadcaster_id: broadcasterId,
    sender_id: botId,
    message,
    ...(replyTo ? { reply_parent_message_id: replyTo } : {}),
  })
  const result = data.data?.[0]
  if (result?.is_sent) return { sent: true, messageId: String(result.message_id) }
  return { sent: false, reason: String(result?.drop_reason?.message ?? result?.drop_reason?.code ?? 'Twitch did not post the message').slice(0, 200) }
}

/**
 * Starts a clip of the live stream and returns its ID. Twitch makes the clip in the
 * background, so it is not real until getClip finds it. Needs clips:edit.
 */
export async function createClip(token: string, broadcasterId: string): Promise<string> {
  const data = await helix(`/clips?broadcaster_id=${encodeURIComponent(broadcasterId)}`, token, undefined, 'POST')
  const id = data.data?.[0]?.id
  if (!id) throw new HelixError(502, 'Twitch did not return a clip ID')
  return String(id)
}

/** The clip's public URL once Twitch has finished it, or null while it does not exist. */
export async function getClip(token: string, clipId: string): Promise<string | null> {
  const data = await helix(`/clips?id=${encodeURIComponent(clipId)}`, token)
  const clip = data.data?.[0]
  return clip ? String(clip.url ?? `https://clips.twitch.tv/${clipId}`) : null
}
