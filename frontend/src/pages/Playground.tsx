import { FlaskConical, Send, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Badge, Button, Card, Notice, PageHeader } from '../components/ui'
import { api, num, usd, type RequestStats } from '../lib/api'
import { useTenantPath } from '../lib/auth'

interface Message {
  id: string
  author: string
  text: string
  from_assistant: boolean
  created_at: string
  request: RequestStats | null
}

interface Reply {
  reply: string | null
  withheld_reason: string | null
  error: string | null
  request: RequestStats | null
  new_budget_alerts: number[]
}

function Stats({ r }: { r: RequestStats }) {
  return (
    <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted tabular-nums">
      <span>{r.model}</span>
      <span>in {num(r.input_tokens)}{r.cached_input_tokens ? ` (${num(r.cached_input_tokens)} cached)` : ''}</span>
      <span>out {num(r.output_tokens)}{r.reasoning_tokens ? ` (${num(r.reasoning_tokens)} reasoning)` : ''}</span>
      <span>{r.latency_ms != null ? `${num(r.latency_ms)} ms` : ''}</span>
      <span>{usd(r.cost_usd, 6)}</span>
      {r.attempts > 1 && <span>{r.attempts} attempts</span>}
    </div>
  )
}

export default function Playground() {
  const path = useTenantPath()
  const [messages, setMessages] = useState<Message[]>([])
  const [author, setAuthor] = useState('viewer123')
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'error' | 'warn'; text: string } | null>(null)
  const bottom = useRef<HTMLDivElement>(null)

  const load = useCallback(() => api<Message[]>('GET', path('/playground/messages')).then(setMessages), [path])
  useEffect(() => {
    load()
  }, [load])
  // Braces matter: scrollIntoView can return a Promise, which React would treat as a cleanup.
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [messages])

  async function send(e: FormEvent) {
    e.preventDefault()
    if (!text.trim()) return
    setSending(true)
    setNotice(null)
    try {
      const res = await api<Reply>('POST', path('/playground/messages'), { author, text })
      if (res.error) setNotice({ tone: 'error', text: res.error })
      else if (res.withheld_reason) setNotice({ tone: 'warn', text: `Reply withheld: ${res.withheld_reason}` })
      if (res.new_budget_alerts.length) {
        setNotice({ tone: 'warn', text: `You've now used ${Math.max(...res.new_budget_alerts)}% of this month's AI budget.` })
      }
      setText('')
      await load()
    } catch (err) {
      setNotice({ tone: 'error', text: (err as Error).message })
    } finally {
      setSending(false)
    }
  }

  async function clear() {
    if (!confirm('Clear the simulated chat? Usage records are kept.')) return
    await api('DELETE', path('/playground/messages'))
    await load()
  }

  return (
    <>
      <PageHeader
        title="Chat playground"
        description="Type as a viewer and see how your assistant replies. Replies use the real AI model, so they cost real money and count toward your budget."
        actions={
          <Button variant="secondary" onClick={clear} disabled={!messages.length}>
            <Trash2 size={14} /> Clear chat
          </Button>
        }
      />
      <Card
        title={
          <span className="flex items-center gap-2">
            Simulated Twitch chat <Badge tone="accent"><FlaskConical size={12} /> Simulated messages, real AI calls</Badge>
          </span>
        }
      >
        <div className="h-[28rem] space-y-3 overflow-y-auto rounded-lg border border-line bg-bg p-4" aria-live="polite">
          {!messages.length && <p className="pt-40 text-center text-sm text-muted">No messages yet. Say hi as a viewer.</p>}
          {messages.map((m) => (
            <div key={m.id} className={m.from_assistant ? 'rounded-md border-l-2 border-accent bg-panel-2/60 px-3 py-2' : 'px-3'}>
              <p className="text-sm">
                <span className={m.from_assistant ? 'font-semibold text-violet-300' : 'font-semibold text-sky-300'}>{m.author}</span>
                <span className="text-muted">: </span>
                {m.text}
              </p>
              {m.from_assistant && m.request && <Stats r={m.request} />}
              {!m.from_assistant && m.request && m.request.status === 'failed' && (
                <p className="mt-1 text-[11px] text-red-400">No reply: {m.request.error}</p>
              )}
            </div>
          ))}
          <div ref={bottom} />
        </div>
        {notice && (
          <div className="mt-3">
            <Notice tone={notice.tone}>{notice.text}</Notice>
          </div>
        )}
        <form onSubmit={send} className="mt-4 flex flex-col gap-2 sm:flex-row">
          <input
            aria-label="Viewer name"
            value={author}
            onChange={(e) => setAuthor(e.target.value.replace(/[^A-Za-z0-9_]/g, ''))}
            maxLength={25}
            required
            className="h-9 rounded-md border border-line bg-bg px-3 text-sm sm:w-40"
          />
          <input
            aria-label="Message"
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={500}
            placeholder="Type a chat message…"
            className="h-9 flex-1 rounded-md border border-line bg-bg px-3 text-sm"
          />
          <Button type="submit" disabled={sending || !text.trim()}>
            <Send size={14} /> {sending ? 'Waiting…' : 'Send'}
          </Button>
        </form>
      </Card>
    </>
  )
}
