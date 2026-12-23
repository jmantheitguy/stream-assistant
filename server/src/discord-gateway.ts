// Keeps the Discord bot shown as online, with a custom status saying how many streams it is
// active in. Discord only shows a bot as online while it holds a Gateway connection. Docs: https://docs.discord.com/developers/events/gateway
//
// The bot asks for no events (intents 0), so Discord sends only the hello, heartbeat acks, and
// READY. A heartbeat that goes unacknowledged means the connection is dead: close and reconnect
// with a fresh identify. Close codes that retrying cannot fix, such as a bad token, stop it.

import { log } from './log'

export const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json'

/** The custom status text, such as "Active in 3 streams". */
export const statusText = (streams: number) => `Active in ${streams} stream${streams === 1 ? '' : 's'}`

/** Exposed so tests can shorten waits. */
export const gatewayTiming = { firstBackoffMs: 1_000, maxBackoffMs: 60_000 }

// Authentication failed, sharding problems, and invalid or disallowed intents.
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014])

export class DiscordPresence {
  private ws: WebSocket | null = null
  private stopped = false
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private backoffMs = gatewayTiming.firstBackoffMs
  private status = statusText(0)
  private ready = false

  constructor(
    private token: string,
    private url = GATEWAY_URL,
  ) {}

  start() {
    this.connect()
  }

  /** Changes the status; sent at once when connected, otherwise with the next identify. */
  setStatus(text: string) {
    if (text === this.status) return
    this.status = text
    if (this.ready && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ op: 3, d: this.presence() }))
  }

  private presence() {
    return { since: null, activities: [{ name: 'Custom Status', type: 4, state: this.status }], status: 'online', afk: false }
  }

  stop() {
    this.stopped = true
    this.clearTimers()
    this.ws?.close(1000)
    this.ws = null
  }

  private clearTimers() {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer)
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.heartbeatTimer = this.retryTimer = null
  }

  private connect() {
    if (this.stopped) return
    const ws = new WebSocket(this.url)
    this.ws = ws
    let seq: number | null = null
    let acked = true
    const send = (payload: unknown) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(payload))
    const heartbeat = () => send({ op: 1, d: seq })

    const beat = (intervalMs: number) => {
      if (!acked) {
        log.warn('Discord heartbeat not acknowledged; reconnecting', { event: 'discord.heartbeat_missed' })
        ws.close(4000)
        return
      }
      acked = false
      heartbeat()
      this.heartbeatTimer = setTimeout(() => beat(intervalMs), intervalMs)
    }

    ws.onmessage = (ev) => {
      let msg: { op: number; d: any; s: number | null; t: string | null }
      try {
        msg = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (msg.s != null) seq = msg.s
      switch (msg.op) {
        case 10: {
          // Hello. The first heartbeat waits a random part of the interval, as Discord asks.
          const intervalMs = msg.d.heartbeat_interval as number
          this.heartbeatTimer = setTimeout(() => beat(intervalMs), Math.random() * intervalMs)
          send({
            op: 2,
            d: {
              token: this.token,
              intents: 0,
              properties: { os: 'linux', browser: 'stream-assistant', device: 'stream-assistant' },
              presence: this.presence(),
            },
          })
          return
        }
        case 11:
          acked = true
          return
        case 1:
          heartbeat()
          return
        case 0:
          if (msg.t === 'READY') {
            this.ready = true
            this.backoffMs = gatewayTiming.firstBackoffMs
            log.info('Discord bot online', { event: 'discord.online' })
          }
          return
        case 7: // Reconnect requested
        case 9: // Invalid session: identify again on a new connection
          ws.close(4000)
          return
      }
    }

    ws.onclose = (ev) => {
      if (ws !== this.ws) return
      this.ws = null
      this.ready = false
      this.clearTimers()
      if (this.stopped) return
      if (FATAL_CLOSE_CODES.has(ev.code)) {
        log.error('Discord refused the bot connection; it stays offline until the settings are fixed', { event: 'discord.gateway_refused', code: ev.code, reason: ev.reason })
        this.stopped = true
        return
      }
      this.retryTimer = setTimeout(() => this.connect(), this.backoffMs)
      this.backoffMs = Math.min(this.backoffMs * 2, gatewayTiming.maxBackoffMs)
    }
  }
}
