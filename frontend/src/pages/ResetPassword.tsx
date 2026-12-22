import { useState, type FormEvent } from 'react'
import AuthShell from '../components/AuthShell'
import { Button, Notice, TextField } from '../components/ui'
import { api } from '../lib/api'

/** Opened from the reset email: /reset-password?token=… */
export default function ResetPasswordPage({ token }: { token: string }) {
  const [done, setDone] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const password = String(form.get('new_password'))
    if (password !== String(form.get('confirm'))) {
      setError('The two passwords don’t match.')
      return
    }
    setBusy(true)
    setError('')
    try {
      await api('POST', '/api/auth/reset-password', { token, new_password: password })
      setDone(true)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (!token) {
    return (
      <AuthShell title="Link unavailable" description="This reset link is incomplete. Open the link from the email again, or request a new one.">
        <Button className="w-full" onClick={() => window.location.assign('/forgot-password')}>Request a new link</Button>
      </AuthShell>
    )
  }
  if (done) {
    return (
      <AuthShell title="Password updated" description="Every device was signed out. Sign in with your new password.">
        <Button className="w-full" onClick={() => window.location.assign('/')}>Go to sign in</Button>
      </AuthShell>
    )
  }
  return (
    <AuthShell title="Choose a new password" description="Use at least 12 characters. A short phrase is easy to remember.">
      <form onSubmit={submit} className="space-y-4 rounded-xl border border-line bg-panel p-6">
        <TextField label="New password" name="new_password" type="password" required minLength={12} maxLength={200} autoComplete="new-password" autoFocus />
        <TextField label="Confirm new password" name="confirm" type="password" required minLength={12} maxLength={200} autoComplete="new-password" />
        {error && <Notice tone="error">{error}</Notice>}
        <Button type="submit" className="w-full" disabled={busy}>
          {busy ? 'Saving…' : 'Set new password'}
        </Button>
        <p className="text-center">
          <a href="/forgot-password" className="text-[13px] font-medium text-accent hover:underline focus-visible:underline focus-visible:outline-none">
            Request a new link
          </a>
        </p>
      </form>
    </AuthShell>
  )
}
