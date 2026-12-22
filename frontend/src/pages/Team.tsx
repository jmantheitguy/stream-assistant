import { Check, Copy, MailPlus, Pencil, Plus, ShieldCheck, UserPlus } from 'lucide-react'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Badge, Button, Card, EmptyState, Notice, PageHeader, SelectField, TextArea, TextField, cn } from '../components/ui'
import { api, fullTime, PERMISSIONS, permissionLabel, PRESETS, timeAgo, type Me, type Permission, type Role, type TeamRole } from '../lib/api'
import { useAuth, useTenantPath } from '../lib/auth'

interface Member {
  user_id: string
  display_name: string
  email: string
  role: Role
  team_role_id: string | null
  permissions: Permission[]
  joined_at: string
}

interface Pending {
  id: string
  email: string
  team_role_id: string | null
  permissions: Permission[]
  created_at: string
  expires_at: string
}

type GrantResult = { emailed: boolean } & ({ status: 'granted' } | { status: 'pending'; url: string; expires_at: string })
type Granted = GrantResult & { email: string }

/** What a delegate gets: a custom role, or their own permissions. */
type Access = { team_role_id: string } | { permissions: Permission[] }

const same = (a: Permission[], b: Permission[]) => a.length === b.length && a.every((p) => b.includes(p))

/** How someone's access reads in a list: their role's name, a preset, or "Custom". */
function accessLabel(x: { team_role_id: string | null; permissions: Permission[]; role?: Role }, roles: TeamRole[]) {
  if (x.role === 'streamer') return 'Owner'
  const r = roles.find((r) => r.id === x.team_role_id)
  if (r) return r.name
  if (same(x.permissions, PRESETS.manager)) return 'Manager'
  if (!x.permissions.length) return 'Moderator'
  return 'Custom'
}

const accessOf = (x: { team_role_id: string | null; permissions: Permission[] }): Access => (x.team_role_id ? { team_role_id: x.team_role_id } : { permissions: x.permissions })

function PermissionBoxes({ value, onChange, disabled, idPrefix }: { value: Permission[]; onChange: (p: Permission[]) => void; disabled?: boolean; idPrefix: string }) {
  return (
    <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
      {PERMISSIONS.map((p) => {
        const on = value.includes(p)
        return (
          <label key={p} htmlFor={`${idPrefix}-${p}`} className={cn('flex items-start gap-2.5 rounded-lg px-2 py-1.5', !disabled && 'cursor-pointer hover:bg-line/40')}>
            <input
              id={`${idPrefix}-${p}`}
              type="checkbox"
              checked={on}
              disabled={disabled}
              onChange={() => onChange(on ? value.filter((x) => x !== p) : PERMISSIONS.filter((x) => x === p || value.includes(x)))}
              className="mt-0.5 size-4 shrink-0 accent-violet-500"
            />
            <span className="min-w-0">
              <span className="block text-[13px] font-medium">{permissionLabel[p].name}</span>
              <span className="block text-xs text-muted">{permissionLabel[p].help}</span>
            </span>
          </label>
        )
      })}
    </div>
  )
}

/** Picks a starting point or a custom role, then shows exactly what that allows. */
function AccessPicker({ value, onChange, roles, idPrefix }: { value: Access; onChange: (a: Access) => void; roles: TeamRole[]; idPrefix: string }) {
  const role = 'team_role_id' in value ? roles.find((r) => r.id === value.team_role_id) : undefined
  const perms = role ? role.permissions : 'permissions' in value ? value.permissions : []
  const choice = role ? role.id : same(perms, PRESETS.manager) ? 'manager' : !perms.length ? 'moderator' : 'custom'
  return (
    <div className="space-y-3">
      <div className="sm:max-w-sm">
      <SelectField
        label="Access"
        value={choice}
        onChange={(e) => {
          const v = e.target.value
          if (v === 'manager' || v === 'moderator') onChange({ permissions: PRESETS[v] })
          else if (v === 'custom') onChange({ permissions: perms.length && !same(perms, PRESETS.manager) ? perms : ['live_chat'] })
          else onChange({ team_role_id: v })
        }}
      >
        <option value="manager">Manager</option>
        <option value="moderator">Moderator (view only)</option>
        <option value="custom">Custom</option>
        {roles.length > 0 && (
          <optgroup label="Custom roles">
            {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </optgroup>
        )}
      </SelectField>
      </div>
      <PermissionBoxes value={perms} onChange={(p) => onChange({ permissions: p })} disabled={!!role} idPrefix={idPrefix} />
      <p className="text-xs text-muted">
        {role
          ? `Set by the ${role.name} role. Editing the role changes it for everyone who has it.`
          : 'Everyone with access can see the overview, personality, usage, and Twitch status. Only you manage the team.'}
      </p>
    </div>
  )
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

const parseLogins = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((u) => u.trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean)

/** Creates or edits a custom role: its dashboard permissions and the Twitch usernames in it. */
function RoleForm({ role, onDone, onCancel }: { role?: TeamRole; onDone: () => Promise<void>; onCancel: () => void }) {
  const path = useTenantPath()
  const [name, setName] = useState(role?.name ?? '')
  const [permissions, setPermissions] = useState<Permission[]>(role?.permissions ?? [])
  const [logins, setLogins] = useState((role?.twitch_logins ?? []).join(', '))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const body = { name, permissions, twitch_logins: parseLogins(logins) }
      await api(role ? 'PUT' : 'POST', path(role ? `/roles/${role.id}` : '/roles'), body)
      await onDone()
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4 rounded-lg border border-line bg-panel-2/40 p-4">
      <TextField label="Role name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={40} placeholder="Clip team" className="sm:max-w-xs" />
      <div>
        <p className="mb-1.5 text-[13px] font-medium">On the dashboard, people with this role can change</p>
        <PermissionBoxes value={permissions} onChange={setPermissions} idPrefix={`role-${role?.id ?? 'new'}`} />
      </div>
      <TextArea
        label="Twitch usernames"
        value={logins}
        onChange={(e) => setLogins(e.target.value)}
        rows={2}
        placeholder="clipfan, another_mod"
        hint="For chat commands. People on the team with this role count too, once they link Twitch on their account page."
      />
      {error && <Notice tone="error">{error}</Notice>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button type="submit" disabled={busy}>{busy ? 'Saving…' : role ? 'Save role' : 'Create role'}</Button>
      </div>
    </form>
  )
}

function RolesCard({ roles, reload }: { roles: TeamRole[]; reload: () => Promise<void> }) {
  const path = useTenantPath()
  const [editing, setEditing] = useState<string | null>(null)
  const done = async () => {
    await reload()
    setEditing(null)
  }
  return (
    <Card
      title="Custom roles"
      description="Name a set of permissions once and give it to several people. A role can also list Twitch usernames, so you can allow them chat commands on the Twitch page."
      actions={editing === null && <Button variant="secondary" onClick={() => setEditing('new')}><Plus size={14} /> New role</Button>}
    >
      <div className="space-y-3">
        {editing === 'new' && <RoleForm onDone={done} onCancel={() => setEditing(null)} />}
        {!roles.length && editing !== 'new' && (
          <EmptyState icon={ShieldCheck} title="No custom roles yet">
            Manager and Moderator cover most teams. Make a role when several people need the same mix, like a clip team.
          </EmptyState>
        )}
        {roles.length > 0 && (
          <ul className="divide-y divide-line rounded-lg border border-line">
            {roles.map((r) =>
              editing === r.id ? (
                <li key={r.id} className="p-2"><RoleForm role={r} onDone={done} onCancel={() => setEditing(null)} /></li>
              ) : (
                <li key={r.id} className="flex min-h-16 items-center gap-4 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 text-[13px] font-medium">
                      {r.name}
                      <span className="text-xs font-normal text-muted">
                        {r.members} {r.members === 1 ? 'person' : 'people'}
                        {r.twitch_logins.length > 0 && ` · ${r.twitch_logins.length} Twitch username${r.twitch_logins.length === 1 ? '' : 's'}`}
                      </span>
                    </p>
                    <p className="mt-0.5 truncate text-xs text-muted">
                      {r.permissions.length ? r.permissions.map((p) => permissionLabel[p].name).join(' · ') : 'View only on the dashboard'}
                    </p>
                  </div>
                  <Button variant="ghost" onClick={() => setEditing(r.id)} aria-label={`Edit ${r.name}`}><Pencil size={14} /> Edit</Button>
                  <ConfirmButton label="Delete" confirm="Confirm delete" onConfirm={() => api('DELETE', path(`/roles/${r.id}`)).then(reload)} />
                </li>
              ),
            )}
          </ul>
        )}
        {roles.some((r) => r.members > 0) && <p className="text-xs text-muted">Deleting a role leaves the people who had it with view-only access.</p>}
      </div>
    </Card>
  )
}

/** One person on the team, with an inline editor for what they can do. */
function MemberRow({ m, roles, isYou, run }: { m: Member; roles: TeamRole[]; isYou: boolean; run: (action: () => Promise<unknown>) => Promise<boolean> }) {
  const path = useTenantPath()
  const [draft, setDraft] = useState<Access | null>(null)
  const owner = m.role === 'streamer'
  const label = accessLabel(m, roles)
  return (
    <li>
      <div className="flex min-h-16 items-center gap-4 px-5 py-3">
        <div className="grid size-8 shrink-0 place-items-center rounded-full bg-violet-500/20 text-xs font-semibold text-violet-200">
          {(m.display_name || m.email).slice(0, 1).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-medium">
            {m.display_name}
            {isYou && <span className="font-normal text-muted"> (you)</span>}
          </p>
          <p className="truncate text-xs text-muted">{m.email}</p>
        </div>
        <p className="hidden w-28 text-right text-xs text-muted tabular-nums sm:block" title={fullTime(m.joined_at)}>
          Added {timeAgo(m.joined_at)}
        </p>
        <div className="flex w-40 justify-end">
          {owner ? (
            <Badge tone="accent">Owner</Badge>
          ) : (
            <button
              type="button"
              onClick={() => setDraft(draft ? null : accessOf(m))}
              aria-expanded={!!draft}
              title={m.permissions.map((p) => permissionLabel[p].name).join(', ') || 'View only'}
              className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-lg border border-line-strong px-2.5 text-[13px] hover:border-faint"
            >
              <span className="truncate">{label}</span>
              <span className="text-xs text-muted tabular-nums">{m.permissions.length}/{PERMISSIONS.length}</span>
              <Pencil size={12} className="shrink-0 text-muted" />
            </button>
          )}
        </div>
        <div className="flex w-32 justify-end">
          {!owner && <ConfirmButton label="Remove" confirm="Confirm remove" onConfirm={() => run(() => api('DELETE', path(`/members/${m.user_id}`))).then(() => undefined)} />}
        </div>
      </div>
      {draft && (
        <div className="mx-5 mb-4 space-y-3 rounded-lg border border-line bg-panel-2/40 p-4">
          <AccessPicker value={draft} onChange={setDraft} roles={roles} idPrefix={`m-${m.user_id}`} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setDraft(null)}>Cancel</Button>
            <Button onClick={async () => (await run(() => api('PATCH', path(`/members/${m.user_id}`), draft))) && setDraft(null)}>Save access</Button>
          </div>
        </div>
      )}
    </li>
  )
}

export default function TeamPage() {
  const path = useTenantPath()
  const { me, channel } = useAuth()
  const [team, setTeam] = useState<{ members: Member[]; pending: Pending[] } | null>(null)
  const [roles, setRoles] = useState<TeamRole[]>([])
  const [access, setAccess] = useState<Access>({ permissions: PRESETS.manager })
  const [granted, setGranted] = useState<Granted | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const [t, r] = await Promise.all([api<{ members: Member[]; pending: Pending[] }>('GET', path('/members')), api<TeamRole[]>('GET', path('/roles'))])
    setTeam(t)
    setRoles(r)
  }, [path])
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

  async function grant(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const formEl = e.currentTarget
    const email = String(new FormData(formEl).get('email')).trim().toLowerCase()
    setBusy(true)
    setGranted(null)
    await run(async () => {
      const result = await api<GrantResult>('POST', path('/delegates'), { email, ...access })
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
          <form onSubmit={grant} className="space-y-4">
            <TextField label="Email" name="email" type="email" required autoComplete="off" placeholder="mod@example.com" className="sm:max-w-sm" />
            <AccessPicker value={access} onChange={setAccess} roles={roles} idPrefix="grant" />
            <div className="flex justify-end">
              <Button type="submit" disabled={busy}>
                <UserPlus size={15} /> {busy ? 'Adding…' : 'Give access'}
              </Button>
            </div>
          </form>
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
              <MemberRow key={m.user_id} m={m} roles={roles} isYou={m.user_id === me?.id} run={run} />
            ))}
          </ul>
        </Card>

        <RolesCard roles={roles} reload={load} />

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
                      {accessLabel(p, roles)} · added {timeAgo(p.created_at)} · link expires {day(p.expires_at)}
                    </p>
                  </div>
                  <ConfirmButton label="Cancel" confirm="Confirm cancel" onConfirm={() => run(() => api('DELETE', path(`/delegates/pending/${p.id}`))).then(() => undefined)} />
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
