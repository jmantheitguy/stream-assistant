// Credential encryption, token hashing, and a simple rate limiter.

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { config } from './config'
import { sql } from './db'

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
 * Fixed-window counter in Postgres, so limits survive restarts and hold across instances.
 * One atomic upsert per check: the window resets once it has passed.
 */
export class RateLimiter {
  constructor(
    private limit: number,
    private windowMs: number,
  ) {}

  async allow(key: string): Promise<boolean> {
    const rows = await sql<{ hits: number }[]>`
      insert into rate_limits (key, window_start, hits) values (${key}, now(), 1)
      on conflict (key) do update set
        hits = case when rate_limits.window_start < now() - ${`${this.windowMs} milliseconds`}::interval then 1 else rate_limits.hits + 1 end,
        window_start = case when rate_limits.window_start < now() - ${`${this.windowMs} milliseconds`}::interval then now() else rate_limits.window_start end
      returning hits`
    return rows[0]!.hits <= this.limit
  }
}

export const loginLimiter = new RateLimiter(10, 15 * 60 * 1000)
/** Reset emails per address, so nobody can flood someone's inbox. */
export const resetEmailLimiter = new RateLimiter(5, 3600 * 1000)
