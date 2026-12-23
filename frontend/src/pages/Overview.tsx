import { ArrowRight, MessagesSquare } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { useLayout } from '../components/Layout'
import { LiveChatCard } from '../components/LiveChat'
import { Badge, Card, CardLink, Dot, EmptyState, Notice, PageHeader, Stat, cn } from '../components/ui'
import { api, friendlyError, isSetupError, fullTime, num, timeAgo, usd, usdExact, type UsageSummary } from '../lib/api'
import { useAuth, useTenantPath } from '../lib/auth'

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

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex h-10 items-center justify-between gap-3">
      <dt className="text-[13px] text-muted">{label}</dt>
      <dd className="flex items-center gap-2 text-[13px]">{children}</dd>
    </div>
  )
}

function Status({ tone, children }: { tone: 'good' | 'warn' | 'neutral'; children: ReactNode }) {
  return (
    <span className={cn('flex items-center gap-2', tone === 'neutral' ? 'text-muted' : tone === 'warn' ? 'text-amber-300' : 'text-text')}>
      <Dot tone={tone} />
      {children}
    </span>
  )
}

function TwitchRow({ label, c }: { label: string; c?: TwitchStatus['bot'] }) {
  return (
    <Row label={label}>
      {!c ? '–' : !c.connected ? <Status tone="neutral">Not connected</Status> : c.needs_reconnect ? <Status tone="warn">Reconnect needed</Status> : <Status tone="good">{c.login}</Status>}
    </Row>
  )
}

export default function Overview() {
  const path = useTenantPath()
  const { can } = useAuth()
  const canEdit = can('playground')
  const { hasKey } = useLayout()
  const [usage, setUsage] = useState<UsageSummary | null>(null)
  const [twitch, setTwitch] = useState<TwitchStatus | null>(null)
  const [recent, setRecent] = useState<RecentRequest[]>([])

  useEffect(() => {
    api<UsageSummary>('GET', path('/usage/summary')).then(setUsage)
    api<TwitchStatus>('GET', path('/twitch')).then(setTwitch)
    api<RecentRequest[]>('GET', path('/usage/requests?limit=6')).then(setRecent)
  }, [path])

  if (!usage) return null
  const pct = Number(usage.monthly_cap_usd) ? (Number(usage.month.cost_usd) / Number(usage.monthly_cap_usd)) * 100 : 0
  return (
    <>
      <PageHeader title="Overview" description="How your Stream Assistant is doing today. Every number comes from what the AI provider reported." />
      {usage.alerts_this_month.length > 0 && (
        <div className="mb-4">
          <Notice tone="warn">You’ve used {Math.max(...usage.alerts_this_month)}% or more of this month’s AI budget.</Notice>
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="AI requests today" value={num(usage.today.requests)} sub={usage.today.failed ? <span className="flex items-center gap-1.5"><Dot tone={hasKey === false ? 'warn' : 'bad'} />{num(usage.today.failed)} not answered</span> : 'No failures'} />
        <Stat label="Average response time" value={usage.today.avg_latency_ms != null ? `${(usage.today.avg_latency_ms / 1000).toFixed(1)} s` : '–'} sub={usage.today.avg_latency_ms != null ? 'Successful replies today' : 'No replies yet today'} />
        <Stat label="Spent today" value={usd(usage.today.cost_usd)} sub={usage.daily_cap_usd ? `Daily limit ${usd(usage.daily_cap_usd)}` : 'No daily limit'} />
        <Stat label="Left this month" value={usd(usage.remaining_month_usd)} sub={`${Math.round(pct)}% of ${usd(usage.monthly_cap_usd)} used`}>
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-line" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label="Monthly budget used">
            <div className={cn('h-full rounded-full', pct >= 90 ? 'bg-red-400' : pct >= 75 ? 'bg-amber-400' : 'bg-accent')} style={{ width: `${Math.max(Math.min(pct, 100), 1.5)}%` }} />
          </div>
        </Stat>
      </div>
      <LiveChatCard className="mt-6" />
      <div className="mt-6 grid gap-6 lg:grid-cols-5">
        <Card title="Connections" className="lg:col-span-2" actions={<CardLink to="/twitch">Manage</CardLink>}>
          <dl className="divide-y divide-line">
            <Row label="AI assistant">{hasKey === false ? <Status tone="warn">Needs an API key</Status> : <Status tone="good">Ready</Status>}</Row>
            <TwitchRow label="Twitch broadcaster" c={twitch?.broadcaster} />
            <TwitchRow label="Twitch chatbot" c={twitch?.bot} />
            <Row label="Voice and OBS"><span className="text-faint">Coming soon</span></Row>
          </dl>
        </Card>
        <Card title="Recent AI requests" className="lg:col-span-3" actions={recent.length > 0 && <CardLink to="/usage">View all</CardLink>}>
          {!recent.length ? (
            <EmptyState
              icon={MessagesSquare}
              title="No AI requests yet"
              action={canEdit && <Link to="/playground" className="inline-flex items-center gap-1.5 text-[13px] font-medium text-violet-300 hover:text-violet-200">Try the chat playground <ArrowRight size={14} /></Link>}
            >
              {canEdit ? 'Send a test message in the playground to see replies, timing, and cost here.' : 'Replies, timing, and cost will show up here once Stream Assistant starts replying.'}
            </EmptyState>
          ) : (
            <ul className="flex h-full flex-col divide-y divide-line">
              {recent.map((r) => (
                <li key={r.id} className="flex min-h-12 items-center gap-3 py-2.5">
                  <Dot tone={r.status === 'succeeded' ? 'good' : isSetupError(r.error) ? 'warn' : r.status === 'failed' ? 'bad' : 'warn'} />
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 text-[13px]">
                      <span className="font-medium">{r.status === 'succeeded' ? 'Reply sent' : isSetupError(r.error) ? 'Not sent' : r.status === 'failed' ? 'Failed' : 'In progress'}</span>
                      {r.is_simulated && <Badge>Playground</Badge>}
                    </p>
                    <p className="truncate text-xs text-muted">{r.error ? friendlyError(r.error) : r.model}</p>
                  </div>
                  <p className="text-right text-xs whitespace-nowrap text-muted tabular-nums">
                    {r.status === 'succeeded' && <span className="mr-3">{r.latency_ms != null && `${(r.latency_ms / 1000).toFixed(1)} s · `}{usdExact(r.cost_usd)}</span>}
                    <span title={fullTime(r.created_at)}>{timeAgo(r.created_at)}</span>
                  </p>
                </li>
              ))}
              <li className="flex flex-1 flex-col items-center justify-center gap-2 py-6 text-xs text-faint"><MessagesSquare size={16} />New requests appear here as your Stream Assistant replies.</li>
            </ul>
          )}
        </Card>
      </div>
    </>
  )
}
