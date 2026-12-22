// One EventSub WebSocket session. Docs: https://dev.twitch.tv/docs/eventsub/handling-websocket-events/
//
// Twitch sends a welcome with a session ID, which must be subscribed to within 10 seconds.
// After that it sends notifications and keepalives; silence past the keepalive timeout means
// the connection is dead. A session_reconnect names a new URL: subscriptions move with the
// session, so the new socket needs no new subscriptions, and the old one closes after the
// new welcome arrives.

import { log } from '../log'

export const EVENTSUB_URL = 'wss://eventsub.wss.twitch.tv/ws'

export interface Metadata {
  message_id: string
  message_type: 'session_welcome' | 'session_keepalive' | 'notification' | 'session_reconnect' | 'revocation'
  message_timestamp: string
  subscription_type?: string
}

export type SocketState = 'connecting' | 'connected' | 'error'

export interface SocketHandlers {
  /** Creates subscriptions for a new session. A throw closes the socket and retries later. */
  onWelcome: (sessionId: string) => Promise<void>
  onNotification: (metadata: Metadata, payload: any) => void
  onState: (state: SocketState, detail?: string) => void
}

/** Exposed so tests can shorten waits. */
export const eventsubTiming = { maxBackoffMs: 60_000, firstBackoffMs: 1_000, keepaliveGraceMs: 5_000 }

export class EventSubSocket {
  private ws: WebSocket | null = null
  private stopped = false
  private keepaliveTimer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private keepaliveMs = 15_000
  private backoffMs = eventsubTiming.firstBackoffMs
  // Twitch may deliver a notification twice; remember recent message IDs.
  private seen = new Set<string>()
  // An error stays shown through retries until a connection succeeds.
  private hasError = false

  constructor(
    private handlers: SocketHandlers,
    private url = EVENTSUB_URL,
  ) {}

  start() {
    this.connect(this.url, false)
  }

  stop() {
    this.stopped = true
    this.clearTimers()
    this.ws?.close(1000)
    this.ws = null
  }

  private clearTimers() {
    if (this.keepaliveTimer) clearTimeout(this.keepaliveTimer)
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.keepaliveTimer = this.retryTimer = null
  }

  private armKeepalive() {
    if (this.keepaliveTimer) clearTimeout(this.keepaliveTimer)
    this.keepaliveTimer = setTimeout(() => {
      log.warn('EventSub keepalive missed; reconnecting', { event: 'eventsub.keepalive_missed' })
      this.ws?.close()
    }, this.keepaliveMs + eventsubTiming.keepaliveGraceMs)
  }

  private connect(url: string, isReconnect: boolean) {
    if (this.stopped) return
    if (!isReconnect && !this.hasError) this.handlers.onState('connecting')
    const ws = new WebSocket(url)
    // Set when this side closes after reporting an error, so the error stays visible.
    let failed = false

    ws.onmessage = (ev) => {
      let msg: { metadata: Metadata; payload: any }
      try {
        msg = JSON.parse(String(ev.data))
      } catch {
        return
      }
      const { metadata, payload } = msg
      if (ws !== this.ws && metadata.message_type !== 'session_welcome') return
      switch (metadata.message_type) {
        case 'session_welcome': {
          const previous = this.ws
          this.ws = ws
          this.keepaliveMs = (payload.session.keepalive_timeout_seconds ?? 10) * 1000
          this.armKeepalive()
          if (isReconnect && previous && previous !== ws) {
            previous.close(1000)
            this.hasError = false
            this.handlers.onState('connected')
            this.backoffMs = eventsubTiming.firstBackoffMs
            return
          }
          this.handlers
            .onWelcome(payload.session.id)
            .then(() => {
              if (ws !== this.ws) return
              this.backoffMs = eventsubTiming.firstBackoffMs
              this.hasError = false
              this.handlers.onState('connected')
            })
            .catch((err: Error) => {
              failed = this.hasError = true
              this.handlers.onState('error', err.message)
              ws.close()
            })
          return
        }
        case 'session_keepalive':
          this.armKeepalive()
          return
        case 'notification':
          this.armKeepalive()
          if (this.seen.has(metadata.message_id)) return
          this.seen.add(metadata.message_id)
          if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value!)
          this.handlers.onNotification(metadata, payload)
          return
        case 'session_reconnect':
          this.connect(payload.session.reconnect_url, true)
          return
        case 'revocation':
          failed = this.hasError = true
          this.handlers.onState('error', `Twitch revoked the chat subscription (${payload.subscription?.status ?? 'unknown'})`)
          ws.close()
          return
      }
    }

    ws.onclose = (ev) => {
      // Only the current socket reconnects. A replaced socket, or a reconnect target that
      // failed before its welcome (the old socket still serves), closing is expected.
      if (this.stopped || ws !== this.ws) return
      this.ws = null
      this.clearTimers()
      if (!failed && !this.hasError) this.handlers.onState('connecting', `Connection closed (${ev.code})`)
      this.retryTimer = setTimeout(() => this.connect(this.url, false), this.backoffMs)
      this.backoffMs = Math.min(this.backoffMs * 2, eventsubTiming.maxBackoffMs)
    }

    if (!isReconnect) this.ws = ws
  }
}
