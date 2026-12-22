import { useEffect, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router'
import TwitchGlyph, { twitchError } from '../components/TwitchGlyph'
import { Badge, Button, Card, CardLink, Notice, PageHeader, TextField } from '../components/ui'
import { api, roleLabel, type Me } from '../lib/api'
import { useAuth } from '../lib/auth'

/** Link a Twitch account so it can sign in to this dashboard account. */
function TwitchSignInCard() {
  const { me, signedIn } = useAuth()
  const navigate = useNavigate()
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  // Twitch sends the browser back to /account?twitch=linked, or /account?error=code.
  const [result, setResult] = useState<{ tone: 'error' | 'success'; text: string } | null>(() => {
    const q = new URLSearchParams(window.location.search)
    if (q.get('twitch') === 'linked') return { tone: 'success', text: 'Twitch linked. You can now sign in with it.' }
    const code = q.get('error')
    return code ? { tone: 'error', text: twitchError(code) } : null
  })

  useEffect(() => {
    if (window.location.search) navigate('/account', { replace: true })
    api<{ twitch_login_enabled: boolean }>('GET', '/api/auth/setup-status')
      .then((s) => setEnabled(s.twitch_login_enabled))
      .catch(() => setEnabled(false))
  }, [navigate])

  async function act(action: () => Promise<void>) {
    setBusy(true)
    setResult(null)
    try {
      await action()
    } catch (err) {
      setResult({ tone: 'error', text: (err as Error).message })
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  if (!me || enabled === null) return null
  const linked = me.twitch_linked_at
  return (
    <Card title="Sign in with Twitch" description="Link your Twitch account to sign in with one click. Your email and password keep working.">
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-[#9146ff]/15 text-[#a970ff]">
            <TwitchGlyph size={17} />
          </div>
          <div className="min-w-0 flex-1 text-[13px]">
            <p className="font-medium">{linked ? 'Linked' : 'Not linked'}</p>
            <p className="text-xs text-muted">
              {!enabled && !linked
                ? 'Not set up on this server yet.'
                : linked
                  ? `Since ${new Date(linked).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`
                  : 'You’ll approve it on Twitch.'}
            </p>
          </div>
          {linked ? (
            confirming ? (
              <Button variant="danger" disabled={busy} onClick={() => act(async () => signedIn(await api<Me>('DELETE', '/api/auth/twitch')))}>
                Confirm unlink
              </Button>
            ) : (
              <Button variant="ghost" onClick={() => setConfirming(true)}>Unlink</Button>
            )
          ) : (
            enabled && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => act(async () => window.location.assign((await api<{ url: string }>('POST', '/api/auth/twitch/link')).url))}
              >
                {busy ? 'Opening Twitch…' : 'Link Twitch'}
              </Button>
            )
          )}
        </div>
        {result && <Notice tone={result.tone}>{result.text}</Notice>}
      </div>
    </Card>
  )
}

export default function AccountPage() {
  const { me, signedIn, ownsChannel } = useAuth()
  const [leaving, setLeaving] = useState<string | null>(null)
  const [leaveError, setLeaveError] = useState('')

  async function leave(tenantId: string) {
    setLeaveError('')
    try {
      signedIn(await api<Me>('POST', `/api/tenants/${tenantId}/leave`))
    } catch (err) {
      setLeaveError((err as Error).message)
    } finally {
      setLeaving(null)
    }
  }
  const [result, setResult] = useState<{ tone: 'error' | 'success'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [mismatch, setMismatch] = useState(false)

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const formEl = e.currentTarget
    const form = Object.fromEntries(new FormData(formEl)) as Record<string, string>
    if (form.new_password !== form.confirm) {
      setMismatch(true)
      return
    }
    setBusy(true)
    setResult(null)
    try {
      // The server starts a fresh session, so the new CSRF token replaces the old one.
      signedIn(await api<Me>('POST', '/api/auth/password', { current_password: form.current_password, new_password: form.new_password }))
      formEl.reset()
      setResult({ tone: 'success', text: 'Password changed. Other devices were signed out.' })
    } catch (err) {
      setResult({ tone: 'error', text: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }

  if (!me) return null
  return (
    <>
      <PageHeader title="Account" description="Your sign-in details." />
      <div className="grid items-start gap-6 lg:grid-cols-5">
        <div className="space-y-6 lg:col-span-2">
          <Card title="Profile">
            <dl className="divide-y divide-line text-[13px]">
              {[
                ['Name', me.display_name],
                ['Email', me.email],
                ...(me.is_platform_admin ? [['Server access', 'Administrator']] : []),
              ].map(([label, value]) => (
                <div key={label} className="flex justify-between gap-4 py-2.5 first:pt-0 last:pb-0">
                  <dt className="text-muted">{label}</dt>
                  <dd className="truncate text-right font-medium">{value}</dd>
                </div>
              ))}
            </dl>
          </Card>
          <TwitchSignInCard />
        </div>
        <Card title="Change password" description="Changing it signs you out everywhere else." className="lg:col-span-3">
          <form onSubmit={submit} className="space-y-4" onChange={() => setMismatch(false)}>
            <TextField label="Current password" name="current_password" type="password" required autoComplete="current-password" />
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField label="New password" name="new_password" type="password" required minLength={12} maxLength={200} autoComplete="new-password" hint="At least 12 characters." />
              <TextField
                label="Confirm new password"
                name="confirm"
                type="password"
                required
                autoComplete="new-password"
                error={mismatch ? 'The passwords don’t match.' : undefined}
              />
            </div>
            {result && <Notice tone={result.tone}>{result.text}</Notice>}
            <div className="flex justify-end">
              <Button type="submit" disabled={busy}>
                {busy ? 'Changing…' : 'Change password'}
              </Button>
            </div>
          </form>
        </Card>
        <Card
          title="Your channels"
          description="Your own channel, and the ones other streamers gave you access to."
          className="lg:col-span-5"
          bodyClassName="px-0 pb-1 pt-0"
          actions={!ownsChannel && <CardLink to="/new-channel">Create your own channel</CardLink>}
        >
          {leaveError && <div className="px-5 pb-3"><Notice tone="error">{leaveError}</Notice></div>}
          <ul className="divide-y divide-line border-t border-line">
            {me.memberships.map((m) => (
              <li key={m.tenant_id} className="flex min-h-14 items-center gap-4 px-5 py-3">
                <p className="min-w-0 flex-1 truncate text-[13px] font-medium">{m.tenant_name}</p>
                <Badge tone={m.role === 'streamer' ? 'accent' : 'neutral'}>{m.team_role ?? roleLabel[m.role]}</Badge>
                <div className="flex w-36 justify-end">
                  {m.role !== 'streamer' &&
                    (leaving === m.tenant_id ? (
                      <Button variant="danger" onClick={() => leave(m.tenant_id)}>Confirm leave</Button>
                    ) : (
                      <Button variant="ghost" onClick={() => setLeaving(m.tenant_id)}>Leave</Button>
                    ))}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </>
  )
}
