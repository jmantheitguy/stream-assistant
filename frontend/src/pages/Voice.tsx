import { Download, Laptop, Mic } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { ConfirmButton } from '../components/Actions'
import { Button, Card, Dot, EmptyState, Notice, PageHeader, SaveBar, SavedStatus, Switch, TextField } from '../components/ui'
import { api, timeAgo } from '../lib/api'
import { useAuth, useTenantPath } from '../lib/auth'

interface Settings {
  wake_word: string
  speak_replies: boolean
  post_to_chat: boolean
  share_log: boolean
}

interface Device {
  id: string
  name: string
  connected: boolean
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
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | undefined>()
  const [error, setError] = useState<string | null>(null)
  const [code, setCode] = useState<{ code: string; minutes: number } | null>(null)

  const load = useCallback(
    () =>
      api<{ settings: Settings; devices: Device[] }>('GET', path('/voice')).then((v) => {
        setSaved(v.settings)
        setForm((f) => f ?? v.settings)
        setDevices(v.devices)
      }),
    [path],
  )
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
        description={`Talk to Stream Assistant with your mic. A small Windows app listens for “${saved.wake_word}”, writes down what you say on your own PC, and reads the answer back to you.`}
        actions={canEdit && <SavedStatus dirty={dirty} saving={saving} />}
      />
      {error && <div className="mb-6"><Notice tone="error">{error}</Notice></div>}

      <div className="grid items-start gap-6 lg:grid-cols-5">
        <Card title="Set up a PC" className="lg:col-span-3" description="Your voice never leaves your PC. Speech is turned into text there, so voice adds nothing to your AI bill beyond the answers.">
          <ol className="space-y-4 text-[13px]">
            <li className="flex gap-3">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-violet-500/20 text-xs font-semibold text-violet-200">1</span>
              <div className="min-w-0 flex-1">
                <p className="font-medium">Download the app and run it</p>
                <p className="mt-0.5 text-xs text-muted">One file for Windows 10 and 11. Nothing to install. The first start downloads its speech and voice models (about 220 MB).</p>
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
        <div className="mt-4 max-w-xl divide-y divide-line border-t border-line">
          <Toggle title="Read answers aloud" help="Uses the app’s own natural voice, which runs on your PC. Pick a voice in the app’s settings." checked={form.speak_replies} onChange={(v) => set('speak_replies', v)} disabled={!canEdit} />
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

      {canEdit && <SaveBar dirty={dirty} saving={saving} onSave={save} onReset={() => setForm(saved)} message={message} />}
      <p className="mt-6 flex items-center gap-1.5 text-xs text-faint">
        <Mic size={13} />
        {saved.share_log
          ? 'Log sharing is on: paired PCs send everything they hear to the server log. Turn it off when you’re done testing.'
          : 'The app only sends text after it hears the wake word or you press the key. Pause it any time from its tray icon.'}
      </p>
    </div>
  )
}
