import { KeyRound, MailPlus, Search, UserPlus } from 'lucide-react'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { ConfirmButton, CopyLink } from '../components/Actions'
import { Badge, Button, Card, EmptyState, Notice, PageHeader, TextField } from '../components/ui'
import { api, fullTime, timeAgo } from '../lib/api'
import { useAuth } from '../lib/auth'

interface AdminUser {
  id: string
  email: string
  display_name: string
  is_platform_admin: boolean
  disabled: boolean
  created_at: string
  last_sign_in_at: string | null
  owns_channel: string | null
  helps_with: number
  twitch_linked: boolean
}

interface AccountInvite {
  id: string
  email: string
  created_at: string
  expires_at: string
}

type Listing = { users: AdminUser[]; invites: AccountInvite[] }

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

/** Where someone stands across channels, in one short line. */
function channels(u: AdminUser) {
  const parts = [u.owns_channel ? `Owns ${u.owns_channel}` : 'No channel of their own']
  if (u.helps_with) parts.push(`helps with ${u.helps_with} ${u.helps_with === 1 ? 'channel' : 'channels'}`)
  return parts.join(' · ')
}

function UserRow({ u, isYou, run }: { u: AdminUser; isYou: boolean; run: (action: () => Promise<unknown>) => Promise<boolean> }) {
  const [link, setLink] = useState<{ url: string; emailed: boolean } | null>(null)
  const patch = (body: Record<string, boolean>) => run(() => api('PATCH', `/api/admin/users/${u.id}`, body))
  return (
    <li className={u.disabled ? 'bg-panel-2/30' : undefined}>
      <div className="flex min-h-16 flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
        <div className={`grid size-8 shrink-0 place-items-center rounded-full text-xs font-semibold ${u.disabled ? 'bg-line text-muted' : 'bg-violet-500/20 text-violet-200'}`}>
          {(u.display_name || u.email).slice(0, 1).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
            <span className="truncate">{u.display_name}</span>
            {isYou && <span className="font-normal text-muted">(you)</span>}
            {u.is_platform_admin && <Badge tone="accent">Admin</Badge>}
            {u.disabled && <Badge tone="bad">Disabled</Badge>}
          </p>
          <p className="truncate text-xs text-muted">
            {u.email} · {channels(u)}
            {u.twitch_linked ? ' · Twitch linked' : ''}
          </p>
        </div>
        <p className="hidden w-32 text-right text-xs text-muted tabular-nums md:block" title={u.last_sign_in_at ? fullTime(u.last_sign_in_at) : `Joined ${fullTime(u.created_at)}`}>
          {u.last_sign_in_at ? `Signed in ${timeAgo(u.last_sign_in_at)}` : `Joined ${timeAgo(u.created_at)}`}
        </p>
        {!isYou && (
          <div className="flex flex-wrap items-center justify-end gap-1">
            {!u.disabled && (
              <Button
                variant="ghost"
                title="Send a password reset link"
                onClick={() => run(async () => setLink(await api<{ url: string; emailed: boolean }>('POST', `/api/admin/users/${u.id}/reset-link`)))}
              >
                <KeyRound size={14} /> Reset link
              </Button>
            )}
            <Button variant="ghost" onClick={() => patch({ is_platform_admin: !u.is_platform_admin })}>
              {u.is_platform_admin ? 'Remove admin' : 'Make admin'}
            </Button>
            {u.disabled ? (
              <Button variant="secondary" onClick={() => patch({ disabled: false })}>Enable</Button>
            ) : (
              <ConfirmButton label="Disable" confirm="Confirm disable" onConfirm={() => patch({ disabled: true }).then(() => undefined)} />
            )}
            <ConfirmButton label="Delete" confirm="Confirm delete" onConfirm={() => run(() => api('DELETE', `/api/admin/users/${u.id}`)).then(() => undefined)} />
          </div>
        )}
      </div>
      {link && (
        <div className="mx-5 mb-4 space-y-2 rounded-lg border border-line bg-panel-2/40 p-4">
          <p className="text-[13px]">
            <span className="font-medium">{link.emailed ? `We emailed a reset link to ${u.email}.` : `Send this link to ${u.display_name}.`}</span>{' '}
            <span className="text-muted">It works once, for one hour.</span>
          </p>
          <CopyLink url={link.url} />
        </div>
      )}
    </li>
  )
}

/** Every account on this server, for platform admins. */
export default function UsersPage() {
  const { me } = useAuth()
  const [data, setData] = useState<Listing | null>(null)
  const [query, setQuery] = useState('')
  const [invited, setInvited] = useState<{ email: string; url: string; emailed: boolean; expires_at: string } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => api<Listing>('GET', '/api/admin/users').then(setData), [])
  useEffect(() => {
    load()
  }, [load])

  async function run(action: () => Promise<unknown>) {
    setError('')
    try {
      await action()
      await load()
      return true
    } catch (err) {
      setError((err as Error).message)
      return false
    }
  }

  async function invite(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const formEl = e.currentTarget
    const email = String(new FormData(formEl).get('email')).trim().toLowerCase()
    setBusy(true)
    setInvited(null)
    await run(async () => {
      const r = await api<{ url: string; emailed: boolean; expires_at: string }>('POST', '/api/admin/invites', { email })
      setInvited({ ...r, email })
      formEl.reset()
    })
    setBusy(false)
  }

  if (!data) return null
  const q = query.trim().toLowerCase()
  const shown = q ? data.users.filter((u) => [u.email, u.display_name, u.owns_channel ?? ''].some((v) => v.toLowerCase().includes(q))) : data.users
  return (
    <>
      <PageHeader title="Users" description="Every account on this server. Only administrators see this page." />
      <div className="space-y-6">
        <Card title="Invite someone" description="Sends a sign-up link only that email can use. After signing up, they create their own channel.">
          <form onSubmit={invite} className="flex flex-col gap-3 sm:flex-row sm:items-start">
            <div className="flex-1 sm:max-w-sm">
              <TextField label="Email" name="email" type="email" required autoComplete="off" placeholder="streamer@example.com" />
            </div>
            <Button type="submit" disabled={busy} className="sm:mt-[26px]">
              <UserPlus size={15} /> {busy ? 'Inviting…' : 'Send invite'}
            </Button>
          </form>
          {invited && (
            <div className="mt-4 space-y-3 rounded-lg border border-line bg-panel-2/60 p-4">
              <p className="text-[13px]">
                <span className="font-medium">{invited.emailed ? `We emailed a sign-up link to ${invited.email}.` : `Send this sign-up link to ${invited.email}.`}</span>{' '}
                <span className="text-muted">It expires on {day(invited.expires_at)} and won’t be shown again.</span>
              </p>
              <CopyLink url={invited.url} />
            </div>
          )}
        </Card>

        {error && <Notice tone="error">{error}</Notice>}

        <Card
          title={`Accounts (${data.users.length})`}
          bodyClassName="px-0 pb-1 pt-0"
          actions={
            data.users.length > 5 && (
              <label className="relative block w-56">
                <Search size={14} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
                <input
                  aria-label="Search accounts"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search name, email, channel"
                  className="h-8 w-full rounded-lg border border-line-strong bg-bg pr-3 pl-8 text-[13px] text-text hover:border-faint focus:border-accent focus:outline-none"
                />
              </label>
            )
          }
        >
          <ul className="divide-y divide-line border-t border-line">
            {shown.map((u) => (
              <UserRow key={u.id} u={u} isYou={u.id === me?.id} run={run} />
            ))}
            {!shown.length && <li className="px-5 py-6 text-center text-[13px] text-muted">No account matches “{query}”.</li>}
          </ul>
        </Card>
        <p className="-mt-3 text-xs text-muted">
          Disabling signs someone out everywhere and blocks sign-in until you enable them again. Someone who owns a channel can’t be deleted until they transfer it.
        </p>

        <Card title="Invites waiting for sign-up" bodyClassName={data.invites.length ? 'px-0 pb-1 pt-0' : undefined}>
          {!data.invites.length ? (
            <EmptyState icon={MailPlus} title="Nobody is waiting">Invites show up here until the person signs up.</EmptyState>
          ) : (
            <ul className="divide-y divide-line border-t border-line">
              {data.invites.map((x) => (
                <li key={x.id} className="flex min-h-14 items-center gap-4 px-5 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px] font-medium">{x.email}</p>
                    <p className="text-xs text-muted">
                      Invited {timeAgo(x.created_at)} · link expires {day(x.expires_at)}
                    </p>
                  </div>
                  <ConfirmButton label="Cancel" confirm="Confirm cancel" onConfirm={() => run(() => api('DELETE', `/api/admin/invites/${x.id}`)).then(() => undefined)} />
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  )
}
