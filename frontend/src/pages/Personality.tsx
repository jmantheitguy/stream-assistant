import { MessagesSquare } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { Card, Notice, PageHeader, SaveBar, SavedStatus, SelectField, TextArea, TextField } from '../components/ui'
import { api } from '../lib/api'
import { useAuth, useTenantPath } from '../lib/auth'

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

/** The form edits list fields as one item per line. */
interface Form extends Omit<Personality, 'preferred_phrases' | 'prohibited_phrases' | 'pronunciations'> {
  preferred: string
  prohibited: string
  pronunciations: string
}

const lines = (text: string) => text.split('\n').map((s) => s.trim()).filter(Boolean)

const toForm = (p: Personality): Form => ({
  ...p,
  preferred: p.preferred_phrases.join('\n'),
  prohibited: p.prohibited_phrases.join('\n'),
  pronunciations: Object.entries(p.pronunciations).map(([w, s]) => `${w} = ${s}`).join('\n'),
})

const fromForm = ({ preferred, prohibited, pronunciations, ...rest }: Form): Personality => ({
  ...rest,
  preferred_phrases: lines(preferred),
  prohibited_phrases: lines(prohibited),
  pronunciations: Object.fromEntries(
    lines(pronunciations)
      .map((l) => l.split('=').map((s) => s.trim()))
      .filter((parts) => parts.length === 2 && parts[0] && parts[1]),
  ),
})

const LANGUAGES = ['English', 'Spanish', 'Portuguese', 'French', 'German', 'Italian', 'Dutch', 'Polish', 'Russian', 'Turkish', 'Arabic', 'Hindi', 'Japanese', 'Korean', 'Chinese']

const humorWords = ['Serious', 'Serious', 'Dry', 'Dry', 'Light', 'Balanced', 'Playful', 'Playful', 'Silly', 'Silly', 'Chaotic']

export default function PersonalityPage() {
  const path = useTenantPath()
  const { can } = useAuth()
  const canEdit = can('personality')
  const [form, setForm] = useState<Form | null>(null)
  const [saved, setSaved] = useState<Form | null>(null)
  const [message, setMessage] = useState<string | undefined>()
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    api<Personality>('GET', path('/personality')).then((p) => {
      setForm(toForm(p))
      setSaved(toForm(p))
    })
  }, [path])

  if (!form || !saved) return null
  const dirty = JSON.stringify(form) !== JSON.stringify(saved)
  const set = <K extends keyof Form>(key: K, value: Form[K]) => {
    setMessage(undefined)
    setForm({ ...form, [key]: value })
  }

  async function save() {
    if (!form) return
    setSaving(true)
    try {
      const next = toForm(await api<Personality>('PUT', path('/personality'), fromForm(form)))
      setForm(next)
      setSaved(next)
      setMessage('Saved. New replies use this personality.')
    } catch (err) {
      setMessage(`Couldn’t save: ${(err as Error).message}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <PageHeader
        title="Personality"
        description="Who your Stream Assistant is and how it talks. Viewers can’t change any of this from chat."
        actions={
          canEdit && <div className="flex items-center gap-4">
          <SavedStatus dirty={dirty} saving={saving} />
          <Link to="/playground" className="inline-flex h-9 items-center gap-2 rounded-lg border border-line-strong bg-panel-2 px-3.5 text-[13px] font-medium hover:bg-line">
            <MessagesSquare size={14} /> Test in playground
          </Link>
          </div>
        }
      />
      {!canEdit && (
        <div className="mb-6">
          <Notice>You can see the personality but not change it. The channel owner can give you Personality access.</Notice>
        </div>
      )}
      {/* A disabled fieldset makes every field read-only without the permission. */}
      <fieldset disabled={!canEdit} className="grid min-w-0 gap-6 lg:grid-cols-2">
        <Card title="Identity" description="The basics viewers will notice first.">
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField label="Name" value={form.assistant_name} maxLength={50} required placeholder="Pixel" onChange={(e) => set('assistant_name', e.target.value)} />
              <SelectField label="Language" value={form.language} onChange={(e) => set('language', e.target.value)}>
                {(LANGUAGES.includes(form.language) ? LANGUAGES : [form.language, ...LANGUAGES]).map((l) => <option key={l}>{l}</option>)}
              </SelectField>
            </div>
            <TextArea label="Personality" rows={4} maxLength={4000} value={form.persona} placeholder="A cheerful robot sidekick who loves speedruns and roots for the streamer…" onChange={(e) => set('persona', e.target.value)} />
            <TextArea label="Background and lore" rows={3} maxLength={4000} value={form.lore} placeholder="Built in a garage in 2019, has a rivalry with the streamer’s cat…" onChange={(e) => set('lore', e.target.value)} />
          </div>
        </Card>
        <Card title="How it talks" description="Tone, length, and sense of humor.">
          <div className="space-y-4">
            <TextArea label="Communication style" rows={6} maxLength={4000} value={form.communication_style} placeholder="Casual and upbeat, uses gaming slang, never sarcastic toward viewers" onChange={(e) => set('communication_style', e.target.value)} />
            <SelectField label="Reply length" value={form.response_length} onChange={(e) => set('response_length', e.target.value as Form['response_length'])}>
              <option value="short">Short · one or two sentences</option>
              <option value="medium">Medium · up to three sentences</option>
              <option value="long">Long · up to five sentences</option>
            </SelectField>
            <div className="flex flex-col gap-2">
              <label htmlFor="humor" className="flex items-baseline justify-between text-[13px] font-medium text-text/90">
                Humor
                <span className="text-xs font-normal text-muted tabular-nums">{humorWords[form.humor_level]} · {form.humor_level}/10</span>
              </label>
              <input id="humor" type="range" min={0} max={10} value={form.humor_level} onChange={(e) => set('humor_level', Number(e.target.value))} className="w-full accent-violet-500" />
              <div className="flex justify-between text-[11px] text-faint"><span>Serious</span><span>Chaotic</span></div>
            </div>
          </div>
        </Card>
        <Card title="Phrases" description="One per line.">
          <div className="space-y-4">
            <TextArea label="Catchphrases to use now and then" rows={3} value={form.preferred} placeholder={'Let’s gooo\nGG chat'} onChange={(e) => set('preferred', e.target.value)} />
            <TextArea label="Never say" rows={3} value={form.prohibited} placeholder="Words or phrases to block" onChange={(e) => set('prohibited', e.target.value)} hint="Replies containing these are blocked before they reach chat." />
            <TextArea label="Pronunciations" rows={2} value={form.pronunciations} placeholder="Xiaomi = shao-mee" onChange={(e) => set('pronunciations', e.target.value)} hint="For spoken replies. Format: word = how to say it." />
          </div>
        </Card>
        <Card title="Rules and knowledge" description="What it should know, and lines it won’t cross.">
          <div className="space-y-4">
            <TextArea label="Boundaries" rows={3} maxLength={4000} value={form.boundaries} placeholder="Never discuss politics. Don’t give medical advice." onChange={(e) => set('boundaries', e.target.value)} />
            <TextArea label="Stream knowledge" rows={3} maxLength={8000} value={form.stream_knowledge} placeholder="Schedule, current game, PC specs, community inside jokes…" onChange={(e) => set('stream_knowledge', e.target.value)} />
            <TextArea label="Anything else" rows={2} maxLength={4000} value={form.custom_instructions} placeholder="Extra instructions for your Stream Assistant" onChange={(e) => set('custom_instructions', e.target.value)} />
          </div>
        </Card>
      </fieldset>
      {canEdit && <SaveBar dirty={dirty} saving={saving} onSave={save} onReset={() => setForm(saved)} message={dirty ? undefined : message} />}
    </>
  )
}
