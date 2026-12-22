import { CheckCircle2, CircleAlert, CircleDashed } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router'
import { Badge, Button, Card, Notice, PageHeader } from '../components/ui'
import { api } from '../lib/api'
import { useAuth, useTenantPath } from '../lib/auth'

type Kind = 'broadcaster' | 'bot'

interface Connection {
  kind: Kind
  connected: boolean
  login: string | null
  scopes: string[]
  missing_scopes: string[]
  needs_reconnect: boolean
  problem: string | null
  last_validated_at: string | null
}

interface TwitchStatus {
  configured: boolean
  redirect_uri: string
  broadcaster: Connection
  bot: Connection
  same_account: boolean
}

const copy: Record<Kind, { title: string; description: string; signInAs: string }> = {
  broadcaster: {
    title: 'Broadcaster account',
    description: 'Your channel. Connecting it lets the bot account work in your chat.',
    signInAs: 'Sign in to Twitch as your main streaming account.',
  },
  bot: {
    title: 'Chatbot account',
    description: 'The separate Twitch account your assistant chats as, so replies don’t come from you.',
    signInAs: 'Sign in to Twitch as the bot account. Twitch will show an account picker; switch accounts there if needed.',
  },
}

export default function TwitchPage() {
  const path = useTenantPath()
  const { me } = useAuth()
  const isStreamer = me?.memberships[0]?.role === 'streamer' || me?.is_platform_admin
  const [params, setParams] = useSearchParams()
  const [status, setStatus] = useState<TwitchStatus | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(() => api<TwitchStatus>('GET', path('/twitch')).then(setStatus), [path])
  useEffect(() => {
    load()
  }, [load])

  const flashError = params.get('error')
  const flashConnected = params.get('connected') as Kind | null

  async function connect(kind: Kind) {
    setBusy(kind)
    setError('')
    try {
      const { authorize_url } = await api<{ authorize_url: string }>('POST', path(`/twitch/${kind}/connect`))
      window.location.assign(authorize_url)
    } catch (err) {
      setError((err as Error).message)
      setBusy(null)
    }
  }

  async function run(kind: Kind, action: 'check' | 'disconnect') {
    if (action === 'disconnect' && !confirm(`Disconnect the ${kind} account? The assistant stops using it right away.`)) return
    setBusy(kind)
    setError('')
    try {
      if (action === 'check') await api('POST', path(`/twitch/${kind}/check`))
      else await api('DELETE', path(`/twitch/${kind}`))
      await load()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(null)
    }
  }

  if (!status) return null
  return (
    <>
      <PageHeader
        title="Twitch"
        description="Connect two accounts: your broadcaster account, and a separate account the assistant speaks as. Chat reading and replies arrive in Phase 3."
      />
      <div className="mb-4 space-y-3">
        {flashConnected && (
          <Notice tone="success">
            {flashConnected === 'bot' ? 'Chatbot' : 'Broadcaster'} account connected.{' '}
            <button className="underline" onClick={() => setParams({})}>
              Dismiss
            </button>
          </Notice>
        )}
        {flashError && (
          <Notice tone="error">
            {flashError}{' '}
            <button className="underline" onClick={() => setParams({})}>
              Dismiss
            </button>
          </Notice>
        )}
        {error && <Notice tone="error">{error}</Notice>}
        {!status.configured && (
          <Notice tone="warn">
            Twitch isn’t set up on the server yet. Create an application at dev.twitch.tv/console/apps with the OAuth
            redirect URL <code className="text-text">{status.redirect_uri}</code>, then set TWITCH_CLIENT_ID and
            TWITCH_CLIENT_SECRET.
          </Notice>
        )}
        {status.same_account && (
          <Notice tone="warn">
            Both connections use the same Twitch account, so the assistant’s messages will appear to come from you.
            Connect a separate account as the chatbot.
          </Notice>
        )}
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        {(['broadcaster', 'bot'] as Kind[]).map((kind) => {
          const c = status[kind]
          return (
            <Card
              key={kind}
              title={copy[kind].title}
              description={copy[kind].description}
              actions={
                !c.connected ? (
                  <Badge>
                    <CircleDashed size={12} /> Not connected
                  </Badge>
                ) : c.needs_reconnect ? (
                  <Badge tone="warn">
                    <CircleAlert size={12} /> Reconnect needed
                  </Badge>
                ) : (
                  <Badge tone="good">
                    <CheckCircle2 size={12} /> Connected
                  </Badge>
                )
              }
            >
              {c.connected ? (
                <dl className="space-y-2 text-sm">
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted">Account</dt>
                    <dd className="font-medium">{c.login}</dd>
                  </div>
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted">Permissions</dt>
                    <dd className="text-right font-mono text-xs">{c.scopes.join(' ')}</dd>
                  </div>
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted">Last checked with Twitch</dt>
                    <dd>{c.last_validated_at ? new Date(c.last_validated_at).toLocaleString() : '–'}</dd>
                  </div>
                  {c.problem && <Notice tone="warn">{c.problem}</Notice>}
                </dl>
              ) : (
                <p className="text-sm text-muted">{copy[kind].signInAs}</p>
              )}
              {isStreamer && (
                <div className="mt-5 flex flex-wrap gap-2">
                  <Button onClick={() => connect(kind)} disabled={!status.configured || busy !== null} variant={c.connected && !c.needs_reconnect ? 'secondary' : 'primary'}>
                    {c.connected ? (c.needs_reconnect ? 'Reconnect' : 'Connect a different account') : 'Connect with Twitch'}
                  </Button>
                  {c.connected && (
                    <>
                      <Button variant="secondary" onClick={() => run(kind, 'check')} disabled={busy !== null}>
                        Check connection
                      </Button>
                      <Button variant="danger" onClick={() => run(kind, 'disconnect')} disabled={busy !== null}>
                        Disconnect
                      </Button>
                    </>
                  )}
                </div>
              )}
            </Card>
          )
        })}
      </div>
    </>
  )
}
