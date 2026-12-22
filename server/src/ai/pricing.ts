// Cost calculation from provider-reported usage and the model_prices table.
//
// Money is held as bigint micro-dollars (1e-6 USD), matching the numeric(12, 6) columns,
// so sums and comparisons are exact.

import { and, desc, eq, lte } from 'drizzle-orm'
import { db, schema } from '../db'
import type { Usage } from './base'

export type Price = typeof schema.modelPrices.$inferSelect

export class PriceMissing extends Error {}

/** "0.950000" or 0.95 -> 950000n. Accepts up to six decimals. */
export function toMicros(value: string | number): bigint {
  const text = typeof value === 'number' ? value.toFixed(6) : value.trim()
  const negative = text.startsWith('-')
  const [whole, frac = ''] = text.replace(/^[-+]/, '').split('.')
  const micros = BigInt(whole || '0') * 1_000_000n + BigInt((frac + '000000').slice(0, 6))
  return negative ? -micros : micros
}

/** 950000n -> "0.950000" */
export function fromMicros(micros: bigint): string {
  const negative = micros < 0n
  const abs = negative ? -micros : micros
  const text = `${abs / 1_000_000n}.${(abs % 1_000_000n).toString().padStart(6, '0')}`
  return negative ? `-${text}` : text
}

/** tokens x (USD per million tokens), rounded half-even to whole micro-dollars. */
function perMillion(sum: bigint): bigint {
  // sum is tokens x micro-dollars per Mtok, so dividing by 1e6 yields micro-dollars.
  const q = sum / 1_000_000n
  const r = sum % 1_000_000n
  if (r > 500_000n || (r === 500_000n && q % 2n === 1n)) return q + 1n
  return q
}

export async function getPrice(provider: string, model: string): Promise<Price> {
  const [price] = await db
    .select()
    .from(schema.modelPrices)
    .where(
      and(eq(schema.modelPrices.provider, provider), eq(schema.modelPrices.model, model), lte(schema.modelPrices.effectiveFrom, new Date())),
    )
    .orderBy(desc(schema.modelPrices.effectiveFrom))
    .limit(1)
  // Without a price the budget cannot be enforced, so the request must not run.
  if (!price) throw new PriceMissing(`No price is configured for ${provider}/${model}`)
  return price
}

type Rates = Pick<Price, 'inputPerMtok' | 'cachedInputPerMtok' | 'cacheWritePerMtok' | 'cacheWriteExtendedPerMtok' | 'outputPerMtok'>

/** Each input token is billed once: as ordinary input, a cache read, or a cache write. */
export function usageCost(u: Usage, price: Rates): bigint {
  const ordinary = u.inputTokens - u.cachedInputTokens - u.cacheWriteStandardTokens - u.cacheWriteExtendedTokens
  const t = (n: number) => BigInt(n)
  return perMillion(
    t(ordinary) * toMicros(price.inputPerMtok) +
      t(u.cachedInputTokens) * toMicros(price.cachedInputPerMtok) +
      t(u.cacheWriteStandardTokens) * toMicros(price.cacheWritePerMtok) +
      t(u.cacheWriteExtendedTokens) * toMicros(price.cacheWriteExtendedPerMtok) +
      t(u.outputTokens) * toMicros(price.outputPerMtok),
  )
}

/** Deliberately high (about 3 characters per token) so reservations err on the safe side. */
export const estimateTokens = (text: string) => Math.floor(text.length / 3) + 16

/** Upper bound used to reserve budget before a call: all input at the highest input rate. */
export function worstCaseCost(inputTokens: number, maxOutputTokens: number, price: Rates): bigint {
  const rates = [price.inputPerMtok, price.cacheWritePerMtok, price.cacheWriteExtendedPerMtok].map(toMicros)
  const inputRate = rates.reduce((a, b) => (a > b ? a : b))
  return perMillion(BigInt(inputTokens) * inputRate + BigInt(maxOutputTokens) * toMicros(price.outputPerMtok))
}
