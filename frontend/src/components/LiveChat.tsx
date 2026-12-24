import { MessagesSquare, Pause, Play, Plus, X } from 'lucide-react'
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import { api, COMMANDS, fullTime, LEVELS, timeAgo, type ChatAccess, type ChatLine, type ChatRule, type ChatSettings, type ChatStatus, type Command, type Level } from '../lib/api'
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
      return { tone: 'neutral', text: `Off. Your Stream Assistant isn’t reading ${s.channel_login ? `#${s.channel_login}` : 'chat'}.` }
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
  const { can } = useAuth()
  const canEdit = can('live_chat')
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
              Messages from your Twitch chat and your Stream Assistant’s replies show up here.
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

/** The Twitch page's reply settings: when Stream Assistant speaks up, and who it ignores. */
export function ChatSettingsCard() {
  const path = useTenantPath()
  const { can } = useAuth()
  const canEdit = can('live_chat')
  const [status, setStatus] = useState<ChatStatus | null>(null)
  const [mentions, setMentions] = useState(true)
  const [sharedChat, setSharedChat] = useState(false)
  const [shoutouts, setShoutouts] = useState(false)
  const [raids, setRaids] = useState(false)
  const [access, setAccess] = useState<ChatAccess | null>(null)
  const [result, setResult] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api<ChatStatus>('GET', path('/chat')).then((s) => {
      setStatus(s)
      setMentions(s.settings.reply_to_mentions)
      setSharedChat(s.settings.reply_to_shared_chat)
      setShoutouts(s.settings.shoutouts_enabled)
      setRaids(s.settings.auto_shoutout_raids)
      setAccess(s.settings.access)
    })
  }, [path])

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!status) return
    setBusy(true)
    setResult(null)
    try {
      const next = await api<ChatStatus>('PUT', path('/chat'), { ...toSettings(new FormData(e.currentTarget), status.settings), reply_to_mentions: mentions, reply_to_shared_chat: sharedChat, shoutouts_enabled: shoutouts, auto_shoutout_raids: raids, access })
      setStatus(next)
      setAccess(next.settings.access)
      setResult({ tone: 'success', text: 'Saved. Changes apply to the next message.' })
    } catch (err) {
      setResult({ tone: 'error', text: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }

  if (!status || !access) return null
  const s = status.settings
  return (
    <section id="chat-replies" className="scroll-mt-6">
      <Card title="Chat replies" description="When your Stream Assistant speaks up in chat. Turn replies on or off from the overview.">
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
            <div className="flex items-start justify-between gap-6">
              <div>
                <p className="text-[13px] font-medium">Answer collab viewers in Shared Chat</p>
                <p className="mt-0.5 text-xs text-muted">
                  During a Twitch Shared Chat, also reply to people chatting from your partners’ channels. They can’t use clip, title, category, or shoutout commands either way.
                </p>
              </div>
              <Switch label="Answer collab viewers in Shared Chat" checked={sharedChat} onChange={setSharedChat} disabled={!canEdit} />
            </div>
            <div className="flex items-start justify-between gap-6">
              <div>
                <p className="text-[13px] font-medium">Shoutouts</p>
                <p className="mt-0.5 text-xs text-muted">
                  Let people you allow below write @{status.bot_login ?? 'yourbot'} shoutout @name. The bot posts where to find that channel and what they last streamed, and shows Twitch’s shoutout card while you’re live.
                </p>
              </div>
              <Switch label="Shoutouts" checked={shoutouts} onChange={setShoutouts} disabled={!canEdit} />
            </div>
            <div className="flex items-start justify-between gap-6">
              <div>
                <p className={`text-[13px] font-medium ${shoutouts ? '' : 'text-muted'}`}>Shout out raiders</p>
                <p className="mt-0.5 text-xs text-muted">When someone raids you, thank them and shout them out automatically. Needs shoutouts on.</p>
              </div>
              <Switch label="Shout out raiders" checked={shoutouts && raids} onChange={setRaids} disabled={!canEdit || !shoutouts} />
            </div>
            {shoutouts && status.channel_login && !status.can_shoutout && (
              <Notice tone="warn">Reconnect your channel account above to show Twitch’s shoutout card. Until then, shoutouts are a chat message only.</Notice>
            )}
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
            <CommandAccess access={access} onChange={setAccess} roles={status.roles} bot={status.bot_login ?? 'yourbot'} disabled={!canEdit} />
            {status.channel_login && !status.can_edit_stream && (
              <Notice tone="warn">
                Reconnect your channel account above to use the title, category, and clip commands. Twitch needs more permissions for them.
              </Notice>
            )}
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

const LEVEL_LABEL: Record<Level, string> = {
  broadcaster: 'Only you',
  moderator: 'Moderators',
  vip: 'VIPs and moderators',
  subscriber: 'Subscribers, VIPs, and mods',
  everyone: 'Everyone',
}

const COMMAND_INFO: Record<Command, { name: string; example: (bot: string) => string }> = {
  replies: { name: 'Talk to Stream Assistant', example: (bot) => `@${bot} how's the run going?` },
  title: { name: 'Change the title', example: (bot) => `@${bot} title Road to 100 followers` },
  category: { name: 'Change the category', example: (bot) => `@${bot} category Just Chatting` },
  clip: { name: 'Make a clip', example: (bot) => `@${bot} clip` },
  shoutout: { name: 'Shout out a channel', example: (bot) => `@${bot} shoutout @friend` },
  vts: { name: 'VTube Studio reaction', example: (bot) => `@${bot} vts Spin` },
}

const selectClass =
  'h-8 rounded-lg border border-line-strong bg-bg px-2 text-[13px] text-text hover:border-faint focus:border-accent focus:outline-none disabled:opacity-60'

/** Who a rule lets in: a Twitch audience, plus anyone in the chosen custom roles. */
function RulePicker({ rule, onChange, roles, label, disabled }: { rule: ChatRule; onChange: (r: ChatRule) => void; roles: ChatStatus['roles']; label: string; disabled: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <select aria-label={`Who can ${label}`} value={rule.level} disabled={disabled} onChange={(e) => onChange({ ...rule, level: e.target.value as Level })} className={selectClass}>
        {LEVELS.map((l) => <option key={l} value={l}>{LEVEL_LABEL[l]}</option>)}
      </select>
      {rule.level !== 'everyone' &&
        roles.map((r) => {
          const on = rule.roles.includes(r.id)
          return (
            <button
              key={r.id}
              type="button"
              aria-pressed={on}
              disabled={disabled}
              onClick={() => onChange({ ...rule, roles: on ? rule.roles.filter((x) => x !== r.id) : [...rule.roles, r.id] })}
              className={cn(
                'inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs font-medium',
                on ? 'border-violet-400/40 bg-violet-500/15 text-violet-200' : 'border-dashed border-line-strong text-muted hover:text-text',
              )}
            >
              {on ? '' : '+ '}{r.name}
            </button>
          )
        })}
    </div>
  )
}

const OWN = '__own'

/** Per-command rules, and groups of commands that share one rule. */
function CommandAccess({ access, onChange, roles, bot, disabled }: { access: ChatAccess; onChange: (a: ChatAccess) => void; roles: ChatStatus['roles']; bot: string; disabled: boolean }) {
  const setCommand = (c: Command, next: Partial<ChatAccess['commands'][Command]>) =>
    onChange({ ...access, commands: { ...access.commands, [c]: { ...access.commands[c], ...next } } })
  const setGroup = (id: string, next: Partial<ChatAccess['groups'][number]>) =>
    onChange({ ...access, groups: access.groups.map((g) => (g.id === id ? { ...g, ...next } : g)) })
  const addGroup = () => {
    const id = `group-${Math.random().toString(36).slice(2, 8)}`
    onChange({ ...access, groups: [...access.groups, { id, name: `Group ${access.groups.length + 1}`, rule: { level: 'moderator', roles: [] } }] })
  }
  // Commands in a removed group keep its rule as their own.
  const removeGroup = (id: string) => {
    const g = access.groups.find((x) => x.id === id)!
    const commands = Object.fromEntries(
      COMMANDS.map((c) => [c, access.commands[c].group === id ? { group: null, rule: g.rule } : access.commands[c]]),
    ) as ChatAccess['commands']
    onChange({ groups: access.groups.filter((x) => x.id !== id), commands })
  }

  return (
    <div className="space-y-4 rounded-lg border border-line px-4 py-3.5">
      <div>
        <p className="text-[13px] font-medium">Who can use each command</p>
        <p className="mt-0.5 text-xs text-muted">
          You can always use every command. Each audience includes the ones above it in the list.{' '}
          {roles.length ? 'Custom roles add the Twitch usernames in them.' : 'Custom roles you make on the Team page show up here too.'}
        </p>
      </div>
      <ul className="divide-y divide-line">
        {COMMANDS.map((c) => {
          const entry = access.commands[c]
          const group = access.groups.find((g) => g.id === entry.group)
          return (
            <li key={c} className="grid gap-2 py-3 first:pt-0 last:pb-0 sm:grid-cols-[minmax(0,1fr)_170px_minmax(0,1.4fr)] sm:items-center sm:gap-4">
              <div className="min-w-0">
                <p className="text-[13px] font-medium">{COMMAND_INFO[c].name}</p>
                <p className="truncate font-mono text-[11px] text-muted">{COMMAND_INFO[c].example(bot)}</p>
              </div>
              <select
                aria-label={`Rule for ${COMMAND_INFO[c].name}`}
                value={group ? group.id : OWN}
                disabled={disabled}
                onChange={(e) => {
                  const id = e.target.value
                  // Leaving a group starts from the group's rule, so nothing changes until edited.
                  setCommand(c, id === OWN ? { group: null, rule: group?.rule ?? entry.rule } : { group: id })
                }}
                className={selectClass}
              >
                <option value={OWN}>Its own setting</option>
                {access.groups.map((g) => <option key={g.id} value={g.id}>{g.name} group</option>)}
              </select>
              {group ? (
                <p className="text-xs text-muted">{LEVEL_LABEL[group.rule.level]}{group.rule.roles.length ? ` + ${group.rule.roles.length} role${group.rule.roles.length > 1 ? 's' : ''}` : ''}, set by the group</p>
              ) : (
                <RulePicker rule={entry.rule} onChange={(rule) => setCommand(c, { rule })} roles={roles} label={COMMAND_INFO[c].name.toLowerCase()} disabled={disabled} />
              )}
            </li>
          )
        })}
      </ul>
      <div className="space-y-2 border-t border-line pt-3.5">
        <div className="flex items-center justify-between gap-4">
          <p className="text-xs font-medium tracking-wide text-faint uppercase">Groups</p>
          {!disabled && access.groups.length < 20 && (
            <button type="button" onClick={addGroup} className="inline-flex items-center gap-1 text-[13px] font-medium text-violet-300 hover:text-violet-200">
              <Plus size={14} /> Add group
            </button>
          )}
        </div>
        {!access.groups.length && <p className="text-xs text-muted">Put commands in a group to set who can use them all at once.</p>}
        {access.groups.map((g) => {
          const members = COMMANDS.filter((c) => access.commands[c].group === g.id).length
          return (
            <div key={g.id} className="grid gap-2 rounded-lg bg-panel-2/50 px-3 py-2.5 sm:grid-cols-[170px_minmax(0,1fr)_auto] sm:items-center sm:gap-4">
              <input
                aria-label="Group name"
                value={g.name}
                maxLength={40}
                disabled={disabled}
                onChange={(e) => setGroup(g.id, { name: e.target.value })}
                className="h-8 min-w-0 rounded-lg border border-line-strong bg-bg px-2 text-[13px] text-text hover:border-faint focus:border-accent focus:outline-none"
              />
              <RulePicker rule={g.rule} onChange={(rule) => setGroup(g.id, { rule })} roles={roles} label={`use the ${g.name} group`} disabled={disabled} />
              <div className="flex items-center gap-3">
                <span className="text-xs text-muted tabular-nums">{members} command{members === 1 ? '' : 's'}</span>
                {!disabled && (
                  <button type="button" aria-label={`Remove ${g.name} group`} onClick={() => removeGroup(g.id)} className="grid size-7 place-items-center rounded-md text-muted hover:bg-line hover:text-text">
                    <X size={14} />
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
      <p className="text-xs text-muted">Leave the text off a title or category to see the current one. The bot confirms once Twitch accepts a change, and posts each clip’s link once Twitch has made it. Clips work while you’re live.</p>
    </div>
  )
}
