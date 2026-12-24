import { CheckCircle2, Download, KeyRound, Laptop, Mic } from 'lucide-react'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { ConfirmButton } from '../components/Actions'
import { Button, Card, Dot, EmptyState, Notice, PageHeader, SaveBar, SavedStatus, SelectField, Switch, TextField } from '../components/ui'
import { VtsCard, type VtsSettings, type VtsStatus } from '../components/VtsCard'
import { api, timeAgo } from '../lib/api'
import { useAuth, useTenantPath } from '../lib/auth'

interface Settings {
  wake_word: string
  speak_replies: boolean
  post_to_chat: boolean
  share_log: boolean
  voice_id: string
}

interface KeyStatus {
  source: 'tenant' | 'platform' | 'none'
  key_hint: string | null
}

interface ElevenVoice {
  voice_id: string
  name: string
  category: string | null
}

interface Device {
  id: string
  name: string
  connected: boolean
  vts: VtsStatus | null
  last_seen_at: string | null
  created_at: string
}

const DOWNLOAD_URL = 'https://github.com/jmantheitguy/stream-assistant/releases/latest/download/StreamAssistant.exe'

function Toggle({ title, help, checked, onChange, disabled }: { title: string; help: string; checked: boolean; onChange: (v: boolean) => void; disabled: boolean }) {
  return (
    <div className="flex items-start justify-between gap-6 py-3">
      <div>
        <p className="text-[13px] font-medium">{title}</p>
        <p className="mt-0.5 text-xs text-muted">{help}</p>
      </div>
      <Switch checked={checked} onChange={onChange} disabled={disabled} label={title} />
    </div>
  )
}

export default function VoicePage() {
  const path = useTenantPath()
  const { can, isOwner } = useAuth()
  const canEdit = can('live_chat')
  const [saved, setSaved] = useState<Settings | null>(null)
  const [form, setForm] = useState<Settings | null>(null)
  const [devices, setDevices] = useState<Device[]>([])
  const [vts, setVts] = useState<VtsSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | undefined>()
  const [error, setError] = useState<string | null>(null)
  const [code, setCode] = useState<{ code: string; minutes: number } | null>(null)
  const [keyStatus, setKeyStatus] = useState<KeyStatus | null>(null)
  const [voices, setVoices] = useState<ElevenVoice[]>([])
  const [newKey, setNewKey] = useState('')
  const [keyMsg, setKeyMsg] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const [keyBusy, setKeyBusy] = useState(false)
  const hasKey = !!keyStatus && keyStatus.source !== 'none'

  const load = useCallback(
    () =>
      api<{ settings: Settings; elevenlabs: KeyStatus; vts: VtsSettings; devices: Device[] }>('GET', path('/voice')).then((v) => {
        setVts((x) => x ?? v.vts)
        setSaved(v.settings)
        setForm((f) => f ?? v.settings)
        setKeyStatus(v.elevenlabs)
        setDevices(v.devices)
      }),
    [path],
  )
  const loadVoices = useCallback(() => api<ElevenVoice[]>('GET', path('/voice/voices')).then(setVoices, () => setVoices([])), [path])
  useEffect(() => {
    if (hasKey) loadVoices()
  }, [hasKey, loadVoices])
  useEffect(() => {
    load()
    // Keep the online dots current while the page is open.
    const t = setInterval(load, 15_000)
    return () => clearInterval(t)
  }, [load])

  if (!form || !saved) return null
  const dirty = JSON.stringify(form) !== JSON.stringify(saved)
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setMessage(undefined)
    setForm({ ...form, [key]: value })
  }

  async function save() {
    if (!form) return
    setSaving(true)
    setError(null)
    try {
      const next = await api<Settings>('PUT', path('/voice'), form)
      setSaved(next)
      setForm(next)
      setMessage('Saved. Paired PCs pick this up right away.')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function keyAction(fn: () => Promise<string>) {
    setKeyBusy(true)
    setKeyMsg(null)
    try {
      setKeyMsg({ tone: 'success', text: await fn() })
    } catch (err) {
      setKeyMsg({ tone: 'error', text: (err as Error).message })
    } finally {
      setKeyBusy(false)
    }
  }
  const saveKey = (e: FormEvent) => {
    e.preventDefault()
    keyAction(async () => {
      setKeyStatus(await api<KeyStatus>('PUT', path('/voice/elevenlabs-key'), { api_key: newKey }))
      setNewKey('')
      return 'Key verified with ElevenLabs and saved.'
    })
  }
  const removeKey = () =>
    keyAction(async () => {
      if (!confirm('Remove your saved ElevenLabs key? The voice app stops hearing you until you add one again.')) return 'Nothing changed.'
      setKeyStatus(await api<KeyStatus>('DELETE', path('/voice/elevenlabs-key')))
      setVoices([])
      return 'Key removed.'
    })

  async function pair() {
    setError(null)
    try {
      const c = await api<{ code: string; expires_at: string }>('POST', path('/voice/pairing-code'))
      setCode({ code: c.code, minutes: Math.max(1, Math.round((new Date(c.expires_at).getTime() - Date.now()) / 60_000)) })
    } catch (err) {
      setError((err as Error).message)
    }
  }

  return (
    <div>
      <PageHeader
        title="Voice"
        description={`Talk to Stream Assistant with your mic. A small Windows app listens for “${saved.wake_word}”, and ElevenLabs writes down what you say and reads the answer back to you.`}
        actions={canEdit && <SavedStatus dirty={dirty} saving={saving} />}
      />
      {error && <div className="mb-6"><Notice tone="error">{error}</Notice></div>}

      <div className="grid items-start gap-6 lg:grid-cols-5">
        <Card
          className="lg:col-span-5"
          title={
            <span className="flex items-center gap-2">
              <KeyRound size={16} className="text-muted" /> ElevenLabs API key
            </span>
          }
          description="ElevenLabs turns your speech into text and reads answers aloud, billed to your ElevenLabs plan. The key is stored encrypted on the server and never shown again."
          actions={
            hasKey ? (
              <span className="flex items-center gap-2 whitespace-nowrap text-[13px] text-emerald-300">
                <CheckCircle2 size={15} /> {keyStatus?.source === 'tenant' ? `Saved key ending ${keyStatus.key_hint}` : 'Using the server’s key'}
              </span>
            ) : (
              <span className="flex items-center gap-2 whitespace-nowrap text-[13px] text-amber-300"><Dot tone="warn" /> No key yet</span>
            )
          }
        >
          {!can('api_keys') ? (
            <p className="text-[13px] text-muted">You don’t have permission to add or change API keys.</p>
          ) : (
            <>
              <form onSubmit={saveKey} className="flex flex-col gap-3 sm:flex-row sm:items-end">
                <div className="flex-1">
                  <TextField label={hasKey ? 'Replace key' : 'Paste your key'} type="password" autoComplete="off" placeholder="sk_…" value={newKey} onChange={(e) => setNewKey(e.target.value)} minLength={10} />
                </div>
                <Button type="submit" disabled={keyBusy || newKey.trim().length < 10}>Verify and save</Button>
                {keyStatus?.source === 'tenant' && <Button type="button" variant="danger" onClick={removeKey} disabled={keyBusy}>Remove</Button>}
              </form>
              {!hasKey && (
                <p className="mt-2 text-xs text-muted">
                  The key needs Speech to Text, Text to Speech, and Voices (read) access.{' '}
                  <a href="https://elevenlabs.io/app/settings/api-keys" target="_blank" rel="noreferrer" className="font-medium text-violet-300 hover:text-violet-200">Create a key on ElevenLabs ↗</a>
                </p>
              )}
              {keyMsg && <div className="mt-3"><Notice tone={keyMsg.tone}>{keyMsg.text}</Notice></div>}
            </>
          )}
        </Card>

        <Card title="Set up a PC" className="lg:col-span-3" description="The app hears your mic but only sends the moments you’re talking, and the server keeps none of it.">
          <ol className="space-y-4 text-[13px]">
            <li className="flex gap-3">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-violet-500/20 text-xs font-semibold text-violet-200">1</span>
              <div className="min-w-0 flex-1">
                <p className="font-medium">Download the app and run it</p>
                <p className="mt-0.5 text-xs text-muted">One file for Windows 10 and 11. Nothing to install or download.</p>
                <a href={DOWNLOAD_URL} className="mt-2 inline-flex h-9 items-center gap-2 rounded-lg border border-line-strong bg-panel-2 px-3.5 text-[13px] font-medium hover:border-faint">
                  <Download size={15} /> StreamAssistant.exe
                </a>
              </div>
            </li>
            <li className="flex gap-3">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-violet-500/20 text-xs font-semibold text-violet-200">2</span>
              <div className="min-w-0 flex-1">
                <p className="font-medium">Pair it with this channel</p>
                {isOwner ? (
                  code ? (
                    <div className="mt-2">
                      <p className="font-mono text-2xl font-semibold tracking-[0.2em]" aria-label="Pairing code">{code.code}</p>
                      <p className="mt-1 text-xs text-muted">Type this into the app’s settings window. It works once and expires in {code.minutes} minutes.</p>
                    </div>
                  ) : (
                    <>
                      <p className="mt-0.5 text-xs text-muted">Get a one-time code and type it into the app.</p>
                      <Button className="mt-2" onClick={pair}>Pair a PC</Button>
                    </>
                  )
                ) : (
                  <p className="mt-0.5 text-xs text-muted">Only the channel owner can pair a PC.</p>
                )}
              </div>
            </li>
            <li className="flex gap-3">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-violet-500/20 text-xs font-semibold text-violet-200">3</span>
              <div className="min-w-0 flex-1">
                <p className="font-medium">Say “{saved.wake_word}”, then your question</p>
                <p className="mt-0.5 text-xs text-muted">
                  Or press Ctrl+F9 while in a game, speak, and press it again. Try “{saved.wake_word}, clip that” or “{saved.wake_word}, change the title to Late night ranked”.
                </p>
              </div>
            </li>
          </ol>
        </Card>

        <Card title="Paired PCs" className="lg:col-span-2">
          {!devices.length ? (
            <EmptyState icon={Laptop} title="No PCs paired yet">Pair a PC to start talking to Stream Assistant.</EmptyState>
          ) : (
            <ul className="divide-y divide-line">
              {devices.map((d) => (
                <li key={d.id} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
                  <Laptop size={16} className="shrink-0 text-muted" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px] font-medium">{d.name}</p>
                    <p className="flex items-center gap-1.5 text-xs text-muted">
                      <Dot tone={d.connected ? 'good' : 'neutral'} />
                      {d.connected ? 'Online now' : d.last_seen_at ? `Last seen ${timeAgo(d.last_seen_at)}` : 'Never connected'}
                    </p>
                  </div>
                  {isOwner && (
                    <ConfirmButton
                      label="Remove"
                      confirm="Confirm remove"
                      onConfirm={async () => {
                        await api('DELETE', path(`/voice/devices/${d.id}`))
                        await load()
                      }}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <Card title="How it listens" className="mt-6" description={canEdit ? undefined : 'You can see these settings. Someone with Live chat access can change them.'}>
        <div className="max-w-xl">
          <TextField
            label="Wake word"
            value={form.wake_word}
            maxLength={32}
            disabled={!canEdit}
            onChange={(e) => set('wake_word', e.target.value)}
            hint="The name you call it by. Two syllables or more works best, like Proto or Assistant."
          />
        </div>
        <div className="mt-4 max-w-xl">
          <SelectField
            label="Voice"
            value={form.voice_id}
            disabled={!canEdit || !voices.length}
            onChange={(e) => set('voice_id', e.target.value)}
            hint={hasKey ? 'Voices in your ElevenLabs account, including ones you made or added there.' : 'Add your ElevenLabs key above to pick a voice.'}
          >
            {!voices.some((v) => v.voice_id === form.voice_id) && <option value={form.voice_id}>{voices.length ? 'Voice not in your account' : 'Sarah (default)'}</option>}
            {voices.map((v) => (
              <option key={v.voice_id} value={v.voice_id}>
                {v.name}
              </option>
            ))}
          </SelectField>
        </div>
        <div className="mt-4 max-w-xl divide-y divide-line border-t border-line">
          <Toggle title="Read answers aloud" help="Played on your PC in the voice above. If ElevenLabs can’t make it, a Windows voice reads it instead." checked={form.speak_replies} onChange={(v) => set('speak_replies', v)} disabled={!canEdit} />
          <Toggle title="Also post answers in chat" help="Viewers see what you asked and what it said back." checked={form.post_to_chat} onChange={(v) => set('post_to_chat', v)} disabled={!canEdit} />
          <Toggle
            title="Send the app’s log for troubleshooting"
            help={isOwner ? 'Paired PCs send their log to the Stream Assistant server while this is on. The log includes everything the app hears, not only questions, so turn it off after testing.' : 'Only the channel owner can turn this on.'}
            checked={form.share_log}
            onChange={(v) => set('share_log', v)}
            disabled={!canEdit || !isOwner}
          />
        </div>
      </Card>

      {vts && <VtsCard path={path} canEdit={canEdit} initial={vts} apps={devices.flatMap((d) => (d.connected && d.vts ? [d.vts] : []))} />}

      {canEdit && <SaveBar dirty={dirty} saving={saving} onSave={save} onReset={() => setForm(saved)} message={message} />}
      <p className="mt-6 flex items-center gap-1.5 text-xs text-faint">
        <Mic size={13} />
        {saved.share_log
          ? 'Log sharing is on: paired PCs send everything they hear to the server log. Turn it off when you’re done testing.'
          : 'Only questions after the wake word, or while you hold the key, get an answer. Pause the app any time from its tray icon.'}
      </p>
    </div>
  )
}
