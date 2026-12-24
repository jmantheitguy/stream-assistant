import { useState } from 'react'
import { api } from '../lib/api'
import { Button, Card, Dot, Notice, Switch, TextField } from './ui'

export interface VtsSettings {
  enabled: boolean
  on_ai: boolean
  on_voice: boolean
  on_random: boolean
  on_chat: boolean
  hotkeys: string[]
  random_pct: number
  cooldown_seconds: number
}

export interface VtsStatus {
  state: 'off' | 'connecting' | 'needs_approval' | 'denied' | 'not_running' | 'connected'
  model: string | null
  hotkeys: string[]
}

const STATE_TEXT: Record<VtsStatus['state'], { tone: 'good' | 'warn' | 'bad' | 'neutral'; text: string }> = {
  connected: { tone: 'good', text: 'Connected to VTube Studio' },
  connecting: { tone: 'neutral', text: 'Connecting to VTube Studio…' },
  needs_approval: { tone: 'warn', text: 'VTube Studio is asking you to allow Stream Assistant. Click Allow there.' },
  denied: { tone: 'bad', text: 'Stream Assistant was denied in VTube Studio. Turn this off and on again to be asked again.' },
  not_running: { tone: 'warn', text: 'VTube Studio isn’t running, or its API is off. In VTube Studio, open Settings and turn on Start API.' },
  off: { tone: 'neutral', text: 'Not connected yet' },
}

/** VTube Studio reactions: which hotkeys Stream Assistant may run, and what may start them. */
export function VtsCard({ path, canEdit, initial, apps }: { path: (p: string) => string; canEdit: boolean; initial: VtsSettings; apps: VtsStatus[] }) {
  const [saved, setSaved] = useState(initial)
  const [form, setForm] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)

  const app = apps.find((a) => a.state === 'connected') ?? apps[0] ?? null
  // What VTube Studio has now, plus allowed ones it doesn't list (another model may be loaded).
  const available = [...new Set([...(app?.state === 'connected' ? app.hotkeys : []), ...form.hotkeys])]
  const set = <K extends keyof VtsSettings>(k: K, v: VtsSettings[K]) => {
    setResult(null)
    setForm({ ...form, [k]: v })
  }
  const dirty = JSON.stringify(form) !== JSON.stringify(saved)

  async function save() {
    setBusy(true)
    setResult(null)
    try {
      const next = await api<VtsSettings>('PUT', path('/voice/vts'), form)
      setSaved(next)
      setForm(next)
      setResult({ tone: 'success', text: next.enabled ? 'Saved. Paired PCs connect to VTube Studio now.' : 'Saved.' })
    } catch (err) {
      setResult({ tone: 'error', text: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }

  const status = app ? STATE_TEXT[app.state] : { tone: 'neutral' as const, text: 'No paired PC is connected' }
  const triggers: [keyof VtsSettings, string, string][] = [
    ['on_ai', 'When the AI picks one', 'Stream Assistant can add a reaction that fits what it says in chat or out loud.'],
    ['on_voice', 'When you ask out loud', 'Say the wake word and the hotkey’s name, like “Proto, spin”.'],
    ['on_random', 'Now and then at random', 'After a reply, sometimes runs a random allowed hotkey.'],
    ['on_chat', 'From chat', 'People allowed by the “VTube Studio reaction” rule on the Twitch page mention the bot with the hotkey’s name, like “@yourbot spin”.'],
  ]

  return (
    <Card title="VTube Studio" className="mt-6" description="Let Stream Assistant run your VTube Studio hotkeys through the app on your PC. It only runs the ones you tick here.">
      <div className="max-w-2xl space-y-4">
        <div className="flex items-start justify-between gap-6">
          <div>
            <p className="text-[13px] font-medium">Use VTube Studio</p>
            <p className="mt-0.5 text-xs text-muted">The app connects to VTube Studio on your PC. The first time, VTube Studio asks you to allow it.</p>
          </div>
          <Switch label="Use VTube Studio" checked={form.enabled} onChange={(v) => set('enabled', v)} disabled={!canEdit} />
        </div>
        {saved.enabled && (
          <p className="flex items-center gap-2 text-[13px] text-muted">
            <Dot tone={status.tone} />
            {status.text}
            {app?.state === 'connected' && app.model ? ` · ${app.model}` : ''}
          </p>
        )}

        <fieldset disabled={!canEdit || !form.enabled} className="space-y-4 disabled:opacity-60">
          <div>
            <p className="text-[13px] font-medium">Allowed hotkeys</p>
            {available.length ? (
              <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
                {available.map((h) => (
                  <label key={h} className="flex items-center gap-2 text-[13px]">
                    <input
                      type="checkbox"
                      className="size-4 accent-[var(--color-accent)]"
                      checked={form.hotkeys.includes(h)}
                      onChange={(e) => set('hotkeys', e.target.checked ? [...form.hotkeys, h] : form.hotkeys.filter((x) => x !== h))}
                    />
                    {h}
                  </label>
                ))}
              </div>
            ) : (
              <p className="mt-1 text-xs text-muted">Your hotkeys show up here once the app is connected to VTube Studio.</p>
            )}
          </div>

          <div className="divide-y divide-line border-y border-line">
            {triggers.map(([key, title, help]) => (
              <div key={key} className="flex items-start justify-between gap-6 py-3">
                <div>
                  <p className="text-[13px] font-medium">{title}</p>
                  <p className="mt-0.5 text-xs text-muted">{help}</p>
                </div>
                <Switch label={title} checked={form[key] as boolean} onChange={(v) => set(key, v)} disabled={!canEdit || !form.enabled} />
              </div>
            ))}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <TextField
              label="Random chance"
              type="number"
              min={1}
              max={100}
              value={form.random_pct}
              onChange={(e) => set('random_pct', Number(e.target.value))}
              hint="Percent of replies. 10 is about 1 in 10."
            />
            <TextField
              label="Wait between AI and random reactions"
              type="number"
              min={5}
              max={3600}
              value={form.cooldown_seconds}
              onChange={(e) => set('cooldown_seconds', Number(e.target.value))}
              hint="Seconds. Asking out loud or from chat isn’t held back by this."
            />
          </div>
        </fieldset>
        {result && <Notice tone={result.tone}>{result.text}</Notice>}
        {canEdit && (
          <div className="flex justify-end">
            <Button onClick={save} disabled={busy || !dirty}>
              {busy ? 'Saving…' : 'Save VTube Studio settings'}
            </Button>
          </div>
        )}
      </div>
    </Card>
  )
}
