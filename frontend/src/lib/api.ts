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

export const usd = (value: string | number | null | undefined, digits = 4) =>
  value == null ? '–' : `$${Number(value).toFixed(digits)}`

export const num = (value: number | null | undefined) => (value == null ? '–' : value.toLocaleString())

export type Role = 'streamer' | 'moderator'

export interface Me {
  id: string
  email: string
  display_name: string
  is_platform_admin: boolean
  csrf_token: string
  memberships: { tenant_id: string; tenant_name: string; role: Role }[]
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
