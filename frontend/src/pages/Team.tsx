import { Check, Copy, MailPlus, UserPlus } from 'lucide-react'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Badge, Button, Card, EmptyState, Notice, PageHeader, SelectField, TextField } from '../components/ui'
import { api, fullTime, roleLabel, timeAgo, type Me, type Role } from '../lib/api'
import { useAuth, useTenantPath } from '../lib/auth'

interface Member {
  user_id: string
  display_name: string
  email: string
  role: Role
  joined_at: string
}

interface Pending {
  id: string
  email: string
  role: Role
  created_at: string
  expires_at: string
}

type GrantResult = { emailed: boolean } & ({ status: 'granted' } | { status: 'pending'; url: string; expires_at: string })
type Granted = GrantResult & { email: string }

const ROLE_HELP: Record<'manager' | 'moderator', string> = {
  manager: 'Can change the personality, AI and budget settings, use the playground, and see the activity log.',
  moderator: 'Can see the personality, usage, and Twitch status. Can’t change anything.',
}

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex items-center gap-2">
      <input readOnly value={url} onFocus={(e) => e.currentTarget.select()} aria-label="Sign-up link" className="h-9 min-w-0 flex-1 rounded-lg border border-line-strong bg-bg px-3 font-mono text-[12px] text-text" />
      <Button
        variant="secondary"
        onClick={async () => {
          await navigator.clipboard.writeText(url)
          setCopied(true)
          setTimeout(() => setCopied(false), 2000)
        }}
      >
        {copied ? <Check size={14} className="text-emerald-400" /> : <Copy size={14} />}
        {copied ? 'Copied' : 'Copy link'}
      </Button>
    </div>
  )
}

/** A button that asks once more before doing something hard to undo. */
function ConfirmButton({ label, confirm, onConfirm }: { label: string; confirm: string; onConfirm: () => Promise<void> }) {
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(false), 4000)
    return () => clearTimeout(t)
  }, [armed])
  return (
    <Button
      variant={armed ? 'danger' : 'ghost'}
      disabled={busy}
      onClick={async () => {
        if (!armed) return setArmed(true)
        setBusy(true)
        await onConfirm().finally(() => setBusy(false))
      }}
    >
      {armed ? confirm : label}
    </Button>
  )
}

/** Hands the channel to someone already on the team. The owner confirms with their password. */
function TransferCard({ delegates }: { delegates: Member[] }) {
  const path = useTenantPath()
  const { signedIn } = useAuth()
  const [target, setTarget] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const chosen = delegates.find((d) => d.user_id === target)

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const password = String(new FormData(e.currentTarget).get('password'))
    setBusy(true)
    setError('')
    try {
      // The dashboard follows the new role: this page is owner-only, so it returns to the overview.
      signedIn(await api<Me>('POST', path('/transfer'), { user_id: target, password }))
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  return (
    <Card
      title="Transfer ownership"
      description="Make someone on your team the owner. They take over the AI keys, Twitch connections, and who has access. You stay on as a manager."
    >
      {!delegates.length ? (
        <p className="text-[13px] text-muted">Give someone access first. You can only transfer the channel to a person on your team.</p>
      ) : (
        <form onSubmit={submit} className="grid gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-start">
          <SelectField label="New owner" value={target} onChange={(e) => setTarget(e.target.value)} required>
            <option value="" disabled>Choose a person</option>
            {delegates.map((d) => (
              <option key={d.user_id} value={d.user_id}>
                {d.display_name} ({d.email})
              </option>
            ))}
          </SelectField>
          <TextField label="Your password" name="password" type="password" required autoComplete="current-password" />
          <Button type="submit" variant="danger" disabled={busy || !target} className="sm:mt-[26px]">
            {busy ? 'Transferring…' : 'Transfer channel'}
          </Button>
        </form>
      )}
      {chosen && !error && (
        <p className="mt-3 text-xs text-muted">
          {chosen.display_name} becomes the owner right away. Only they can transfer it back. If they already own a channel, the transfer is refused.
        </p>
      )}
      {error && <div className="mt-4"><Notice tone="error">{error}</Notice></div>}
    </Card>
  )
}

export default function TeamPage() {
  const path = useTenantPath()
  const { me, channel } = useAuth()
  const [team, setTeam] = useState<{ members: Member[]; pending: Pending[] } | null>(null)
  const [role, setRole] = useState<'manager' | 'moderator'>('manager')
  const [granted, setGranted] = useState<Granted | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => api<{ members: Member[]; pending: Pending[] }>('GET', path('/members')).then(setTeam), [path])
  useEffect(() => {
    load()
  }, [load])

  async function run(action: () => Promise<unknown>) {
    setError('')
    try {
      await action()
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function grant(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const formEl = e.currentTarget
    const email = String(new FormData(formEl).get('email')).trim().toLowerCase()
    setBusy(true)
    setGranted(null)
    await run(async () => {
      const result = await api<GrantResult>('POST', path('/delegates'), { email, role })
      setGranted({ ...result, email })
      formEl.reset()
    })
    setBusy(false)
  }

  if (!team) return null
  return (
    <>
      <PageHeader
        title="Team access"
        description={`Let people help run ${channel?.tenant_name ?? 'your channel'} from their own account. They switch between channels from the menu at the top left.`}
      />
      <div className="space-y-6">
        <Card title="Give someone access" description="Enter the email of their Stream Assistant account, or the email they’ll sign up with.">
          <form onSubmit={grant} className="grid gap-4 sm:grid-cols-[1fr_200px_auto] sm:items-start">
            <TextField label="Email" name="email" type="email" required autoComplete="off" placeholder="mod@example.com" />
            <SelectField label="Role" value={role} onChange={(e) => setRole(e.target.value as 'manager' | 'moderator')}>
              <option value="manager">Manager</option>
              <option value="moderator">Moderator</option>
            </SelectField>
            <Button type="submit" disabled={busy} className="sm:mt-[26px]">
              <UserPlus size={15} /> {busy ? 'Adding…' : 'Give access'}
            </Button>
          </form>
          <p className="mt-2 text-xs text-muted">{ROLE_HELP[role]}</p>
          {error && <div className="mt-4"><Notice tone="error">{error}</Notice></div>}
          {granted?.status === 'granted' && (
            <div className="mt-4"><Notice tone="success">
              {granted.email} now has access. The channel shows up in their channel menu{granted.emailed ? ', and we emailed them to let them know' : ''}.
            </Notice></div>
          )}
          {granted?.status === 'pending' && (
            <div className="mt-4 space-y-3 rounded-lg border border-line bg-panel-2/60 p-4">
              <p className="text-[13px]">
                <span className="font-medium">
                  {granted.emailed ? `We emailed a sign-up link to ${granted.email}.` : `No account uses ${granted.email} yet.`}
                </span>{' '}
                <span className="text-muted">
                  {granted.emailed ? 'If it doesn’t arrive, send them this copy. ' : 'Send them this sign-up link. '}
                  Only that email can use it, and it expires on {day(granted.expires_at)}. It won’t be shown again.
                </span>
              </p>
              <CopyLink url={granted.url} />
            </div>
          )}
        </Card>

        <Card title="People with access" bodyClassName="px-0 pb-1 pt-0">
          <ul className="divide-y divide-line border-t border-line">
            {team.members.map((m) => (
              <li key={m.user_id} className="flex min-h-16 items-center gap-4 px-5 py-3">
                <div className="grid size-8 shrink-0 place-items-center rounded-full bg-violet-500/20 text-xs font-semibold text-violet-200">
                  {(m.display_name || m.email).slice(0, 1).toUpperCase()}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium">
                    {m.display_name}
                    {m.user_id === me?.id && <span className="font-normal text-muted"> (you)</span>}
                  </p>
                  <p className="truncate text-xs text-muted">{m.email}</p>
                </div>
                <p className="hidden w-28 text-right text-xs text-muted tabular-nums sm:block" title={fullTime(m.joined_at)}>
                  Added {timeAgo(m.joined_at)}
                </p>
                <div className="w-36">
                  {m.role === 'streamer' ? (
                    <div className="flex justify-end"><Badge tone="accent">Owner</Badge></div>
                  ) : (
                    <select
                      aria-label={`Role for ${m.display_name}`}
                      value={m.role}
                      onChange={(e) => run(() => api('PATCH', path(`/members/${m.user_id}`), { role: e.target.value }))}
                      className="h-8 w-full rounded-lg border border-line-strong bg-bg px-2 text-[13px] text-text hover:border-faint focus:border-accent focus:outline-none"
                    >
                      <option value="manager">Manager</option>
                      <option value="moderator">Moderator</option>
                    </select>
                  )}
                </div>
                <div className="flex w-32 justify-end">
                  {m.role !== 'streamer' && (
                    <ConfirmButton label="Remove" confirm="Confirm remove" onConfirm={() => run(() => api('DELETE', path(`/members/${m.user_id}`)))} />
                  )}
                </div>
              </li>
            ))}
          </ul>
        </Card>

        <Card title="Waiting for sign-up" bodyClassName={team.pending.length ? 'px-0 pb-1 pt-0' : undefined}>
          {!team.pending.length ? (
            <EmptyState icon={MailPlus} title="Nobody is waiting">
              When you give access to an email without an account, it waits here until they sign up.
            </EmptyState>
          ) : (
            <ul className="divide-y divide-line border-t border-line">
              {team.pending.map((p) => (
                <li key={p.id} className="flex min-h-14 items-center gap-4 px-5 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px] font-medium">{p.email}</p>
                    <p className="text-xs text-muted">
                      {roleLabel[p.role]} · added {timeAgo(p.created_at)} · link expires {day(p.expires_at)}
                    </p>
                  </div>
                  <ConfirmButton label="Cancel" confirm="Confirm cancel" onConfirm={() => run(() => api('DELETE', path(`/delegates/pending/${p.id}`)))} />
                </li>
              ))}
            </ul>
          )}
        </Card>

        <TransferCard delegates={team.members.filter((m) => m.role !== 'streamer')} />
      </div>
    </>
  )
}
