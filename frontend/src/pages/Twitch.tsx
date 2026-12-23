import { Bot, Radio } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router'
import { DiscordCard } from '../components/DiscordCard'
import { ChatSettingsCard } from '../components/LiveChat'
import { Button, Dot, Notice, PageHeader, cn } from '../components/ui'
import { api, timeAgo } from '../lib/api'
import { useAuth, useTenantPath } from '../lib/auth'

type Kind = 'broadcaster' | 'bot'

interface Connection {
  kind: Kind
  connected: boolean
  login: string | null
  scopes: string[]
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

const copy: Record<Kind, { step: string; title: string; description: string; icon: typeof Bot }> = {
  broadcaster: {
    step: 'Step 1',
    title: 'Your channel',
    description: 'Sign in with the account you stream on. This lets your Stream Assistant into your chat and lets it read and change your title and category and make clips.',
    icon: Radio,
  },
  bot: {
    step: 'Step 2',
    title: 'Chatbot account',
    description: 'Sign in with a separate account for Stream Assistant, so its messages don’t come from you.',
    icon: Bot,
  },
}

function StatusLine({ c }: { c: Connection }) {
  if (!c.connected) return <span className="flex items-center gap-2 text-[13px] text-muted"><Dot tone="neutral" /> Not connected</span>
  if (c.needs_reconnect) return <span className="flex items-center gap-2 text-[13px] text-amber-300"><Dot tone="warn" /> Reconnect needed</span>
  return <span className="flex items-center gap-2 text-[13px] text-emerald-300"><Dot tone="good" /> Connected</span>
}

export default function TwitchPage() {
  const path = useTenantPath()
  const { can } = useAuth()
  const canConnect = can('twitch')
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
    if (action === 'disconnect' && !confirm(`Disconnect this account? Your Stream Assistant stops using it right away.`)) return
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
  const dismiss = (
    <button className="ml-2 font-medium underline underline-offset-2" onClick={() => setParams({})}>
      Dismiss
    </button>
  )
  return (
    <>
      <PageHeader title="Twitch" description="Connect two Twitch accounts, then choose when your Stream Assistant replies in chat." />
      <div className="mb-6 space-y-3 empty:hidden">
        {flashConnected && <Notice tone="success">{flashConnected === 'bot' ? 'Chatbot' : 'Channel'} account connected.{dismiss}</Notice>}
        {flashError && <Notice tone="error">Couldn’t connect to Twitch: {flashError}{dismiss}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
        {!status.configured && (
          <Notice tone="warn">
            Twitch isn’t set up on the server yet. Create an app at dev.twitch.tv/console/apps with the redirect URL{' '}
            <code className="rounded bg-black/30 px-1 text-amber-50">{status.redirect_uri}</code>, then set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET.
          </Notice>
        )}
        {status.same_account && <Notice tone="warn">Both steps use the same Twitch account, so your Stream Assistant’s messages will look like yours. Use a separate account for the chatbot.</Notice>}
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        {(['broadcaster', 'bot'] as Kind[]).map((kind) => {
          const c = status[kind]
          const { step, title, description, icon: Icon } = copy[kind]
          return (
            <section key={kind} className="flex flex-col rounded-xl border border-line bg-panel">
              <div className="flex flex-1 flex-col p-5">
                <div className="flex items-start justify-between gap-4">
                  <div className={cn('grid size-10 place-items-center rounded-lg', c.connected ? 'bg-[#9146ff] text-white' : 'bg-[#9146ff]/15 text-[#b98cff]')}>
                    <Icon size={19} />
                  </div>
                  <StatusLine c={c} />
                </div>
                <p className="mt-4 text-xs font-medium text-faint">{step}</p>
                <h2 className="mt-0.5 text-[15px] font-semibold tracking-tight">{title}</h2>
                <p className="mt-1 min-h-10 text-[13px] text-muted">{description}</p>
                {c.connected && (
                  <dl className="mt-4 divide-y divide-line rounded-lg border border-line text-[13px]">
                    <div className="flex h-10 items-center justify-between px-3">
                      <dt className="text-muted">Account</dt>
                      <dd className="font-medium">{c.login}</dd>
                    </div>
                    <div className="flex h-10 items-center justify-between px-3">
                      <dt className="text-muted">Last checked</dt>
                      <dd>{c.last_validated_at ? timeAgo(c.last_validated_at) : '–'}</dd>
                    </div>
                  </dl>
                )}
                {c.problem && <div className="mt-3"><Notice tone="warn">{c.problem}</Notice></div>}
              </div>
              {canConnect && (
                <div className="flex flex-wrap gap-2 border-t border-line px-5 py-4">
                  {!c.connected || c.needs_reconnect ? (
                    <button
                      onClick={() => connect(kind)}
                      disabled={!status.configured || busy !== null}
                      className="inline-flex h-9 items-center gap-2 rounded-lg bg-[#9146ff] px-3.5 text-[13px] font-medium text-white hover:bg-[#7c2ff7] disabled:cursor-not-allowed disabled:bg-panel-2 disabled:text-faint"
                    >
                      {c.connected ? 'Reconnect' : 'Connect with Twitch'}
                    </button>
                  ) : (
                    <>
                      <Button variant="secondary" onClick={() => run(kind, 'check')} disabled={busy !== null}>Check connection</Button>
                      <Button variant="ghost" onClick={() => connect(kind)} disabled={busy !== null}>Use a different account</Button>
                      <Button variant="danger" className="ml-auto" onClick={() => run(kind, 'disconnect')} disabled={busy !== null}>Disconnect</Button>
                    </>
                  )}
                </div>
              )}
            </section>
          )
        })}
      </div>
      <div className="mt-6 space-y-6">
        <ChatSettingsCard />
        <DiscordCard />
      </div>
    </>
  )
}
