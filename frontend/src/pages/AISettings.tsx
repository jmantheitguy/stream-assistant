import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Badge, Button, Card, Notice, PageHeader, SelectField, TextField } from '../components/ui'
import { api, usd } from '../lib/api'
import { useTenantPath } from '../lib/auth'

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
  cached_input_per_mtok: string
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
  const [budget, setBudget] = useState<Budget | null>(null)
  const [providers, setProviders] = useState<Provider[]>([])
  const [creds, setCreds] = useState<Credential[]>([])
  const [prices, setPrices] = useState<Price[]>([])
  const [aiMsg, setAIMsg] = useState<Msg>(null)
  const [budgetMsg, setBudgetMsg] = useState<Msg>(null)
  const [keyMsg, setKeyMsg] = useState<Msg>(null)
  const [newKey, setNewKey] = useState('')
  const [busy, setBusy] = useState(false)

  const loadCreds = useCallback(() => api<Credential[]>('GET', path('/credentials')).then(setCreds), [path])
  useEffect(() => {
    api<AISettings>('GET', path('/ai-settings')).then(setAI)
    api<Budget>('GET', path('/budget')).then((b) => setBudget(cents(b)))
    api<Provider[]>('GET', path('/providers')).then(setProviders)
    api<Price[]>('GET', path('/model-prices')).then(setPrices)
    loadCreds()
  }, [path, loadCreds])

  if (!ai || !budget) return null
  const enabled = providers.filter((p) => p.enabled)
  const modelsFor = (provider: string | null) => prices.filter((p) => p.provider === provider)
  const cred = creds.find((c) => c.provider === ai.provider)

  async function wrap(setMsg: (m: Msg) => void, fn: () => Promise<string>) {
    setBusy(true)
    setMsg(null)
    try {
      setMsg({ tone: 'success', text: await fn() })
    } catch (err) {
      setMsg({ tone: 'error', text: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }

  const saveAI = (e: FormEvent) => {
    e.preventDefault()
    wrap(setAIMsg, async () => {
      setAI(await api<AISettings>('PUT', path('/ai-settings'), ai))
      return 'Saved.'
    })
  }
  const saveBudget = (e: FormEvent) => {
    e.preventDefault()
    wrap(setBudgetMsg, async () => {
      setBudget(cents(await api<Budget>('PUT', path('/budget'), { ...budget, daily_cap_usd: budget.daily_cap_usd || null })))
      return 'Saved. The change is recorded in the activity log.'
    })
  }
  const saveKey = (e: FormEvent) => {
    e.preventDefault()
    wrap(setKeyMsg, async () => {
      await api('PUT', path(`/credentials/${ai.provider}`), { api_key: newKey })
      setNewKey('')
      await loadCreds()
      return 'Key verified with the provider and stored encrypted.'
    })
  }
  const testConnection = () =>
    wrap(setKeyMsg, async () => {
      const r = await api<{ model: string; key_source: string }>('POST', path('/ai-settings/test'))
      return `Connected. The ${r.key_source} key can use ${r.model}.`
    })
  const removeKey = () =>
    wrap(setKeyMsg, async () => {
      if (!confirm('Remove your stored API key?')) return 'Cancelled.'
      await api('DELETE', path(`/credentials/${ai.provider}`))
      await loadCreds()
      return 'Key removed.'
    })

  const numField = (key: keyof AISettings) => (e: React.ChangeEvent<HTMLInputElement>) => setAI({ ...ai, [key]: Number(e.target.value) })
  const price = prices.find((p) => p.provider === ai.provider && p.model === ai.model)

  return (
    <>
      <PageHeader title="AI & budget" description="Which model answers, how much it may say, and how much it may spend." />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Model" description="Only providers enabled on the server appear here.">
          <form onSubmit={saveAI} className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <SelectField label="Provider" value={ai.provider} onChange={(e) => setAI({ ...ai, provider: e.target.value, model: modelsFor(e.target.value)[0]?.model ?? '' })}>
                {enabled.map((p) => <option key={p.name} value={p.name}>{p.label}</option>)}
              </SelectField>
              <SelectField label="Model" value={ai.model} onChange={(e) => setAI({ ...ai, model: e.target.value })}>
                {modelsFor(ai.provider).map((p) => <option key={p.model}>{p.model}</option>)}
              </SelectField>
            </div>
            {price && (
              <p className="text-xs text-muted">
                {usd(price.input_per_mtok, 2)} input · {usd(price.cached_input_per_mtok, 3)} cached · {usd(price.output_per_mtok, 2)} output per million tokens.{' '}
                <a href={price.source_url} target="_blank" rel="noreferrer" className="text-violet-300 hover:underline">Source</a>
              </p>
            )}
            <div className="grid grid-cols-2 gap-4">
              <SelectField label="Fallback provider" value={ai.fallback_provider ?? ''} onChange={(e) => setAI({ ...ai, fallback_provider: e.target.value || null, fallback_model: modelsFor(e.target.value)[0]?.model ?? null })}>
                <option value="">None</option>
                {enabled.map((p) => <option key={p.name} value={p.name}>{p.label}</option>)}
              </SelectField>
              <SelectField label="Fallback model" value={ai.fallback_model ?? ''} disabled={!ai.fallback_provider} onChange={(e) => setAI({ ...ai, fallback_model: e.target.value || null })}>
                {!ai.fallback_provider && <option value="">None</option>}
                {modelsFor(ai.fallback_provider).map((p) => <option key={p.model}>{p.model}</option>)}
              </SelectField>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <TextField label="Max output tokens" type="number" min={16} max={4000} value={ai.max_output_tokens} onChange={numField('max_output_tokens')} />
              <SelectField label="Reasoning effort" value={ai.reasoning_effort ?? ''} onChange={(e) => setAI({ ...ai, reasoning_effort: (e.target.value || null) as AISettings['reasoning_effort'] })} hint="None is fastest and cheapest for chat.">
                <option value="none">None</option>
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="">Model default</option>
              </SelectField>
              <TextField label="Recent messages sent as context" type="number" min={0} max={50} value={ai.context_messages} onChange={numField('context_messages')} />
              <TextField label="Max input tokens" type="number" min={500} max={100000} value={ai.max_input_tokens} onChange={numField('max_input_tokens')} />
              <TextField label="Timeout (seconds)" type="number" min={5} max={120} value={ai.request_timeout_s} onChange={numField('request_timeout_s')} />
              <TextField label="Retries" type="number" min={0} max={3} value={ai.max_retries} onChange={numField('max_retries')} />
            </div>
            {aiMsg && <Notice tone={aiMsg.tone}>{aiMsg.text}</Notice>}
            <Button type="submit" disabled={busy}>Save model settings</Button>
          </form>
        </Card>
        <div className="space-y-6">
          <Card title="Budget" description="Enforced by the app before each request, not just provider billing alerts.">
            <form onSubmit={saveBudget} className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <TextField label="Monthly cap (USD)" type="number" step="0.01" min={0} value={budget.monthly_cap_usd} onChange={(e) => setBudget({ ...budget, monthly_cap_usd: e.target.value })} />
                <TextField label="Daily cap (USD)" type="number" step="0.01" min={0} value={budget.daily_cap_usd ?? ''} placeholder="No limit" onChange={(e) => setBudget({ ...budget, daily_cap_usd: e.target.value || null })} />
                <TextField label="Chat replies per hour" type="number" min={0} value={budget.hourly_request_limit ?? ''} placeholder="No limit" onChange={(e) => setBudget({ ...budget, hourly_request_limit: e.target.value ? Number(e.target.value) : null })} />
                <TextField label="Pause chat replies at (%)" type="number" min={0} max={100} value={budget.nonessential_cutoff_pct} onChange={(e) => setBudget({ ...budget, nonessential_cutoff_pct: Number(e.target.value) })} hint="Your own commands keep working up to 100%." />
              </div>
              {budgetMsg && <Notice tone={budgetMsg.tone}>{budgetMsg.text}</Notice>}
              <Button type="submit" disabled={busy}>Save budget</Button>
            </form>
          </Card>
          <Card
            title="API key"
            description="Stored encrypted on the server and never sent back to the browser."
            actions={
              cred?.source === 'tenant' ? <Badge tone="good">Your key ····{cred.key_hint}</Badge>
              : cred?.source === 'platform' ? <Badge tone="accent">Server key</Badge>
              : <Badge tone="warn">No key</Badge>
            }
          >
            <form onSubmit={saveKey} className="space-y-4">
              <TextField label={`New ${enabled.find((p) => p.name === ai.provider)?.label ?? ai.provider} key`} type="password" autoComplete="off" value={newKey} onChange={(e) => setNewKey(e.target.value)} minLength={10} />
              {keyMsg && <Notice tone={keyMsg.tone}>{keyMsg.text}</Notice>}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={busy || newKey.length < 10}>Verify and save</Button>
                <Button type="button" variant="secondary" onClick={testConnection} disabled={busy}>Test connection</Button>
                {cred?.source === 'tenant' && <Button type="button" variant="danger" onClick={removeKey} disabled={busy}>Remove key</Button>}
              </div>
            </form>
          </Card>
        </div>
      </div>
    </>
  )
}
