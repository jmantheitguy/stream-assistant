import { CheckCircle2, ChevronRight, KeyRound } from 'lucide-react'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Button, Card, Dot, Notice, PageHeader, SaveBar, SavedStatus, SelectField, TextField } from '../components/ui'
import { api } from '../lib/api'
import { useAuth, useTenantPath } from '../lib/auth'
import { notifySetupChanged } from '../lib/setup'

interface AISettings {
  provider: string
  model: string
  fallback_provider: string | null
  fallback_model: string | null
  max_output_tokens: number
  reasoning_effort: 'none' | 'low' | 'medium' | 'high' | null
  request_timeout_s: number
  max_retries: number
  context_messages: number
  max_input_tokens: number
}

interface Budget {
  monthly_cap_usd: string
  daily_cap_usd: string | null
  hourly_request_limit: number | null
  nonessential_cutoff_pct: number
}

interface Provider {
  name: string
  label: string
  enabled: boolean
}

interface Credential {
  provider: string
  source: 'tenant' | 'platform' | 'none'
  key_hint: string | null
}

interface Price {
  provider: string
  model: string
  input_per_mtok: string
  output_per_mtok: string
  source_url: string
}

const cents = (b: Budget): Budget => ({
  ...b,
  monthly_cap_usd: Number(b.monthly_cap_usd).toFixed(2),
  daily_cap_usd: b.daily_cap_usd == null ? null : Number(b.daily_cap_usd).toFixed(2),
})

type Msg = { tone: 'success' | 'error'; text: string } | null

export default function AISettingsPage() {
  const path = useTenantPath()
  const [ai, setAI] = useState<AISettings | null>(null)
  const [aiSaved, setAISaved] = useState<AISettings | null>(null)
  const [budget, setBudget] = useState<Budget | null>(null)
  const [budgetSaved, setBudgetSaved] = useState<Budget | null>(null)
  const [providers, setProviders] = useState<Provider[]>([])
  const [creds, setCreds] = useState<Credential[]>([])
  const [prices, setPrices] = useState<Price[]>([])
  const [keyMsg, setKeyMsg] = useState<Msg>(null)
  const [saveMsg, setSaveMsg] = useState<string | undefined>()
  const [newKey, setNewKey] = useState('')
  const [busy, setBusy] = useState(false)
  const { can } = useAuth()
  const canTune = can('ai_budget')
  const [saving, setSaving] = useState(false)

  const loadCreds = useCallback(() => api<Credential[]>('GET', path('/credentials')).then(setCreds), [path])
  useEffect(() => {
    api<AISettings>('GET', path('/ai-settings')).then((a) => (setAI(a), setAISaved(a)))
    api<Budget>('GET', path('/budget')).then((b) => (setBudget(cents(b)), setBudgetSaved(cents(b))))
    api<Provider[]>('GET', path('/providers')).then(setProviders)
    api<Price[]>('GET', path('/model-prices')).then(setPrices)
    loadCreds()
  }, [path, loadCreds])

  if (!ai || !budget || !aiSaved || !budgetSaved) return null
  const enabled = providers.filter((p) => p.enabled)
  const modelsFor = (provider: string | null) => prices.filter((p) => p.provider === provider)
  const cred = creds.find((c) => c.provider === ai.provider)
  const providerLabel = enabled.find((p) => p.name === ai.provider)?.label ?? ai.provider
  const price = prices.find((p) => p.provider === ai.provider && p.model === ai.model)
  const aiDirty = JSON.stringify(ai) !== JSON.stringify(aiSaved)
  const budgetDirty = JSON.stringify(budget) !== JSON.stringify(budgetSaved)

  const setA = <K extends keyof AISettings>(key: K, value: AISettings[K]) => (setSaveMsg(undefined), setAI({ ...ai, [key]: value }))
  const setB = <K extends keyof Budget>(key: K, value: Budget[K]) => (setSaveMsg(undefined), setBudget({ ...budget, [key]: value }))
  const numA = (key: keyof AISettings) => (e: React.ChangeEvent<HTMLInputElement>) => setA(key, Number(e.target.value) as never)

  async function saveAll() {
    if (!ai || !budget) return
    setSaving(true)
    try {
      if (aiDirty) {
        const a = await api<AISettings>('PUT', path('/ai-settings'), ai)
        setAI(a)
        setAISaved(a)
      }
      if (budgetDirty) {
        const b = cents(await api<Budget>('PUT', path('/budget'), { ...budget, daily_cap_usd: budget.daily_cap_usd || null }))
        setBudget(b)
        setBudgetSaved(b)
      }
      setSaveMsg('Saved. Changes are recorded in the activity log.')
    } catch (err) {
      setSaveMsg(`Couldn’t save: ${(err as Error).message}`)
    } finally {
      setSaving(false)
    }
  }

  async function keyAction(fn: () => Promise<string>) {
    setBusy(true)
    setKeyMsg(null)
    try {
      setKeyMsg({ tone: 'success', text: await fn() })
    } catch (err) {
      setKeyMsg({ tone: 'error', text: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }
  const saveKey = (e: FormEvent) => {
    e.preventDefault()
    keyAction(async () => {
      await api('PUT', path(`/credentials/${ai.provider}`), { api_key: newKey })
      setNewKey('')
      await loadCreds()
      notifySetupChanged()
      return 'Key verified with the provider and saved.'
    })
  }
  const testConnection = () =>
    keyAction(async () => {
      const r = await api<{ model: string }>('POST', path('/ai-settings/test'))
      return `Connected. This key can use ${r.model}.`
    })
  const removeKey = () =>
    keyAction(async () => {
      if (!confirm('Remove your saved API key?')) return 'Nothing changed.'
      await api('DELETE', path(`/credentials/${ai.provider}`))
      await loadCreds()
      notifySetupChanged()
      return 'Key removed.'
    })

  const hasKey = cred && cred.source !== 'none'
  return (
    <>
      <PageHeader title="AI & budget" description="Choose the model that answers, and set how much it’s allowed to spend." actions={<SavedStatus dirty={aiDirty || budgetDirty} saving={saving} />} />
      <div className="grid gap-6 lg:grid-cols-5">
        <Card
          className="lg:col-span-5"
          title={
            <span id="api-key" className="flex scroll-mt-8 items-center gap-2">
              <KeyRound size={16} className="text-muted" /> {providerLabel} API key
            </span>
          }
          description="Stored encrypted on the server. It’s never shown again after you save it."
          actions={
            hasKey ? (
              <span className="flex items-center gap-2 text-[13px] text-emerald-300">
                <CheckCircle2 size={15} /> {cred?.source === 'tenant' ? `Saved key ending ${cred.key_hint}` : 'Using the server’s key'}
              </span>
            ) : (
              <span className="flex items-center gap-2 text-[13px] text-amber-300"><Dot tone="warn" /> No key yet</span>
            )
          }
        >
          {!can('api_keys') ? (
            <p className="text-[13px] text-muted">You don’t have permission to add or change API keys.</p>
          ) : (
          <>
          <form onSubmit={saveKey} className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="flex-1">
              <TextField label={hasKey ? 'Replace key' : 'Paste your key'} type="password" autoComplete="off" placeholder="sk-…" value={newKey} onChange={(e) => setNewKey(e.target.value)} minLength={10} />
            </div>
            <Button type="submit" disabled={busy || newKey.length < 10}>Verify and save</Button>
            {hasKey && <Button type="button" variant="secondary" onClick={testConnection} disabled={busy}>Test connection</Button>}
            {cred?.source === 'tenant' && <Button type="button" variant="danger" onClick={removeKey} disabled={busy}>Remove</Button>}
          </form>
          {!hasKey && (
            <p className="mt-2 text-xs text-muted">
              Don’t have one?{' '}
              <a href="https://platform.openai.com/api-keys" target="_blank" rel="noreferrer" className="font-medium text-violet-300 hover:text-violet-200">Create a key on OpenAI ↗</a>
            </p>
          )}
          {keyMsg && <div className="mt-3"><Notice tone={keyMsg.tone}>{keyMsg.text}</Notice></div>}
          </>
          )}
        </Card>

        {!canTune && (
          <div className="lg:col-span-5"><Notice tone="info">You can see these settings but not change them. The channel owner can give you AI & budget access.</Notice></div>
        )}
        <fieldset disabled={!canTune} className="contents">
        <Card title="Model" description="Which AI answers your chat." className="lg:col-span-3">
          <div className="grid gap-4 sm:grid-cols-2">
            <SelectField label="Provider" hint={`${enabled.length} enabled on this server`} value={ai.provider} onChange={(e) => setAI({ ...ai, provider: e.target.value, model: modelsFor(e.target.value)[0]?.model ?? '' })}>
              {enabled.map((p) => <option key={p.name} value={p.name}>{p.label}</option>)}
            </SelectField>
            <SelectField
              label="Model"
              value={ai.model}
              onChange={(e) => setA('model', e.target.value)}
              hint={price && <a href={price.source_url} target="_blank" rel="noreferrer" className="hover:text-text">${Number(price.input_per_mtok).toFixed(2)} in · ${Number(price.output_per_mtok).toFixed(2)} out per 1M tokens</a>}
            >
              {modelsFor(ai.provider).map((p) => <option key={p.model}>{p.model}</option>)}
            </SelectField>
            <TextField label="Longest reply (tokens)" type="number" min={16} max={4000} value={ai.max_output_tokens} onChange={numA('max_output_tokens')} hint="About 4 characters per token." />
            <SelectField label="Thinking effort" value={ai.reasoning_effort ?? ''} onChange={(e) => setA('reasoning_effort', (e.target.value || null) as AISettings['reasoning_effort'])} hint="None is fastest and cheapest for chat.">
              <option value="none">None</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="">Model default</option>
            </SelectField>
          </div>
          <details className="group mt-5 border-t border-line pt-4">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[13px] font-medium text-muted hover:text-text">
              <ChevronRight size={15} className="transition-transform group-open:rotate-90" /> Advanced
            </summary>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <SelectField label="Backup provider" value={ai.fallback_provider ?? ''} onChange={(e) => setAI({ ...ai, fallback_provider: e.target.value || null, fallback_model: modelsFor(e.target.value)[0]?.model ?? null })}>
                <option value="">None</option>
                {enabled.map((p) => <option key={p.name} value={p.name}>{p.label}</option>)}
              </SelectField>
              <SelectField label="Backup model" value={ai.fallback_model ?? ''} disabled={!ai.fallback_provider} onChange={(e) => setA('fallback_model', e.target.value || null)}>
                {!ai.fallback_provider && <option value="">None</option>}
                {modelsFor(ai.fallback_provider).map((p) => <option key={p.model}>{p.model}</option>)}
              </SelectField>
              <TextField label="Context messages" type="number" min={0} max={50} value={ai.context_messages} onChange={numA('context_messages')} hint="Recent chat lines sent with each request." />
              <TextField label="Max input tokens" type="number" min={500} max={100000} value={ai.max_input_tokens} onChange={numA('max_input_tokens')} />
              <TextField label="Timeout (seconds)" type="number" min={5} max={120} value={ai.request_timeout_s} onChange={numA('request_timeout_s')} />
              <TextField label="Retries" type="number" min={0} max={3} value={ai.max_retries} onChange={numA('max_retries')} />
            </div>
          </details>
        </Card>

        <Card title="Budget" description="Checked before every request, so spending can’t pass these limits." className="lg:col-span-2">
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField label="Monthly limit ($)" type="number" step="0.01" min={0} value={budget.monthly_cap_usd} onChange={(e) => setB('monthly_cap_usd', e.target.value)} />
            <TextField label="Daily limit ($)" type="number" step="0.01" min={0} value={budget.daily_cap_usd ?? ''} placeholder="None" onChange={(e) => setB('daily_cap_usd', e.target.value || null)} />
            <TextField label="Replies per hour" type="number" min={0} value={budget.hourly_request_limit ?? ''} placeholder="No limit" onChange={(e) => setB('hourly_request_limit', e.target.value ? Number(e.target.value) : null)} />
            <TextField label="Pause chat at (%)" type="number" min={0} max={100} value={budget.nonessential_cutoff_pct} onChange={(e) => setB('nonessential_cutoff_pct', Number(e.target.value))} />
          </div>
          <div className="mt-5 space-y-2 border-t border-line pt-4 text-xs text-muted">
            <p><span className="font-medium text-text/90">Pause chat at</span> stops viewer replies once that share of the monthly limit is used.</p>
            <p>Your own commands keep working until the monthly limit itself.</p>
          </div>
        </Card>
        </fieldset>
      </div>
      {canTune && <SaveBar
        dirty={aiDirty || budgetDirty}
        saving={saving}
        onSave={saveAll}
        onReset={() => (setAI(aiSaved), setBudget(budgetSaved), setSaveMsg(undefined))}
        message={aiDirty || budgetDirty ? undefined : saveMsg}
      />}
    </>
  )
}
