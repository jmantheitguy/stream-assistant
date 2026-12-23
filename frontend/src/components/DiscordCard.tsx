import { Hash } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router'
import { api, timeAgo, type DiscordStatus } from '../lib/api'
import { useAuth, useTenantPath } from '../lib/auth'
import { Button, Card, Dot, Notice } from './ui'

/** Discord's mark, in its brand color. */
function DiscordGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden className="shrink-0 text-[#5865F2]">
      <path
        fill="currentColor"
        d="M20.32 4.37a19.8 19.8 0 0 0-4.89-1.52.07.07 0 0 0-.08.04c-.21.38-.44.87-.61 1.25a18.27 18.27 0 0 0-5.49 0 12.64 12.64 0 0 0-.62-1.25.08.08 0 0 0-.08-.04 19.74 19.74 0 0 0-4.89 1.52.07.07 0 0 0-.03.03C.53 9.05-.32 13.58.1 18.06a.08.08 0 0 0 .03.06 19.9 19.9 0 0 0 5.99 3.03.08.08 0 0 0 .08-.03c.46-.63.87-1.3 1.23-1.99a.08.08 0 0 0-.04-.11 13.1 13.1 0 0 1-1.87-.89.08.08 0 0 1-.01-.13l.37-.29a.07.07 0 0 1 .08-.01c3.93 1.79 8.18 1.79 12.07 0a.07.07 0 0 1 .08.01l.37.29a.08.08 0 0 1-.01.13c-.6.35-1.22.65-1.87.89a.08.08 0 0 0-.04.11c.36.7.78 1.36 1.23 1.99a.08.08 0 0 0 .08.03 19.84 19.84 0 0 0 6-3.03.08.08 0 0 0 .03-.05c.5-5.18-.84-9.67-3.55-13.66a.06.06 0 0 0-.03-.03ZM8.02 15.33c-1.18 0-2.16-1.09-2.16-2.42s.96-2.42 2.16-2.42c1.21 0 2.18 1.1 2.16 2.42 0 1.33-.96 2.42-2.16 2.42Zm7.97 0c-1.18 0-2.15-1.09-2.15-2.42s.95-2.42 2.15-2.42c1.21 0 2.18 1.1 2.16 2.42 0 1.33-.95 2.42-2.16 2.42Z"
      />
    </svg>
  )
}

/** The Twitch page's Discord card: add the bot to your server, then pick the clips channel. */
export function DiscordCard() {
  const path = useTenantPath()
  const { can } = useAuth()
  const canEdit = can('discord')
  const [params, setParams] = useSearchParams()
  const [status, setStatus] = useState<DiscordStatus | null>(null)
  const [channels, setChannels] = useState<{ id: string; name: string }[] | null>(null)
  const [choice, setChoice] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)

  const load = useCallback(() => api<DiscordStatus>('GET', path('/discord')).then((s) => (setStatus(s), setChoice(s.channel_id ?? ''), setName(s.bot_name ?? ''), s)), [path])
  useEffect(() => {
    load().then((s) => {
      if (s.connected && canEdit) api<{ id: string; name: string }[]>('GET', path('/discord/channels')).then(setChannels, (err) => setMessage({ tone: 'error', text: err.message }))
    })
  }, [load, path, canEdit])

  async function act(fn: () => Promise<string | void>) {
    setBusy(true)
    setMessage(null)
    try {
      const text = await fn()
      if (text) setMessage({ tone: 'success', text })
    } catch (err) {
      setMessage({ tone: 'error', text: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }
  const addBot = () =>
    act(async () => {
      const { authorize_url } = await api<{ authorize_url: string }>('POST', path('/discord/connect'))
      window.location.assign(authorize_url)
    })

  if (!status || !status.configured) return null
  const flash = params.get('discord') === 'connected' ? 'The bot joined your server. Now choose the channel for clips.' : null
  const flashError = params.get('discord_error')
  const dismiss = (
    <button className="ml-2 font-medium underline underline-offset-2" onClick={() => setParams({})}>
      Dismiss
    </button>
  )
  const ready = status.connected && status.channel_id
  return (
    <section id="discord" className="scroll-mt-6">
      <Card
        title={
          <span className="flex items-center gap-2">
            <DiscordGlyph /> Post clips to Discord
          </span>
        }
        description="Add the Stream Assistant bot to your own Discord server. Every clip made from chat gets posted to the channel you choose."
        actions={
          !status.connected ? (
            <span className="flex items-center gap-2 text-[13px] text-muted"><Dot tone="neutral" /> Not added</span>
          ) : status.problem ? (
            <span className="flex items-center gap-2 text-[13px] text-amber-300"><Dot tone="warn" /> Needs attention</span>
          ) : ready ? (
            <span className="flex items-center gap-2 text-[13px] text-emerald-300"><Dot tone="good" /> Posting to #{status.channel_name}</span>
          ) : (
            <span className="flex items-center gap-2 text-[13px] text-amber-300"><Dot tone="warn" /> Choose a channel</span>
          )
        }
      >
        <div className="space-y-4">
          {flash && <Notice tone="success">{flash}{dismiss}</Notice>}
          {flashError && <Notice tone="error">Couldn’t add the bot: {flashError}{dismiss}</Notice>}
          {!status.connected ? (
            canEdit ? (
              <div className="flex flex-wrap items-center gap-3">
                <button
                  onClick={addBot}
                  disabled={busy}
                  className="inline-flex h-9 items-center gap-2 rounded-lg bg-[#5865F2] px-3.5 text-[13px] font-medium text-white hover:bg-[#4752c4] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  Add to Discord
                </button>
                <p className="text-xs text-muted">You need the Manage Server permission in the Discord server you pick.</p>
              </div>
            ) : (
              <p className="text-[13px] text-muted">No Discord server yet. Someone with Discord access can add the bot.</p>
            )
          ) : (
            <>
              <dl className="grid gap-px overflow-hidden rounded-lg border border-line bg-line text-[13px] sm:grid-cols-3">
                <div className="bg-panel px-3 py-2.5">
                  <dt className="text-xs text-muted">Server</dt>
                  <dd className="mt-0.5 truncate font-medium">{status.guild_name}</dd>
                </div>
                <div className="bg-panel px-3 py-2.5">
                  <dt className="text-xs text-muted">Clips channel</dt>
                  <dd className="mt-0.5 truncate font-medium">{status.channel_name ? `#${status.channel_name}` : 'Not chosen'}</dd>
                </div>
                <div className="bg-panel px-3 py-2.5">
                  <dt className="text-xs text-muted">Last clip posted</dt>
                  <dd className="mt-0.5 font-medium">{status.last_posted_at ? timeAgo(status.last_posted_at) : 'None yet'}</dd>
                </div>
              </dl>
              {status.problem && <Notice tone="warn">The last post failed: {status.problem}</Notice>}
              {canEdit && (
                <div className="flex flex-wrap items-end gap-2">
                  <label className="min-w-0 flex-1 sm:max-w-xs">
                    <span className="mb-1.5 block text-[13px] font-medium">Channel for clips</span>
                    <span className="relative block">
                      <Hash size={14} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
                      <select
                        value={choice}
                        onChange={(e) => setChoice(e.target.value)}
                        disabled={!channels}
                        className="h-9 w-full appearance-none rounded-lg border border-line-strong bg-bg pr-3 pl-8 text-[13px] text-text hover:border-faint focus:border-accent focus:outline-none"
                      >
                        {!choice && <option value="">{channels ? 'Choose a channel' : 'Loading channels…'}</option>}
                        {channels?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </select>
                    </span>
                  </label>
                  <Button
                    disabled={busy || !choice || choice === status.channel_id}
                    onClick={() =>
                      act(async () => {
                        setStatus(await api<DiscordStatus>('PUT', path('/discord/channel'), { channel_id: choice }))
                        return 'Saved. New clips will post there.'
                      })
                    }
                  >
                    Save channel
                  </Button>
                  {status.channel_id && (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() =>
                        act(async () => {
                          setStatus(await api<DiscordStatus>('POST', path('/discord/test')))
                          return `Sent a test message to #${status.channel_name}.`
                        })
                      }
                    >
                      Send test message
                    </Button>
                  )}
                  <span className="flex-1" />
                  <Button variant="ghost" disabled={busy} onClick={addBot}>Use a different server</Button>
                  <Button
                    variant="danger"
                    disabled={busy}
                    onClick={() =>
                      act(async () => {
                        if (!confirm('Remove the bot from this Discord server? Clips stop posting there.')) return
                        await api('DELETE', path('/discord'))
                        setChannels(null)
                        await load()
                      })
                    }
                  >
                    Remove
                  </Button>
                </div>
              )}
              {canEdit && <p className="text-xs text-muted">Channels the bot can’t see won’t accept posts. Use the test message to check, and give the bot View Channel and Send Messages there if it fails.</p>}
              {canEdit && (
                <div className="flex flex-wrap items-end gap-2 border-t border-line pt-4">
                  <label className="min-w-0 flex-1 sm:max-w-xs">
                    <span className="mb-1.5 block text-[13px] font-medium">Bot name in {status.guild_name}</span>
                    <input
                      value={name}
                      maxLength={32}
                      placeholder="Stream Assistant"
                      onChange={(e) => setName(e.target.value)}
                      className="h-9 w-full rounded-lg border border-line-strong bg-bg px-3 text-[13px] text-text placeholder:text-faint hover:border-faint focus:border-accent focus:outline-none"
                    />
                  </label>
                  <Button
                    disabled={busy || name.trim() === (status.bot_name ?? '')}
                    onClick={() =>
                      act(async () => {
                        const next = await api<DiscordStatus>('PUT', path('/discord/bot-name'), { name })
                        setStatus(next)
                        setName(next.bot_name ?? '')
                        return next.bot_name ? `The bot is now called ${next.bot_name} in ${next.guild_name}.` : `The bot uses its own name, Stream Assistant, in ${next.guild_name} again.`
                      })
                    }
                  >
                    Save name
                  </Button>
                </div>
              )}
              {canEdit && <p className="text-xs text-muted">Only changes the name in this Discord server. Leave it empty to use Stream Assistant.</p>}
            </>
          )}
          {message && <Notice tone={message.tone}>{message.text}</Notice>}
        </div>
      </Card>
    </section>
  )
}
