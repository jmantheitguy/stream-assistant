import { AlertCircle, Bot, FlaskConical, KeyRound, MessagesSquare, Send, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { useLayout } from '../components/Layout'
import { Badge, Button, Card, EmptyState, Notice, PageHeader } from '../components/ui'
import { api, friendlyError, isSetupError, num, usdExact, type RequestStats } from '../lib/api'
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
  const parts = [
    r.latency_ms != null ? `${(r.latency_ms / 1000).toFixed(1)} s` : null,
    `${num(r.input_tokens)} in${r.cached_input_tokens ? ` (${num(r.cached_input_tokens)} cached)` : ''}`,
    `${num(r.output_tokens)} out`,
    usdExact(r.cost_usd),
    r.attempts > 1 ? `${r.attempts} attempts` : null,
  ].filter(Boolean)
  return <p className="mt-1 text-xs text-faint tabular-nums">{parts.join(' · ')}</p>
}

function AssistantRow({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3 rounded-lg bg-violet-500/[0.06] px-3 py-2.5">
      <div className="grid size-7 shrink-0 place-items-center rounded-full bg-violet-500/20 text-violet-300">
        <Bot size={15} />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold text-violet-300">{name}</p>
        <div className="mt-0.5">{children}</div>
      </div>
    </div>
  )
}

export default function Playground() {
  const path = useTenantPath()
  const { hasKey } = useLayout()
  const [messages, setMessages] = useState<Message[]>([])
  const [author, setAuthor] = useState('viewer123')
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [pending, setPending] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [assistantName, setAssistantName] = useState('Assistant')
  const bottom = useRef<HTMLDivElement>(null)

  const load = useCallback(() => api<Message[]>('GET', path('/playground/messages')).then(setMessages), [path])
  useEffect(() => {
    load()
    api<{ assistant_name: string }>('GET', path('/personality')).then((p) => setAssistantName(p.assistant_name))
  }, [load, path])
  // Braces matter: scrollIntoView can return a Promise, which React would treat as a cleanup.
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [messages, pending])

  async function send(e: FormEvent) {
    e.preventDefault()
    if (!text.trim()) return
    setSending(true)
    setPending(text)
    setNotice(null)
    try {
      const res = await api<Reply>('POST', path('/playground/messages'), { author, text })
      if (res.withheld_reason) setNotice(`Reply withheld: ${res.withheld_reason}`)
      if (res.new_budget_alerts.length) setNotice(`You've now used ${Math.max(...res.new_budget_alerts)}% of this month's AI budget.`)
      setText('')
      await load()
    } catch (err) {
      setNotice((err as Error).message)
    } finally {
      setSending(false)
      setPending(null)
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
        description="Chat as a viewer to see how your Stream Assistant answers. Replies use the real AI model and count toward your budget."
        actions={
          <Button variant="secondary" onClick={clear} disabled={!messages.length}>
            <Trash2 size={14} /> Clear chat
          </Button>
        }
      />
      <Card
        title="Simulated chat"
        actions={
          <Badge>
            <FlaskConical size={12} /> Test messages · real AI
          </Badge>
        }
        bodyClassName="flex flex-col px-0 pb-0"
      >
        <div className="h-[calc(100vh-23rem)] min-h-64 space-y-1 overflow-y-auto border-y border-line px-5 py-4" aria-live="polite">
          {!messages.length && !pending && (
            <EmptyState icon={MessagesSquare} title="Start a conversation">
              Type a message below as if you were a viewer. Try a question, a joke, or an attempt to break the rules.
            </EmptyState>
          )}
          {messages.map((m, i) => {
            if (m.from_assistant)
              return (
                <AssistantRow key={m.id} name={m.author}>
                  <p className="text-sm">{m.text}</p>
                  {m.request && <Stats r={m.request} />}
                </AssistantRow>
              )
            const answered = messages[i + 1]?.from_assistant
            const error = m.request?.error ?? (hasKey === false ? 'No API key is configured for openai' : null)
            const setup = isSetupError(error)
            // Only the latest unanswered message gets the full explanation; earlier ones stay quiet.
            const isLatestUnanswered = !messages.slice(i + 1).some((n) => !n.from_assistant)
            return (
              <div key={m.id}>
                <div className="px-3 py-2">
                  <p className="text-sm">
                    <span className="mr-2 font-semibold text-sky-300">{m.author}</span>
                    {m.text}
                  </p>
                  {!answered && !isLatestUnanswered && <p className="mt-0.5 text-xs text-faint">Not answered</p>}
                </div>
                {!answered && isLatestUnanswered && (
                  <AssistantRow name={assistantName}>
                    <p className={`inline-flex items-center gap-1.5 text-[13px] ${setup ? 'text-amber-300' : 'text-red-300'}`} title={error ?? undefined}>
                      {setup ? <KeyRound size={14} /> : <AlertCircle size={14} />}
                      {friendlyError(error)}
                      {setup && (
                        <Link to="/ai#api-key" className="ml-1 font-medium underline underline-offset-2">
                          Add a key
                        </Link>
                      )}
                    </p>
                  </AssistantRow>
                )}
              </div>
            )
          })}
          {pending && (
            <>
              <div className="px-3 py-2">
                <p className="text-sm">
                  <span className="mr-2 font-semibold text-sky-300">{author}</span>
                  {pending}
                </p>
              </div>
              <AssistantRow name={assistantName}>
                <p className="flex h-5 items-center gap-1 text-violet-300" aria-label="Assistant is typing">
                  {[0, 1, 2].map((i) => (
                    <span key={i} className="size-1.5 rounded-full bg-current" style={{ animation: `blink 1.2s ${i * 0.2}s infinite` }} />
                  ))}
                </p>
              </AssistantRow>
            </>
          )}
          <div ref={bottom} />
        </div>
        {notice && (
          <div className="px-5 pt-4">
            <Notice tone="warn">{notice}</Notice>
          </div>
        )}
        <form onSubmit={send} className="flex flex-col gap-2 p-4 sm:flex-row">
          <div className="flex h-10 items-center rounded-lg border border-line-strong bg-bg pl-3 text-sm focus-within:border-accent sm:w-44">
            <span className="text-faint">as</span>
            <input
              aria-label="Viewer name"
              value={author}
              onChange={(e) => setAuthor(e.target.value.replace(/[^A-Za-z0-9_]/g, ''))}
              maxLength={25}
              required
              className="h-full min-w-0 flex-1 bg-transparent px-2 font-medium text-sky-300 focus:outline-none"
            />
          </div>
          <input
            aria-label="Message"
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={500}
            placeholder="Send a message as a viewer…"
            className="h-10 flex-1 rounded-lg border border-line-strong bg-bg px-3 text-sm placeholder:text-faint focus:border-accent focus:outline-none"
          />
          <Button type="submit" className="h-10" disabled={sending || !text.trim()}>
            <Send size={14} /> Send
          </Button>
        </form>
      </Card>
    </>
  )
}
