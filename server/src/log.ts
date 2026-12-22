// JSON logs with secret redaction applied to every line.

import { config } from './config'

const PATTERNS: [RegExp, string][] = [
  [/sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]'],
  [/\b(bearer|oauth:?)\s+[A-Za-z0-9._-]{8,}/gi, '$1 [REDACTED]'],
  [/("?(?:password|api_key|secret|token|authorization)"?\s*[:=]\s*)"?[^\s",}]+/gi, '$1[REDACTED]'],
  [/postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/g, 'postgresql://[REDACTED]@'],
]

export function redact(text: string): string {
  return PATTERNS.reduce((t, [re, sub]) => t.replace(re, sub), text)
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const
type Level = keyof typeof LEVELS

function write(level: Level, msg: string, fields: Record<string, unknown> = {}) {
  if (LEVELS[level] < LEVELS[config.LOG_LEVEL]) return
  const entry: Record<string, unknown> = { ts: new Date().toISOString(), level, msg: redact(msg) }
  for (const [key, value] of Object.entries(fields)) {
    if (value instanceof Error) entry[key] = redact(value.stack ?? value.message)
    else if (value !== undefined) entry[key] = typeof value === 'string' ? redact(value) : value
  }
  console.log(JSON.stringify(entry))
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) => write('debug', msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => write('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => write('warn', msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => write('error', msg, fields),
}
