import { useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { Button, Card, Notice, PageHeader, SelectField, TextArea, TextField } from '../components/ui'
import { api } from '../lib/api'
import { useTenantPath } from '../lib/auth'

interface Personality {
  assistant_name: string
  persona: string
  lore: string
  communication_style: string
  humor_level: number
  response_length: 'short' | 'medium' | 'long'
  language: string
  preferred_phrases: string[]
  prohibited_phrases: string[]
  boundaries: string
  stream_knowledge: string
  pronunciations: Record<string, string>
  custom_instructions: string
}

const lines = (text: string) => text.split('\n').map((s) => s.trim()).filter(Boolean)

export default function PersonalityPage() {
  const path = useTenantPath()
  const [p, setP] = useState<Personality | null>(null)
  const [status, setStatus] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const [saving, setSaving] = useState(false)
  // List fields are edited as one item per line.
  const [preferred, setPreferred] = useState('')
  const [prohibited, setProhibited] = useState('')
  const [pronunciations, setPronunciations] = useState('')

  useEffect(() => {
    api<Personality>('GET', path('/personality')).then((data) => {
      setP(data)
      setPreferred(data.preferred_phrases.join('\n'))
      setProhibited(data.prohibited_phrases.join('\n'))
      setPronunciations(Object.entries(data.pronunciations).map(([w, s]) => `${w} = ${s}`).join('\n'))
    })
  }, [path])

  if (!p) return null
  const set = <K extends keyof Personality>(key: K, value: Personality[K]) => setP({ ...p, [key]: value })

  async function save(e: FormEvent) {
    e.preventDefault()
    if (!p) return
    setSaving(true)
    setStatus(null)
    try {
      const body: Personality = {
        ...p,
        preferred_phrases: lines(preferred),
        prohibited_phrases: lines(prohibited),
        pronunciations: Object.fromEntries(
          lines(pronunciations)
            .map((l) => l.split('=').map((s) => s.trim()))
            .filter((parts) => parts.length === 2 && parts[0] && parts[1]),
        ),
      }
      setP(await api<Personality>('PUT', path('/personality'), body))
      setStatus({ tone: 'success', text: 'Saved. New replies use this personality.' })
    } catch (err) {
      setStatus({ tone: 'error', text: (err as Error).message })
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={save}>
      <PageHeader
        title="Personality"
        description="Who your co-host is and how it talks. Viewers can't change any of this from chat."
        actions={
          <div className="flex gap-2">
            <Link to="/playground" className="inline-flex h-9 items-center rounded-md border border-line px-4 text-sm hover:bg-panel-2">
              Test in playground
            </Link>
            <Button type="submit" disabled={saving}>
              {saving ? 'Saving…' : 'Save changes'}
            </Button>
          </div>
        }
      />
      {status && (
        <div className="mb-4">
          <Notice tone={status.tone}>{status.text}</Notice>
        </div>
      )}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Identity">
          <div className="space-y-4">
            <TextField label="Assistant name" value={p.assistant_name} maxLength={50} required onChange={(e) => set('assistant_name', e.target.value)} />
            <TextArea label="Personality" rows={4} maxLength={4000} value={p.persona} placeholder="A cheerful robot sidekick who loves speedruns…" onChange={(e) => set('persona', e.target.value)} />
            <TextArea label="Background and lore" rows={4} maxLength={4000} value={p.lore} onChange={(e) => set('lore', e.target.value)} />
          </div>
        </Card>
        <Card title="Style">
          <div className="space-y-4">
            <TextArea label="Communication style" rows={3} maxLength={4000} value={p.communication_style} placeholder="Casual, uses gaming slang, never sarcastic toward viewers" onChange={(e) => set('communication_style', e.target.value)} />
            <div className="grid grid-cols-2 gap-4">
              <SelectField label="Response length" value={p.response_length} onChange={(e) => set('response_length', e.target.value as Personality['response_length'])}>
                <option value="short">Short (1–2 sentences)</option>
                <option value="medium">Medium (up to 3)</option>
                <option value="long">Long (up to 5)</option>
              </SelectField>
              <TextField label="Language" value={p.language} maxLength={50} required onChange={(e) => set('language', e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="humor" className="flex justify-between text-sm font-medium">
                Humor level <span className="tabular-nums text-muted">{p.humor_level}/10</span>
              </label>
              <input id="humor" type="range" min={0} max={10} value={p.humor_level} onChange={(e) => set('humor_level', Number(e.target.value))} className="w-full accent-violet-500" />
            </div>
          </div>
        </Card>
        <Card title="Phrases" description="One per line.">
          <div className="space-y-4">
            <TextArea label="Preferred phrases" rows={4} value={preferred} onChange={(e) => setPreferred(e.target.value)} />
            <TextArea
              label="Prohibited phrases"
              rows={4}
              value={prohibited}
              onChange={(e) => setProhibited(e.target.value)}
              hint="Replies containing any of these are blocked before they reach chat, even if the model ignores the instruction."
            />
            <TextArea label="Pronunciations" rows={3} value={pronunciations} placeholder="Xiaomi = shao-mee" onChange={(e) => setPronunciations(e.target.value)} hint="word = how to say it, for spoken replies later." />
          </div>
        </Card>
        <Card title="Rules and knowledge">
          <div className="space-y-4">
            <TextArea label="Boundaries" rows={3} maxLength={4000} value={p.boundaries} placeholder="Never discuss politics. Don't give medical advice." onChange={(e) => set('boundaries', e.target.value)} />
            <TextArea label="Stream knowledge" rows={4} maxLength={8000} value={p.stream_knowledge} placeholder="Schedule, current game, PC specs, community inside jokes…" onChange={(e) => set('stream_knowledge', e.target.value)} />
            <TextArea label="Additional instructions" rows={3} maxLength={4000} value={p.custom_instructions} onChange={(e) => set('custom_instructions', e.target.value)} />
          </div>
        </Card>
      </div>
    </form>
  )
}
