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

/** Dashboard areas a delegate can be allowed to change. Mirrors server/src/permissions.ts. */
export const PERMISSIONS = ['personality', 'ai_budget', 'playground', 'live_chat', 'activity', 'api_keys', 'twitch', 'discord'] as const
export type Permission = (typeof PERMISSIONS)[number]

export const permissionLabel: Record<Permission, { name: string; help: string }> = {
  personality: { name: 'Personality', help: 'Change how Stream Assistant talks' },
  ai_budget: { name: 'AI & budget', help: 'Pick models and set spending limits' },
  playground: { name: 'Chat playground', help: 'Send test messages' },
  live_chat: { name: 'Live chat', help: 'Turn replies on, pause them, and set command rules' },
  activity: { name: 'Activity log', help: 'See who changed what' },
  api_keys: { name: 'API keys', help: 'Add and remove AI provider keys' },
  twitch: { name: 'Twitch', help: 'Connect and disconnect Twitch accounts' },
  discord: { name: 'Discord', help: 'Choose where new clips are posted' },
}

/** Starting points on the Team page. Mirrors PRESETS on the server. */
export const PRESETS: Record<'manager' | 'moderator', Permission[]> = {
  manager: ['personality', 'ai_budget', 'playground', 'live_chat', 'activity'],
  moderator: [],
}

export interface Me {
  id: string
  email: string
  display_name: string
  is_platform_admin: boolean
  csrf_token: string
  twitch_linked_at: string | null
  /** permissions: what this account may change; owners get all. team_role: custom role name. */
  memberships: { tenant_id: string; tenant_name: string; role: Role; permissions: Permission[]; team_role: string | null }[]
  /** Platform admins only: every other channel on this server. */
  admin_channels: { tenant_id: string; tenant_name: string }[]
}

export interface ChatSettings {
  enabled: boolean
  reply_to_mentions: boolean
  reply_to_shared_chat: boolean
  shoutouts_enabled: boolean
  auto_shoutout_raids: boolean
  random_reply_pct: number
  cooldown_seconds: number
  user_cooldown_seconds: number
  ignored_users: string[]
  access: ChatAccess
}

/** Twitch audiences, narrowest first. Each includes the narrower ones. */
export const LEVELS = ['broadcaster', 'moderator', 'vip', 'subscriber', 'everyone'] as const
export type Level = (typeof LEVELS)[number]
export const COMMANDS = ['replies', 'title', 'category', 'clip', 'shoutout', 'vts'] as const
export type Command = (typeof COMMANDS)[number]
export interface ChatRule {
  level: Level
  roles: string[]
}
export interface ChatAccess {
  groups: { id: string; name: string; rule: ChatRule }[]
  commands: Record<Command, { group: string | null; rule: ChatRule }>
}

export interface TeamRole {
  id: string
  name: string
  permissions: Permission[]
  twitch_logins: string[]
  members: number
}

export interface DiscordStatus {
  configured: boolean
  connected: boolean
  guild_name: string | null
  channel_id: string | null
  channel_name: string | null
  bot_name: string | null
  last_posted_at: string | null
  problem: string | null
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
  roles: { id: string; name: string }[]
  stream: StreamInfo | null
  can_edit_stream: boolean
  /** Whether the channel account allows Twitch's shoutout card. */
  can_shoutout: boolean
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
