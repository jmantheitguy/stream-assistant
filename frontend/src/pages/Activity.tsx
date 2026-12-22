import { useEffect, useState } from 'react'
import { Card, PageHeader } from '../components/ui'
import { api } from '../lib/api'
import { useTenantPath } from '../lib/auth'

interface AuditEntry {
  id: number
  created_at: string
  action: string
  ip: string | null
  details: Record<string, unknown>
}

const labels: Record<string, string> = {
  'auth.setup_completed': 'Account created',
  'personality.updated': 'Personality changed',
  'ai_settings.updated': 'Model settings changed',
  'budget.updated': 'Budget changed',
  'credential.stored': 'API key stored',
  'credential.deleted': 'API key removed',
  'playground.cleared': 'Playground cleared',
  'twitch.connected': 'Twitch account connected',
  'twitch.disconnected': 'Twitch account disconnected',
}

export default function Activity() {
  const path = useTenantPath()
  const [rows, setRows] = useState<AuditEntry[]>([])
  useEffect(() => {
    api<AuditEntry[]>('GET', path('/audit-logs')).then(setRows)
  }, [path])

  return (
    <>
      <PageHeader title="Activity log" description="Every configuration change, with who made it and from where." />
      <Card>
        {!rows.length ? (
          <p className="text-sm text-muted">Nothing yet.</p>
        ) : (
          <ul className="divide-y divide-line text-sm">
            {rows.map((r) => (
              <li key={r.id} className="py-3">
                <div className="flex flex-wrap items-baseline gap-x-3">
                  <span className="font-medium">{labels[r.action] ?? r.action}</span>
                  <span className="text-xs text-muted tabular-nums">{new Date(r.created_at).toLocaleString()}</span>
                  {r.ip && <span className="text-xs text-muted">{r.ip}</span>}
                </div>
                {Object.keys(r.details).length > 0 && (
                  <pre className="mt-1 overflow-x-auto text-xs whitespace-pre-wrap text-muted">{JSON.stringify(r.details)}</pre>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  )
}
