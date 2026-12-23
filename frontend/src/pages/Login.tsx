import { useEffect, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router'
import AuthShell from '../components/AuthShell'
import TwitchGlyph, { twitchError } from '../components/TwitchGlyph'
import { Button, Notice, TextField } from '../components/ui'
import { api, type Me } from '../lib/api'
import { useAuth } from '../lib/auth'

interface SetupStatus {
  needs_setup: boolean
  email_enabled: boolean
  twitch_login_enabled: boolean
}

const linkClass = 'text-[13px] font-medium text-accent hover:underline focus-visible:underline focus-visible:outline-none'

/** Sign-in, first-run setup, and (at /forgot-password) the request for a reset link. */
export default function Login({ forgot = false }: { forgot?: boolean }) {
  const { signedIn } = useAuth()
  const navigate = useNavigate()
  const [status, setStatus] = useState<SetupStatus | null>(null)
  const [mode, setMode] = useState<'signin' | 'forgot'>(forgot ? 'forgot' : 'signin')
  const [sentTo, setSentTo] = useState('')
  // A failed Twitch sign-in comes back as /?error=code.
  const [error, setError] = useState(() => {
    const code = new URLSearchParams(window.location.search).get('error')
    return code ? twitchError(code) : ''
  })
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (window.location.search) navigate(window.location.pathname, { replace: true })
    api<SetupStatus>('GET', '/api/auth/setup-status')
      .then(setStatus)
      .catch(() => setStatus({ needs_setup: false, email_enabled: false, twitch_login_enabled: false }))
  }, [navigate])

  async function twitch() {
    setBusy(true)
    setError('')
    try {
      window.location.assign((await api<{ url: string }>('POST', '/api/auth/twitch/sign-in')).url)
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  function show(next: 'signin' | 'forgot') {
    setMode(next)
    setError('')
    setSentTo('')
    navigate(next === 'forgot' ? '/forgot-password' : '/', { replace: true })
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>
    setBusy(true)
    setError('')
    try {
      if (mode === 'forgot') {
        await api('POST', '/api/auth/forgot-password', { email: form.email })
        setSentTo(form.email!.trim())
      } else {
        signedIn(await api<Me>('POST', status?.needs_setup ? '/api/auth/setup' : '/api/auth/login', form))
      }
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (!status) return null
  const needsSetup = status.needs_setup

  if (mode === 'forgot') {
    return (
      <AuthShell title="Reset your password" description="We’ll email you a link to choose a new one.">
        <div className="space-y-4 rounded-xl border border-line bg-panel p-6">
          {!status.email_enabled ? (
            <Notice tone="warn">Password reset by email isn’t set up on this server. Ask the person who runs it for a reset link.</Notice>
          ) : sentTo ? (
            <Notice tone="success">
              If an account uses {sentTo}, a reset link is on its way. It works once, for one hour. Check your spam folder if it doesn’t arrive.
            </Notice>
          ) : (
            <form onSubmit={submit} className="space-y-4">
              <TextField label="Email" name="email" type="email" required autoComplete="email" autoFocus />
              {error && <Notice tone="error">{error}</Notice>}
              <Button type="submit" className="w-full" disabled={busy}>
                {busy ? 'Sending…' : 'Email me a reset link'}
              </Button>
            </form>
          )}
          <p className="text-center">
            <button type="button" onClick={() => show('signin')} className={linkClass}>
              Back to sign in
            </button>
          </p>
        </div>
      </AuthShell>
    )
  }

  return (
    <AuthShell
      title={needsSetup ? 'Set up Stream Assistant' : 'Sign in'}
      description={
        needsSetup ? 'Create the administrator account. You need the setup token from the server configuration.' : 'Sign in to manage your stream bot.'
      }
    >
      <form onSubmit={submit} className="space-y-4 rounded-xl border border-line bg-panel p-6">
        {needsSetup && (
          <>
            <TextField label="Setup token" name="setup_token" type="password" required autoComplete="off" />
            <TextField label="Your name" name="display_name" required maxLength={100} />
            <TextField label="Channel name" name="channel_name" required maxLength={100} hint="Your Twitch channel or brand name." />
          </>
        )}
        {needsSetup ? (
          <TextField label="Email" name="email" type="email" required autoComplete="email" />
        ) : (
          <TextField label="Email or channel name" name="login" required maxLength={254} autoComplete="username" autoCapitalize="none" spellCheck={false} />
        )}
        <div>
          <TextField
            label="Password"
            name="password"
            type="password"
            required
            minLength={needsSetup ? 12 : undefined}
            autoComplete={needsSetup ? 'new-password' : 'current-password'}
            hint={needsSetup ? 'At least 12 characters.' : undefined}
          />
          {!needsSetup && (
            <p className="mt-2 text-right">
              <button type="button" onClick={() => show('forgot')} className={linkClass}>
                Forgot password?
              </button>
            </p>
          )}
        </div>
        {error && <Notice tone="error">{error}</Notice>}
        <Button type="submit" className="w-full" disabled={busy}>
          {busy ? 'Please wait…' : needsSetup ? 'Create account' : 'Sign in'}
        </Button>
        {!needsSetup && status.twitch_login_enabled && (
          <>
            <div className="flex items-center gap-3 text-xs text-faint" aria-hidden="true">
              <span className="h-px flex-1 bg-line" />
              or
              <span className="h-px flex-1 bg-line" />
            </div>
            <Button type="button" variant="secondary" className="w-full" disabled={busy} onClick={twitch}>
              <span className="text-[#a970ff]"><TwitchGlyph /></span> Sign in with Twitch
            </Button>
            <p className="text-center text-xs text-muted">Works after you link Twitch from your Account page.</p>
          </>
        )}
      </form>
    </AuthShell>
  )
}
