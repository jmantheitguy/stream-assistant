import { useEffect, useState } from 'react'
import { Badge, Card, PageHeader, Stat } from '../components/ui'
import { api, num, usd, type UsageSummary } from '../lib/api'
import { useTenantPath } from '../lib/auth'

interface RequestRow {
  id: string
  created_at: string
  interaction_type: string
  priority: string
  is_simulated: boolean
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
  reserved_usd: string
  attempts: number
  error: string | null
}

function CostChart({ daily }: { daily: UsageSummary['daily'] }) {
  if (!daily.length) return <p className="text-sm text-muted">No usage in the last 30 days.</p>
  const max = Math.max(...daily.map((d) => Number(d.cost_usd)), 0.000001)
  return (
    <div className="flex h-40 items-end gap-1" role="img" aria-label="Daily AI cost for the last 30 days">
      {daily.map((d) => (
        <div key={d.day} className="group relative flex-1">
          <div className="rounded-t bg-accent/80 group-hover:bg-accent" style={{ height: `${Math.max((Number(d.cost_usd) / max) * 150, 2)}px` }} />
          <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 rounded border border-line bg-panel-2 px-2 py-1 text-xs whitespace-nowrap group-hover:block">
            {d.day}: {usd(d.cost_usd)} · {d.requests} requests
          </div>
        </div>
      ))}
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
  const avgIn = m.requests ? Math.round(m.input_tokens / m.requests) : null
  const avgOut = m.requests ? Math.round(m.output_tokens / m.requests) : null
  return (
    <>
      <PageHeader title="Usage & costs" description="Token counts are what the provider reported for each request. Costs use the stored model prices." />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Cost this month" value={usd(m.cost_usd)} sub={`${usd(m.simulated_cost_usd)} from the playground`} />
        <Stat label="Projected month" value={usd(summary.projected_month_usd, 2)} sub={`Cap ${usd(summary.monthly_cap_usd, 2)}`} />
        <Stat label="Requests this month" value={num(m.requests)} sub={`${num(m.failed)} failed`} />
        <Stat label="Avg tokens / request" value={avgIn != null ? `${num(avgIn)} / ${num(avgOut)}` : '–'} sub="input / output" />
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card title="Daily cost, last 30 days" className="lg:col-span-2">
          <CostChart daily={summary.daily} />
        </Card>
        <Card title="Tokens this month">
          <dl className="space-y-2 text-sm tabular-nums">
            {[
              ['Input', m.input_tokens],
              ['…of which cached', m.cached_input_tokens],
              ['…of which cache writes', m.cache_write_tokens],
              ['Output', m.output_tokens],
              ['…of which reasoning', m.reasoning_tokens],
            ].map(([label, value]) => (
              <div key={label as string} className="flex justify-between">
                <dt className="text-muted">{label}</dt>
                <dd>{num(value as number)}</dd>
              </div>
            ))}
          </dl>
        </Card>
      </div>
      <Card title="Requests" className="mt-6">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm tabular-nums">
            <thead className="text-xs text-muted">
              <tr className="border-b border-line">
                <th className="py-2 pr-3 font-medium">Time</th>
                <th className="py-2 pr-3 font-medium">Type</th>
                <th className="py-2 pr-3 font-medium">Status</th>
                <th className="py-2 pr-3 font-medium">Model</th>
                <th className="py-2 pr-3 text-right font-medium">In (cached)</th>
                <th className="py-2 pr-3 text-right font-medium">Out (reasoning)</th>
                <th className="py-2 pr-3 text-right font-medium">Latency</th>
                <th className="py-2 text-right font-medium">Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r) => (
                <tr key={r.id} title={r.error ?? undefined}>
                  <td className="py-2 pr-3 text-muted">{new Date(r.created_at).toLocaleString()}</td>
                  <td className="py-2 pr-3">
                    {r.interaction_type} {r.is_simulated && <Badge tone="accent">playground</Badge>}
                  </td>
                  <td className="py-2 pr-3">
                    <Badge tone={r.status === 'succeeded' ? 'good' : r.status === 'failed' ? 'bad' : 'warn'}>{r.status}</Badge>
                  </td>
                  <td className="py-2 pr-3 text-muted">{r.model}</td>
                  <td className="py-2 pr-3 text-right">{num(r.input_tokens)} ({num(r.cached_input_tokens)})</td>
                  <td className="py-2 pr-3 text-right">{num(r.output_tokens)} ({num(r.reasoning_tokens)})</td>
                  <td className="py-2 pr-3 text-right">{r.latency_ms != null ? `${num(r.latency_ms)} ms` : '–'}</td>
                  <td className="py-2 text-right">{r.status === 'reserved' ? `≤ ${usd(r.reserved_usd, 6)}` : usd(r.cost_usd, 6)}</td>
                </tr>
              ))}
              {!rows.length && (
                <tr>
                  <td colSpan={8} className="py-6 text-center text-muted">No requests yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  )
}
