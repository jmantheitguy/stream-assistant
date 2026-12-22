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

async function helix(path: string, token: string, body: unknown): Promise<any> {
  const res = await fetch(`${HELIX}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Client-Id': config.TWITCH_CLIENT_ID ?? '', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  const data: any = await res.json().catch(() => ({}))
  if (!res.ok) throw new HelixError(res.status, `Twitch ${path} responded ${res.status}: ${String(data.message ?? '').slice(0, 150)}`)
  return data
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
