// Transactional email through Resend's HTTP API. Off unless RESEND_API_KEY is set; callers
// learn whether a message went out and fall back to showing the link instead.

import { config } from './config'
import { log } from './log'

export interface Email {
  to: string
  subject: string
  text: string
  html: string
}

export const emailEnabled = () => !!config.RESEND_API_KEY

async function sendWithResend(msg: Email): Promise<void> {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: config.EMAIL_FROM, to: [msg.to], subject: msg.subject, text: msg.text, html: msg.html }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`Resend responded ${res.status}: ${(await res.text()).slice(0, 300)}`)
}

/** Tests replace `send` to capture messages instead of calling Resend. */
export const mailer = { send: sendWithResend }

/** Sends one email. Returns false when email is off or delivery failed (logged, never thrown). */
export async function sendEmail(msg: Email): Promise<boolean> {
  if (!emailEnabled()) return false
  try {
    await mailer.send(msg)
    return true
  } catch (err) {
    log.error('Email delivery failed', { event: 'email.failed', subject: msg.subject, exc: err })
    return false
  }
}

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)

export const appUrl = (path = '/') => `${config.PUBLIC_BASE_URL.replace(/\/+$/, '')}${path}`

/**
 * A short message with an optional button. Lines are plain text (names come from users,
 * so they are escaped), and the same content becomes the plain-text part.
 */
export function message(to: string, subject: string, lines: string[], action?: { label: string; url: string }, footer?: string): Email {
  const text = [...lines, ...(action ? [`${action.label}: ${action.url}`] : []), ...(footer ? [footer] : [])].join('\n\n')
  const paragraph = (l: string) => `<p style="margin:0 0 16px;font-size:15px;line-height:1.5;color:#1f2937">${escape(l)}</p>`
  const button = action
    ? `<p style="margin:24px 0"><a href="${escape(action.url)}" style="display:inline-block;background:#7c3aed;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px">${escape(action.label)}</a></p>` +
      `<p style="margin:0 0 16px;font-size:12px;color:#6b7280">Or open this link: ${escape(action.url)}</p>`
    : ''
  const foot = footer ? `<p style="margin:24px 0 0;font-size:12px;color:#6b7280">${escape(footer)}</p>` : ''
  const html =
    `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;margin:0 auto;padding:24px">` +
    `<p style="margin:0 0 24px;font-weight:600;font-size:14px;color:#7c3aed">Stream Assistant</p>` +
    lines.map(paragraph).join('') +
    button +
    foot +
    `</div>`
  return { to, subject, text, html }
}
