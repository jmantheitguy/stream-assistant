import { Bot } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { Button, Notice, TextField } from '../components/ui'
import { api, type Me } from '../lib/api'
import { useAuth } from '../lib/auth'

export default function Login() {
  const { signedIn } = useAuth()
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api<{ needs_setup: boolean }>('GET', '/api/auth/setup-status')
      .then((s) => setNeedsSetup(s.needs_setup))
      .catch(() => setNeedsSetup(false))
  }, [])

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>
    setBusy(true)
    setError('')
    try {
      signedIn(await api<Me>('POST', needsSetup ? '/api/auth/setup' : '/api/auth/login', form))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (needsSetup === null) return null
  return (
    <div className="grid min-h-full place-items-center px-4 py-12">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center text-center">
          <div className="grid size-11 place-items-center rounded-xl bg-accent text-white">
            <Bot size={22} />
          </div>
          <h1 className="mt-4 text-xl font-semibold">{needsSetup ? 'Set up Stream Assistant' : 'Sign in'}</h1>
          <p className="mt-1 text-sm text-muted">
            {needsSetup
              ? 'Create the administrator account. You need the setup token from the server configuration.'
              : 'Sign in to manage your AI co-host.'}
          </p>
        </div>
        <form onSubmit={submit} className="space-y-4 rounded-xl border border-line bg-panel p-6">
          {needsSetup && (
            <>
              <TextField label="Setup token" name="setup_token" type="password" required autoComplete="off" />
              <TextField label="Your name" name="display_name" required maxLength={100} />
              <TextField label="Channel name" name="channel_name" required maxLength={100} hint="Your Twitch channel or brand name." />
            </>
          )}
          <TextField label="Email" name="email" type="email" required autoComplete="email" />
          <TextField
            label="Password"
            name="password"
            type="password"
            required
            minLength={needsSetup ? 12 : undefined}
            autoComplete={needsSetup ? 'new-password' : 'current-password'}
            hint={needsSetup ? 'At least 12 characters.' : undefined}
          />
          {error && <Notice tone="error">{error}</Notice>}
          <Button type="submit" className="w-full" disabled={busy}>
            {busy ? 'Please wait…' : needsSetup ? 'Create account' : 'Sign in'}
          </Button>
        </form>
      </div>
    </div>
  )
}
