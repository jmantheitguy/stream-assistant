import { Bot } from 'lucide-react'
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { Button, Notice, TextField, cn } from '../components/ui'
import { api, roleLabel, type Me, type Role } from '../lib/api'
import { useAuth } from '../lib/auth'

interface InviteInfo {
  tenant_id: string
  tenant_name: string
  role: Role
  email: string
  invited_by: string | null
}

function Shell({ title, description, children }: { title: string; description: ReactNode; children: ReactNode }) {
  return (
    <div className="grid min-h-full place-items-center px-4 py-12">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center text-center">
          <div className="grid size-11 place-items-center rounded-xl bg-accent text-white">
            <Bot size={22} />
          </div>
          <h1 className="mt-4 text-xl font-semibold">{title}</h1>
          <p className="mt-1 text-sm text-muted">{description}</p>
        </div>
        {children}
      </div>
    </div>
  )
}

/** The sign-up link from a grant of access to an email that had no account. */
export default function InvitePage({ token }: { token: string }) {
  const { me, signedIn, signOut, switchChannel } = useAuth()
  const navigate = useNavigate()
  const [info, setInfo] = useState<InviteInfo | null>(null)
  const [invalid, setInvalid] = useState('')
  const [mode, setMode] = useState<'new' | 'existing'>('new')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const base = `/api/invites/${encodeURIComponent(token)}`

  useEffect(() => {
    api<InviteInfo>('GET', base)
      .then(setInfo)
      .catch((err: Error) => setInvalid(err.message))
  }, [base])

  /** Opens the dashboard on the channel just joined. */
  function joined(value: Me) {
    if (info && value.memberships.some((m) => m.tenant_id === info.tenant_id)) switchChannel(info.tenant_id)
    signedIn(value)
    navigate('/', { replace: true })
  }

  async function attempt(action: () => Promise<Me>) {
    setBusy(true)
    setError('')
    try {
      joined(await action())
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>
    // Signing in with the invited email claims the access too.
    attempt(() =>
      mode === 'new'
        ? api<Me>('POST', `${base}/accept-new`, { display_name: form.display_name, password: form.password })
        : api<Me>('POST', '/api/auth/login', { email: info!.email, password: form.password }),
    )
  }

  if (invalid) {
    return (
      <Shell title="Link unavailable" description={invalid}>
        <Button variant="secondary" className="w-full" onClick={() => navigate('/', { replace: true })}>
          Go to sign in
        </Button>
      </Shell>
    )
  }
  if (!info) return null

  const role = roleLabel[info.role].toLowerCase()
  const description = `${info.invited_by ?? 'A streamer'} gave ${info.email} access to ${info.tenant_name} as a ${role}.`

  if (me) {
    const matches = me.email.toLowerCase() === info.email
    return (
      <Shell title={`Join ${info.tenant_name}`} description={description}>
        <div className="space-y-4 rounded-xl border border-line bg-panel p-6">
          <p className="text-[13px] text-muted">
            Signed in as <span className="font-medium text-text">{me.email}</span>.
          </p>
          {!matches && <Notice tone="warn">This link is for {info.email}. Sign out and use that account instead.</Notice>}
          {error && <Notice tone="error">{error}</Notice>}
          {matches && (
            <Button className="w-full" disabled={busy} onClick={() => attempt(() => api<Me>('POST', `${base}/accept`))}>
              {busy ? 'Joining…' : `Join as ${role}`}
            </Button>
          )}
          <button type="button" onClick={signOut} className="w-full text-center text-[13px] text-muted hover:text-text">
            Sign out
          </button>
        </div>
      </Shell>
    )
  }

  return (
    <Shell title={`Join ${info.tenant_name}`} description={description}>
      <div className="mb-4 grid grid-cols-2 gap-1 rounded-lg border border-line bg-panel p-1" role="tablist">
        {(
          [
            ['new', 'Create account'],
            ['existing', 'I have an account'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={mode === key}
            onClick={() => {
              setMode(key)
              setError('')
            }}
            className={cn('h-8 rounded-md text-[13px] font-medium transition-colors', mode === key ? 'bg-line text-text' : 'text-muted hover:text-text')}
          >
            {label}
          </button>
        ))}
      </div>
      <form key={mode} onSubmit={submit} className="space-y-4 rounded-xl border border-line bg-panel p-6">
        <TextField label="Email" value={info.email} readOnly disabled hint="Access was granted to this email." />
        {mode === 'new' && <TextField label="Your name" name="display_name" required maxLength={100} autoComplete="name" />}
        <TextField
          label="Password"
          name="password"
          type="password"
          required
          minLength={mode === 'new' ? 12 : undefined}
          maxLength={200}
          autoComplete={mode === 'new' ? 'new-password' : 'current-password'}
          hint={mode === 'new' ? 'At least 12 characters. You can create your own channel later, too.' : undefined}
        />
        {error && <Notice tone="error">{error}</Notice>}
        <Button type="submit" className="w-full" disabled={busy}>
          {busy ? 'Please wait…' : mode === 'new' ? 'Create account and join' : 'Sign in and join'}
        </Button>
      </form>
    </Shell>
  )
}
