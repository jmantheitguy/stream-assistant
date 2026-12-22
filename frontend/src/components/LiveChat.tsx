import { MessagesSquare, Pause, Play } from 'lucide-react'
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import { api, fullTime, timeAgo, type ChatLine, type ChatSettings, type ChatStatus } from '../lib/api'
import { useAuth, useTenantPath } from '../lib/auth'
import { Badge, Button, Card, Dot, Notice, Switch, TextArea, TextField, cn } from './ui'

const uptime = (iso: string) => {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000))
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

/** One line about where live chat stands, and the next step when something is missing. */
function describe(s: ChatStatus): { tone: 'good' | 'warn' | 'bad' | 'neutral'; text: ReactNode } {
  const twitchLink = (label: string) => (
    <Link to="/twitch" className="font-medium text-violet-300 hover:text-violet-200">
      {label}
    </Link>
  )
  switch (s.state) {
    case 'unavailable':
      return { tone: 'neutral', text: 'Twitch isn’t set up on this server yet.' }
    case 'needs_accounts':
      return { tone: 'neutral', text: <>Connect your channel and chatbot accounts first. {twitchLink('Go to Twitch')}</> }
    case 'needs_reconnect':
      return { tone: 'warn', text: <>A Twitch account needs reconnecting. {twitchLink('Fix it')}</> }
    case 'off':
      return { tone: 'neutral', text: `Off. Your co-host isn’t reading ${s.channel_login ? `#${s.channel_login}` : 'chat'}.` }
    case 'connecting':
      return { tone: 'warn', text: s.detail ? `Reconnecting to chat… (${s.detail})` : 'Connecting to chat…' }
    case 'error':
      return { tone: 'bad', text: `Can’t read chat: ${s.detail ?? 'unknown error'}. Retrying.` }
    case 'connected':
      return s.paused_until
        ? { tone: 'warn', text: `Paused until ${clock(s.paused_until)}. Still reading #${s.channel_login}.` }
        : { tone: 'good', text: `Replying in #${s.channel_login} as ${s.bot_login}.` }
  }
}

/** The overview's live chat card: on/off, pause, and the latest messages. */
export function LiveChatCard({ className }: { className?: string }) {
  const path = useTenantPath()
  const { canEdit } = useAuth()
  const [status, setStatus] = useState<ChatStatus | null>(null)
  const [lines, setLines] = useState<ChatLine[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(() => {
    api<ChatStatus>('GET', path('/chat')).then(setStatus)
    api<ChatLine[]>('GET', path('/chat/recent')).then((l) => setLines(l.slice(-6)))
  }, [path])
  useEffect(() => {
    load()
    const t = setInterval(load, 10_000)
    return () => clearInterval(t)
  }, [load])

  async function act(action: () => Promise<ChatStatus>) {
    setBusy(true)
    setError('')
    try {
      setStatus(await action())
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (!status) return null
  const ready = !['unavailable', 'needs_accounts', 'needs_reconnect'].includes(status.state)
  const { tone, text } = describe(status)
  const live = status.settings.enabled && ready
  return (
    <Card
      title="Live chat"
      className={className}
      actions={
        <label className="flex items-center gap-3 text-[13px] text-muted">
          {status.settings.enabled ? 'On' : 'Off'}
          <Switch
            label="Reply in Twitch chat"
            checked={status.settings.enabled}
            disabled={!canEdit || busy || (!ready && !status.settings.enabled)}
            onChange={(enabled) => act(() => api<ChatStatus>('PUT', path('/chat'), { ...status.settings, enabled }))}
          />
        </label>
      }
    >
      <div className={cn('grid gap-6', (ready || lines.length > 0) && 'lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]')}>
        <div className="space-y-4">
          <p className="flex items-start gap-2.5 text-[13px] leading-5">
            <span className="mt-[7px] flex"><Dot tone={tone} /></span>
            <span>{text}</span>
          </p>
          {error && <p className="text-[13px] text-red-300">{error}</p>}
          {live && canEdit && (
            <div className="flex flex-wrap gap-2">
              {status.paused_until ? (
                <Button variant="secondary" disabled={busy} onClick={() => act(() => api<ChatStatus>('POST', path('/chat/resume')))}>
                  <Play size={14} /> Resume now
                </Button>
              ) : (
                <Button variant="secondary" disabled={busy} onClick={() => act(() => api<ChatStatus>('POST', path('/chat/pause'), { minutes: 10 }))}>
                  <Pause size={14} /> Pause 10 minutes
                </Button>
              )}
              <Link to="/twitch#chat-replies" className="inline-flex h-9 items-center px-2 text-[13px] font-medium text-violet-300 hover:text-violet-200">
                Reply settings
              </Link>
            </div>
          )}
          {status.stream && (
            <dl className="space-y-1 rounded-lg border border-line bg-panel-2/40 px-3 py-2.5 text-[13px]">
              <div className="flex gap-2">
                <dt className="w-16 shrink-0 text-muted">Title</dt>
                <dd className="min-w-0 truncate" title={status.stream.title}>{status.stream.title || '–'}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="w-16 shrink-0 text-muted">Category</dt>
                <dd className="min-w-0 truncate">{status.stream.category || '–'}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="w-16 shrink-0 text-muted">Stream</dt>
                <dd>
                  {status.stream.live && status.stream.started_at
                    ? `Live for ${uptime(status.stream.started_at)}${status.stream.viewers != null ? ` · ${status.stream.viewers} watching` : ''}`
                    : 'Offline'}
                </dd>
              </div>
            </dl>
          )}
          {live && (
            <p className="text-xs text-muted">
              Answers when someone mentions @{status.bot_login} or replies to it
              {status.settings.random_reply_pct > 0 ? `, and joins in on about ${status.settings.random_reply_pct}% of other messages` : ''}.
            </p>
          )}
        </div>
        {lines.length > 0 ? (
          <ul className="space-y-2" aria-label="Latest chat messages">
            {lines.map((l) => (
              <li key={l.id} className="flex items-baseline gap-2 text-[13px] leading-5">
                <span className={l.from_assistant ? 'shrink-0 font-semibold text-violet-300' : 'shrink-0 font-medium text-text/90'}>{l.author}</span>
                <span className="min-w-0 flex-1 truncate text-muted" title={l.text}>{l.text}</span>
                {l.from_assistant && l.delivery_error && <Badge tone="warn">Not posted</Badge>}
                <span className="shrink-0 text-xs text-faint tabular-nums" title={fullTime(l.created_at)}>{timeAgo(l.created_at)}</span>
              </li>
            ))}
          </ul>
        ) : (
          ready && (
            <p className="flex items-center gap-2 self-start rounded-lg border border-dashed border-line-strong px-3 py-2.5 text-xs text-muted">
              <MessagesSquare size={14} className="shrink-0 text-faint" />
              Messages from your Twitch chat and your co-host’s replies show up here.
            </p>
          )
        )}
      </div>
    </Card>
  )
}

const toSettings = (form: FormData, base: ChatSettings): ChatSettings => ({
  ...base,
  random_reply_pct: Number(form.get('random_reply_pct')),
  cooldown_seconds: Number(form.get('cooldown_seconds')),
  user_cooldown_seconds: Number(form.get('user_cooldown_seconds')),
  ignored_users: String(form.get('ignored_users'))
    .split(/[\s,]+/)
    .map((u) => u.trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean),
})

/** The Twitch page's reply settings: when the co-host speaks up, and who it ignores. */
export function ChatSettingsCard() {
  const path = useTenantPath()
  const { canEdit } = useAuth()
  const [status, setStatus] = useState<ChatStatus | null>(null)
  const [mentions, setMentions] = useState(true)
  const [modsEdit, setModsEdit] = useState(true)
  const [result, setResult] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api<ChatStatus>('GET', path('/chat')).then((s) => {
      setStatus(s)
      setMentions(s.settings.reply_to_mentions)
      setModsEdit(s.settings.mods_can_edit_stream)
    })
  }, [path])

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!status) return
    setBusy(true)
    setResult(null)
    try {
      const next = await api<ChatStatus>('PUT', path('/chat'), { ...toSettings(new FormData(e.currentTarget), status.settings), reply_to_mentions: mentions, mods_can_edit_stream: modsEdit })
      setStatus(next)
      setResult({ tone: 'success', text: 'Saved. Changes apply to the next message.' })
    } catch (err) {
      setResult({ tone: 'error', text: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }

  if (!status) return null
  const s = status.settings
  return (
    <section id="chat-replies" className="scroll-mt-6">
      <Card title="Chat replies" description="When your co-host speaks up in chat. Turn replies on or off from the overview.">
        <form onSubmit={submit} className="space-y-5">
          <fieldset disabled={!canEdit} className="space-y-5">
            <div className="flex items-start justify-between gap-6">
              <div>
                <p className="text-[13px] font-medium">Answer mentions</p>
                <p className="mt-0.5 text-xs text-muted">
                  Reply when someone writes @{status.bot_login ?? 'yourbot'} or replies to one of its messages.
                </p>
              </div>
              <Switch label="Answer mentions" checked={mentions} onChange={setMentions} disabled={!canEdit} />
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <TextField
                label="Join in on other messages"
                name="random_reply_pct"
                type="number"
                min={0}
                max={50}
                required
                defaultValue={s.random_reply_pct}
                hint="Percent of messages. 0 turns it off; 5 is about 1 in 20."
              />
              <TextField
                label="Wait between unprompted replies"
                name="cooldown_seconds"
                type="number"
                min={5}
                max={3600}
                required
                defaultValue={s.cooldown_seconds}
                hint="Seconds."
              />
              <TextField
                label="Wait before answering the same viewer"
                name="user_cooldown_seconds"
                type="number"
                min={0}
                max={3600}
                required
                defaultValue={s.user_cooldown_seconds}
                hint="Seconds, also for mentions."
              />
            </div>
            <div className="space-y-3 rounded-lg border border-line px-4 py-3.5">
              <div className="flex items-start justify-between gap-6">
                <div>
                  <p className="text-[13px] font-medium">Change the title and category, and make clips, from chat</p>
                  <p className="mt-0.5 text-xs text-muted">
                    You can always do this. Turn this on to let your Twitch moderators do it too. Viewers never can.
                  </p>
                </div>
                <Switch label="Let moderators change the title and category and make clips" checked={modsEdit} onChange={setModsEdit} disabled={!canEdit} />
              </div>
              <ul className="space-y-1 font-mono text-[12px] text-text/90">
                <li>@{status.bot_login ?? 'yourbot'} title Road to 100 followers</li>
                <li>@{status.bot_login ?? 'yourbot'} category Just Chatting</li>
                <li>@{status.bot_login ?? 'yourbot'} clip</li>
              </ul>
              <p className="text-xs text-muted">Leave the text off a title or category to see the current one. The bot confirms in chat once Twitch accepts the change, and posts each clip’s link once Twitch has made it. Clips work while you’re live.</p>
              {status.channel_login && !status.can_edit_stream && (
                <Notice tone="warn">
                  Reconnect your channel account above to allow this. Twitch needs more permissions to change your title and category and make clips.
                </Notice>
              )}
            </div>
            <TextArea
              label="Ignored users"
              name="ignored_users"
              rows={3}
              defaultValue={s.ignored_users.join(', ')}
              hint="Twitch usernames, separated by commas or spaces. Their messages are skipped entirely. Messages starting with ! are always skipped."
            />
          </fieldset>
          {result && <Notice tone={result.tone}>{result.text}</Notice>}
          {canEdit && (
            <div className="flex justify-end">
              <Button type="submit" disabled={busy}>
                {busy ? 'Saving…' : 'Save reply settings'}
              </Button>
            </div>
          )}
        </form>
      </Card>
    </section>
  )
}
