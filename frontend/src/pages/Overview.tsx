import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { Badge, Card, Notice, PageHeader, Stat } from '../components/ui'
import { api, num, usd, type UsageSummary } from '../lib/api'
import { useTenantPath } from '../lib/auth'

interface TwitchStatus {
  configured: boolean
  broadcaster: { connected: boolean; login: string | null; needs_reconnect: boolean }
  bot: { connected: boolean; login: string | null; needs_reconnect: boolean }
}

interface RecentRequest {
  id: string
  created_at: string
  is_simulated: boolean
  status: string
  model: string
  cost_usd: string | null
  latency_ms: number | null
  error: string | null
}

function ConnectionBadge({ c }: { c: TwitchStatus['bot'] }) {
  if (!c.connected) return <Badge>Not connected</Badge>
  if (c.needs_reconnect) return <Badge tone="warn">Reconnect needed</Badge>
  return <Badge tone="good">{c.login}</Badge>
}

export default function Overview() {
  const path = useTenantPath()
  const [usage, setUsage] = useState<UsageSummary | null>(null)
  const [twitch, setTwitch] = useState<TwitchStatus | null>(null)
  const [recent, setRecent] = useState<RecentRequest[]>([])

  useEffect(() => {
    api<UsageSummary>('GET', path('/usage/summary')).then(setUsage)
    api<TwitchStatus>('GET', path('/twitch')).then(setTwitch)
    api<RecentRequest[]>('GET', path('/usage/requests?limit=8')).then(setRecent)
  }, [path])

  if (!usage) return null
  const pct = Number(usage.monthly_cap_usd) ? (Number(usage.month.cost_usd) / Number(usage.monthly_cap_usd)) * 100 : 0
  return (
    <>
      <PageHeader title="Overview" description="All figures come from token counts the AI provider reported. Nothing here is sample data." />
      {usage.alerts_this_month.length > 0 && (
        <div className="mb-4">
          <Notice tone="warn">You have used {Math.max(...usage.alerts_this_month)}% or more of this month’s AI budget.</Notice>
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="AI requests today" value={num(usage.today.requests)} sub={`${num(usage.today.failed)} failed`} />
        <Stat label="Avg latency today" value={usage.today.avg_latency_ms != null ? `${num(usage.today.avg_latency_ms)} ms` : '–'} />
        <Stat label="Cost today" value={usd(usage.today.cost_usd)} sub={usage.daily_cap_usd ? `of ${usd(usage.daily_cap_usd, 2)} daily cap` : 'No daily cap'} />
        <Stat label="Remaining this month" value={usd(usage.remaining_month_usd, 2)} sub={`${usd(usage.month.cost_usd)} of ${usd(usage.monthly_cap_usd, 2)} used`} />
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-panel-2" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label="Monthly budget used">
        <div className={pct >= 90 ? 'h-full bg-red-500' : pct >= 75 ? 'h-full bg-amber-500' : 'h-full bg-accent'} style={{ width: `${Math.min(pct, 100)}%` }} />
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card title="Connections" className="lg:col-span-1">
          <dl className="space-y-3 text-sm">
            <div className="flex items-center justify-between">
              <dt className="text-muted">Assistant</dt>
              <dd><Badge tone="good">Running</Badge></dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-muted">Twitch broadcaster</dt>
              <dd>{twitch ? <ConnectionBadge c={twitch.broadcaster} /> : '–'}</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-muted">Twitch chatbot</dt>
              <dd>{twitch ? <ConnectionBadge c={twitch.bot} /> : '–'}</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-muted">Desktop companion</dt>
              <dd><Badge>Phase 4</Badge></dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-muted">OBS</dt>
              <dd><Badge>Phase 6</Badge></dd>
            </div>
          </dl>
          <Link to="/twitch" className="mt-4 inline-block text-sm text-violet-300 hover:underline">Manage Twitch accounts</Link>
        </Card>
        <Card title="Recent AI requests" className="lg:col-span-2" actions={<Link to="/usage" className="text-sm text-violet-300 hover:underline">All usage</Link>}>
          {!recent.length ? (
            <p className="text-sm text-muted">No AI requests yet. Try the <Link to="/playground" className="text-violet-300 hover:underline">chat playground</Link>.</p>
          ) : (
            <ul className="divide-y divide-line text-sm">
              {recent.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <span className="w-36 text-muted tabular-nums">{new Date(r.created_at).toLocaleString()}</span>
                  <Badge tone={r.status === 'succeeded' ? 'good' : r.status === 'failed' ? 'bad' : 'warn'}>{r.status}</Badge>
                  {r.is_simulated && <Badge tone="accent">playground</Badge>}
                  <span className="text-muted">{r.model}</span>
                  <span className="ml-auto tabular-nums">{r.latency_ms != null ? `${num(r.latency_ms)} ms · ` : ''}{usd(r.cost_usd, 6)}</span>
                  {r.error && <span className="w-full truncate text-xs text-red-400">{r.error}</span>}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  )
}
