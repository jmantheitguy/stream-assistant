// Credential encryption, token hashing, and a simple rate limiter.

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { config } from './config'

const KEY = Buffer.from(config.ENCRYPTION_KEY, 'base64')
const VERSION = 1

/** AES-256-GCM. Layout: version byte, 12-byte IV, ciphertext, 16-byte tag. */
export function encryptSecret(plaintext: string): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', KEY, iv)
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([Buffer.from([VERSION]), iv, body, cipher.getAuthTag()])
}

export function decryptSecret(data: Buffer): string {
  if (data[0] !== VERSION) throw new Error('Unknown ciphertext version')
  const iv = data.subarray(1, 13)
  const tag = data.subarray(data.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', KEY, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data.subarray(13, data.length - 16)), decipher.final()]).toString('utf8')
}

export const newToken = () => randomBytes(32).toString('base64url')
export const hashToken = (token: string) => createHash('sha256').update(token).digest()

/** CSRF token bound to one session: an HMAC of its token, so nothing extra is stored. */
export const csrfFor = (sessionToken: string) =>
  createHmac('sha256', config.BETTER_AUTH_SECRET).update(`csrf:${sessionToken}`).digest('base64url')

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * Sliding-window limiter held in process memory. Good enough for one instance; move it to
 * Postgres or Redis before running several, or each instance allows the full limit.
 */
export class RateLimiter {
  readonly hits = new Map<string, number[]>()
  constructor(
    private limit: number,
    private windowMs: number,
  ) {}

  allow(key: string): boolean {
    const now = performance.now()
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t <= this.windowMs)
    if (recent.length >= this.limit) {
      this.hits.set(key, recent)
      return false
    }
    recent.push(now)
    this.hits.set(key, recent)
    return true
  }
}

export const loginLimiter = new RateLimiter(10, 15 * 60 * 1000)
