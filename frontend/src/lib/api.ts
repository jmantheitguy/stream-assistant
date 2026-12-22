// Thin fetch wrapper. The session lives in an HttpOnly cookie; mutating requests
// also send the CSRF token the server returned at sign-in.

let csrfToken = ''

export function setCsrfToken(token: string) {
  csrfToken = token
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function describe(detail: unknown): string {
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail)) {
    return detail
      .map((d: { loc?: unknown[]; msg?: string }) => `${(d.loc ?? []).slice(1).join('.')}: ${d.msg}`)
      .join('; ')
  }
  return 'Request failed'
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (method !== 'GET') headers['X-CSRF-Token'] = csrfToken
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  })
  if (res.status === 204) return undefined as T
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, describe(data.detail))
  return data as T
}

/** Summary amounts: cents, with tiny non-zero amounts shown as "<$0.01". */
export function usd(value: string | number | null | undefined): string {
  if (value == null) return '–'
  const v = Number(value)
  if (v === 0) return '$0.00'
  if (v > 0 && v < 0.01) return '<$0.01'
  return `$${v.toFixed(2)}`
}

/** Exact per-request cost, up to six decimals without trailing zeros. */
export function usdExact(value: string | number | null | undefined): string {
  if (value == null) return '–'
  const v = Number(value)
  return v === 0 ? '$0' : `$${v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`
}

export function timeAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 45) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  if (s < 7 * 86400) return `${Math.round(s / 86400)} d ago`
  return new Date(iso).toLocaleDateString()
}

export const fullTime = (iso: string) => new Date(iso).toLocaleString()

export const num = (value: number | null | undefined) => (value == null ? '–' : value.toLocaleString())

export type Role = 'streamer' | 'manager' | 'moderator'

export const roleLabel: Record<Role, string> = { streamer: 'Owner', manager: 'Manager', moderator: 'Moderator' }

export interface Me {
  id: string
  email: string
  display_name: string
  is_platform_admin: boolean
  csrf_token: string
  twitch_linked_at: string | null
  memberships: { tenant_id: string; tenant_name: string; role: Role }[]
}

export interface ChatSettings {
  enabled: boolean
  reply_to_mentions: boolean
  random_reply_pct: number
  cooldown_seconds: number
  user_cooldown_seconds: number
  ignored_users: string[]
  mods_can_edit_stream: boolean
}

export interface StreamInfo {
  title: string
  category: string
  live: boolean
  started_at: string | null
  viewers: number | null
}

/** Live Twitch chat, from setup steps through running. */
export interface ChatStatus {
  state: 'unavailable' | 'needs_accounts' | 'needs_reconnect' | 'off' | 'connecting' | 'connected' | 'error'
  detail: string | null
  paused_until: string | null
  bot_login: string | null
  channel_login: string | null
  settings: ChatSettings
  stream: StreamInfo | null
  can_edit_stream: boolean
}

export interface ChatLine {
  id: string
  author: string
  text: string
  created_at: string
  from_assistant: boolean
  sent: boolean
  delivery_error: string | null
}

export interface RequestStats {
  id: string
  status: string
  provider: string
  model: string
  input_tokens: number
  cached_input_tokens: number
  cache_write_tokens: number
  output_tokens: number
  reasoning_tokens: number
  latency_ms: number | null
  cost_usd: string | null
  attempts: number
  error: string | null
}

export interface Totals {
  requests: number
  succeeded: number
  failed: number
  cost_usd: string
  simulated_cost_usd: string
  input_tokens: number
  cached_input_tokens: number
  cache_write_tokens: number
  output_tokens: number
  reasoning_tokens: number
  avg_latency_ms: number | null
}

export interface UsageSummary {
  today: Totals
  month: Totals
  monthly_cap_usd: string
  daily_cap_usd: string | null
  remaining_month_usd: string
  projected_month_usd: string
  alerts_this_month: number[]
  daily: {
    day: string
    requests: number
    cost_usd: string
    input_tokens: number
    output_tokens: number
    avg_latency_ms: number | null
    errors: number
  }[]
  by_type: { interaction_type: string; requests: number; cost_usd: string }[]
}

const PROVIDER_NAMES: Record<string, string> = { openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', groq: 'Groq', xai: 'xAI', openrouter: 'OpenRouter', ollama: 'Ollama' }

/** True when the error only means setup isn't finished, not that something broke. */
export const isSetupError = (raw: string | null | undefined) => !!raw && /No (API key|enabled provider)/i.test(raw)

/** Plain-language version of a backend error, for people who aren't engineers. */
export function friendlyError(raw: string | null | undefined): string {
  if (!raw) return 'No reply was sent.'
  if (/No (API key|enabled provider)/i.test(raw)) {
    const id = raw.match(/for (\w+)|tried (\w+)/)
    const name = PROVIDER_NAMES[(id?.[1] ?? id?.[2] ?? 'openai').toLowerCase()] ?? 'OpenAI'
    return `Add your ${name} key to get replies.`
  }
  if (/budget|limit/i.test(raw)) return raw
  if (/timed out|reach/i.test(raw)) return 'The AI service didn’t respond in time. Try again.'
  return raw
}
