import { History } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Card, EmptyState, PageHeader } from '../components/ui'
import { api, fullTime, permissionLabel, roleLabel, timeAgo, type Permission, type Role } from '../lib/api'
import { useTenantPath } from '../lib/auth'

interface AuditEntry {
  id: number
  created_at: string
  action: string
  actor_name: string | null
  ip: string | null
  details: Record<string, unknown>
}

const labels: Record<string, string> = {
  'auth.setup_completed': 'Account created',
  'personality.updated': 'Personality changed',
  'ai_settings.updated': 'Model settings changed',
  'budget.updated': 'Budget changed',
  'credential.stored': 'API key saved',
  'credential.deleted': 'API key removed',
  'playground.cleared': 'Playground cleared',
  'twitch.connected': 'Twitch account connected',
  'twitch.disconnected': 'Twitch account disconnected',
  'member.granted': 'Access granted',
  'member.grant_cancelled': 'Pending access cancelled',
  'member.joined': 'Joined the channel',
  'member.role_changed': 'Access changed',
  'role.created': 'Custom role created',
  'role.updated': 'Custom role changed',
  'role.deleted': 'Custom role deleted',
  'discord.connected': 'Discord bot added',
  'discord.channel_set': 'Discord clips channel chosen',
  'discord.disconnected': 'Discord bot removed',
  'stream.clip_created': 'Clip made',
  'channel.transferred': 'Ownership transferred',
  'member.removed': 'Access removed',
  'member.left': 'Left the channel',
  'channel.created': 'Channel created',
  'auth.password_changed': 'Password changed',
}

/** A one-line, human summary of the details that matter for each event. */
function summary(e: AuditEntry): string | null {
  const d = e.details
  if (e.action.startsWith('twitch.')) return [d.kind === 'bot' ? 'Chatbot' : 'Channel', d.login].filter(Boolean).join(' · ')
  if (e.action.startsWith('credential.')) return String(d.provider ?? '')
  const role = (r: unknown) => roleLabel[r as Role] ?? String(r ?? '')
  // Access is a custom role's name, or a list of permissions.
  const access = (a: unknown) =>
    Array.isArray(a) ? (a.length ? a.map((p) => permissionLabel[p as Permission]?.name ?? p).join(', ') : 'View only') : String(a ?? '')
  const granted = (x: Record<string, unknown>) => (x.team_role ? String(x.team_role) : 'permissions' in x ? access(x.permissions) : role(x.role))
  if (e.action === 'member.granted') return `${d.email} · ${granted(d)}${d.pending ? ' · waiting for sign-up' : ''}`
  if (e.action === 'member.grant_cancelled') return String(d.email ?? '')
  if (e.action === 'member.joined') return granted(d)
  if (e.action === 'member.role_changed') return `${d.name} · ${access(d.from)} → ${access(d.to)}`
  if (e.action === 'discord.channel_set') return `${d.guild} · #${d.channel}`
  if (e.action.startsWith('discord.')) return String(d.guild ?? '')
  if (e.action.startsWith('role.')) return [d.name, Array.isArray(d.permissions) ? access(d.permissions) : null].filter(Boolean).join(' · ')
  if (e.action === 'member.removed') return String(d.name ?? '')
  if (e.action === 'ai_settings.updated') return `${d.provider} · ${d.model}`
  if (e.action === 'budget.updated') {
    const a = d.after as Record<string, unknown> | undefined
    return a ? `Monthly limit $${Number(a.monthly_cap_usd).toFixed(2)}` : null
  }
  return null
}

const place = (ip: string | null) => (!ip ? '–' : ip === '127.0.0.1' || ip === '::1' ? 'This computer' : ip)

export default function Activity() {
  const path = useTenantPath()
  const [rows, setRows] = useState<AuditEntry[] | null>(null)
  useEffect(() => {
    api<AuditEntry[]>('GET', path('/audit-logs')).then(setRows)
  }, [path])

  if (!rows) return null
  return (
    <>
      <PageHeader title="Activity log" description="Every settings change and sign-in to your channel, with who made it and when." />
      <Card bodyClassName="px-0 pb-1 pt-0">
        {!rows.length ? (
          <EmptyState icon={History} title="No activity yet">Changes to your personality, budget, keys, and Twitch accounts will appear here.</EmptyState>
        ) : (
          <table className="w-full text-left text-[13px]">
            <thead className="text-xs text-muted">
              <tr className="border-b border-line">
                <th className="px-5 py-3 font-medium">Event</th>
                <th className="px-3 py-3 font-medium">By</th>
                <th className="px-3 py-3 font-medium">From</th>
                <th className="px-5 py-3 text-right font-medium">When</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r) => {
                const extra = summary(r)
                return (
                  <tr key={r.id} className="h-14 hover:bg-panel-2/40">
                    <td className="px-5">
                      <p className="font-medium">{labels[r.action] ?? r.action}</p>
                      {extra && <p className="text-xs text-muted">{extra}</p>}
                    </td>
                    <td className="px-3 text-muted">{r.actor_name ?? 'System'}</td>
                    <td className="px-3 text-muted tabular-nums">{place(r.ip)}</td>
                    <td className="px-5 text-right whitespace-nowrap text-muted tabular-nums" title={fullTime(r.created_at)}>{timeAgo(r.created_at)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
        {rows.length > 0 && rows.length < 5 && (
          <p className="border-t border-line px-5 py-3 text-xs text-faint">Settings changes, key updates, and Twitch sign-ins will appear here.</p>
        )}
      </Card>
    </>
  )
}
