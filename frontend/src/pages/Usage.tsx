import { BarChart3 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { Badge, Card, Dot, EmptyState, PageHeader, Stat } from '../components/ui'
import { api, friendlyError, isSetupError, fullTime, num, timeAgo, usd, usdExact, type UsageSummary } from '../lib/api'
import { useTenantPath } from '../lib/auth'

interface RequestRow {
  id: string
  created_at: string
  interaction_type: string
  is_simulated: boolean
  status: string
  model: string
  input_tokens: number
  cached_input_tokens: number
  output_tokens: number
  reasoning_tokens: number
  latency_ms: number | null
  cost_usd: string | null
  reserved_usd: string
  error: string | null
}

const typeLabel: Record<string, string> = { chat_reply: 'Chat reply' }

function last30Days(): string[] {
  const out: string[] = []
  const now = new Date()
  for (let i = 29; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i))
    out.push(d.toISOString().slice(0, 10))
  }
  return out
}

function CostChart({ daily }: { daily: UsageSummary['daily'] }) {
  const byDay = new Map(daily.map((d) => [d.day, d]))
  const days = last30Days()
  const values = days.map((d) => Number(byDay.get(d)?.cost_usd ?? 0))
  const max = Math.max(...values)
  const top = max > 0 ? max * 1.15 : 0.01
  const label = (d: string) => new Date(d + 'T00:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
  return (
    <div>
      <div className={`relative flex gap-3 ${max > 0 ? 'h-44' : 'h-28'}`}>
        <div className="flex w-12 flex-col justify-between text-right text-[11px] text-faint tabular-nums">
          <span>{max > 0 ? `$${top.toFixed(top < 1 ? 3 : 2)}` : ''}</span>
          <span>{max > 0 ? `$${(top / 2).toFixed(top < 1 ? 3 : 2)}` : ''}</span>
          <span>$0</span>
        </div>
        <div className="relative flex-1">
          {(max > 0 ? [0, 50, 100] : [100]).map((p) => (
            <div key={p} className="absolute inset-x-0 border-t border-dashed border-line" style={{ top: `${p}%` }} />
          ))}
          <div className="absolute inset-0 flex items-end gap-[3px]" role="img" aria-label="Daily AI cost for the last 30 days">
            {days.map((d, i) => (
              <div key={d} className="group relative flex h-full flex-1 items-end">
                <div className="w-full rounded-t-sm bg-accent/70 group-hover:bg-accent" style={{ height: values[i] ? `${Math.max((values[i] / top) * 100, 2)}%` : 0 }} />
                <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 rounded-md border border-line-strong bg-panel-2 px-2 py-1 text-xs whitespace-nowrap shadow-lg group-hover:block">
                  {label(d)} · {usd(values[i])} · {byDay.get(d)?.requests ?? 0} requests
                </div>
              </div>
            ))}
          </div>
          {max === 0 && (
            <div className="absolute inset-0 grid place-items-center">
              <p className="flex items-center gap-2 rounded-md bg-panel px-3 py-1 text-[13px] text-muted">
                <BarChart3 size={14} /> No spending in the last 30 days ·{' '}
                <Link to="/playground" className="text-violet-300 hover:text-violet-200">Try the playground</Link>
              </p>
            </div>
          )}
        </div>
      </div>
      <div className="mt-2 ml-15 flex justify-between text-[11px] text-faint">
        <span>{label(days[0])}</span>
        <span>{label(days[15])}</span>
        <span>Today</span>
      </div>
    </div>
  )
}

export default function Usage() {
  const path = useTenantPath()
  const [summary, setSummary] = useState<UsageSummary | null>(null)
  const [rows, setRows] = useState<RequestRow[]>([])

  useEffect(() => {
    api<UsageSummary>('GET', path('/usage/summary')).then(setSummary)
    api<RequestRow[]>('GET', path('/usage/requests?limit=100')).then(setRows)
  }, [path])

  if (!summary) return null
  const m = summary.month
  const avgIn = m.succeeded ? Math.round(m.input_tokens / m.succeeded) : null
  const avgOut = m.succeeded ? Math.round(m.output_tokens / m.succeeded) : null
  return (
    <>
      <PageHeader title="Usage & costs" description="Token counts as the AI provider reported them, priced with each model’s published rates." />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Spent this month" value={usd(m.cost_usd)} sub={`${usd(m.simulated_cost_usd)} from the playground`} />
        <Stat label="Projected for the month" value={usd(summary.projected_month_usd)} sub={`Limit ${usd(summary.monthly_cap_usd)}`} />
        <Stat label="Requests this month" value={num(m.requests)} sub={m.failed ? <span className="flex items-center gap-1.5"><Dot tone="warn" />{num(m.failed)} not answered</span> : 'No failures'} />
        <Stat label="Avg tokens per reply" value={avgIn != null ? `${num(avgIn)} / ${num(avgOut)}` : '–'} sub="Input / output" />
      </div>
      <Card title="Daily cost" description="Last 30 days" className="mt-6">
        <CostChart daily={summary.daily} />
        <dl className="mt-5 grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-line bg-line sm:grid-cols-5">
          {[
            ['Input tokens', m.input_tokens],
            ['Read from cache', m.cached_input_tokens],
            ['Written to cache', m.cache_write_tokens],
            ['Output tokens', m.output_tokens],
            ['Reasoning tokens', m.reasoning_tokens],
          ].map(([label, value]) => (
            <div key={label} className="bg-panel px-4 py-3">
              <dt className="text-xs text-muted">{label}</dt>
              <dd className="mt-0.5 text-sm font-medium tabular-nums">{num(value as number)}</dd>
            </div>
          ))}
        </dl>
      </Card>
      <Card title="Requests" className="mt-6" bodyClassName="px-0 pb-1">
        {!rows.length ? (
          <EmptyState icon={BarChart3} title="No requests yet" action={<Link to="/playground" className="text-[13px] font-medium text-violet-300 hover:text-violet-200">Open the chat playground</Link>}>
            Each AI request appears here with its tokens, response time, and cost.
          </EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px] tabular-nums">
              <thead className="text-xs text-muted">
                <tr className="border-y border-line bg-panel-2/40">
                  <th className="px-5 py-2.5 font-medium">When</th>
                  <th className="px-3 py-2.5 font-medium">Request</th>
                  <th className="px-3 py-2.5 font-medium">Model</th>
                  <th className="px-3 py-2.5 text-right font-medium">Input</th>
                  <th className="px-3 py-2.5 text-right font-medium">Output</th>
                  <th className="px-3 py-2.5 text-right font-medium">Time</th>
                  <th className="px-5 py-2.5 text-right font-medium">Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((r) => (
                  <tr key={r.id} className="h-12 hover:bg-panel-2/40">
                    <td className="px-5 whitespace-nowrap text-muted" title={fullTime(r.created_at)}>{timeAgo(r.created_at)}</td>
                    <td className="px-3">
                      <div className="flex items-center gap-2 whitespace-nowrap">
                        <Dot tone={r.status === 'succeeded' ? 'good' : isSetupError(r.error) ? 'warn' : r.status === 'failed' ? 'bad' : 'warn'} />
                        {typeLabel[r.interaction_type] ?? r.interaction_type}
                        {r.is_simulated && <Badge>Playground</Badge>}
                      </div>
                      {r.error && <p className={`mt-0.5 max-w-xs truncate pl-3.5 text-xs ${isSetupError(r.error) ? 'text-amber-300' : 'text-red-300'}`} title={r.error}>{friendlyError(r.error)}</p>}
                    </td>
                    <td className="px-3 whitespace-nowrap text-muted">{r.model}</td>
                    <td className="px-3 text-right">{num(r.input_tokens)}{r.cached_input_tokens > 0 && <span className="text-faint"> ({num(r.cached_input_tokens)} cached)</span>}</td>
                    <td className="px-3 text-right">{num(r.output_tokens)}</td>
                    <td className="px-3 text-right text-muted">{r.latency_ms != null && r.status === 'succeeded' ? `${(r.latency_ms / 1000).toFixed(1)} s` : '–'}</td>
                    <td className="px-5 text-right">{r.status === 'reserved' ? `≤ ${usdExact(r.reserved_usd)}` : usdExact(r.cost_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  )
}
