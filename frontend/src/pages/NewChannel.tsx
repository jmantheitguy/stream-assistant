import { Bot } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router'
import { Button, Notice, TextField } from '../components/ui'
import { api, type Me } from '../lib/api'
import { useAuth } from '../lib/auth'

/** Creates the channel this account owns. Shown alone when an account has no channels yet. */
export default function NewChannelPage() {
  const { me, ownsChannel, signedIn, switchChannel, signOut } = useAuth()
  const navigate = useNavigate()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const standalone = !me?.memberships.length

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const name = String(new FormData(e.currentTarget).get('name'))
    setBusy(true)
    setError('')
    try {
      const next = await api<Me>('POST', '/api/channels', { name })
      const created = next.memberships.find((m) => m.role === 'streamer')
      if (created) switchChannel(created.tenant_id)
      signedIn(next)
      navigate('/', { replace: true })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (ownsChannel) {
    return <Notice>You already have your own channel. Pick it in the channel menu.</Notice>
  }
  return (
    <div className={standalone ? 'grid min-h-full place-items-center px-4 py-12' : 'grid place-items-center py-10'}>
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center text-center">
          <div className="grid size-11 place-items-center rounded-xl bg-accent text-white">
            <Bot size={22} />
          </div>
          <h1 className="mt-4 text-xl font-semibold">Create your channel</h1>
          <p className="mt-1 text-sm text-muted">
            {standalone
              ? 'Your account isn’t part of any channel yet. Set up Stream Assistant for your own stream, or ask a streamer to give you access.'
              : 'Set up Stream Assistant for your own stream. You keep access to the channels you help with.'}
          </p>
        </div>
        <form onSubmit={submit} className="space-y-4 rounded-xl border border-line bg-panel p-6">
          <TextField label="Channel name" name="name" required maxLength={100} hint="Your Twitch channel or brand name." />
          <p className="text-xs text-muted">You’ll add your own OpenAI key before your Stream Assistant can reply.</p>
          {error && <Notice tone="error">{error}</Notice>}
          <Button type="submit" className="w-full" disabled={busy}>
            {busy ? 'Creating…' : 'Create channel'}
          </Button>
        </form>
        {standalone && (
          <button type="button" onClick={signOut} className="mt-4 w-full text-center text-[13px] text-muted hover:text-text">
            Sign out
          </button>
        )}
      </div>
    </div>
  )
}
