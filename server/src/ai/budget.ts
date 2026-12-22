// Application-level spending limits.
//
// A request reserves its worst-case cost before calling the provider and settles to the
// actual cost afterwards. Reservations happen while holding a row lock on the tenant's
// budget settings, so concurrent requests, including ones on other server instances,
// cannot together overspend the cap.

import { and, count, eq, gte, sql } from 'drizzle-orm'
import { db, schema, type Tx } from '../db'
import { fromMicros, toMicros } from './pricing'

export const ALERT_THRESHOLDS = [50, 75, 90, 100] as const

export type Priority =
  | 'high' // the streamer's own commands and tests
  | 'normal' // chat engagement and other nonessential work

export class BudgetExceeded extends Error {}

export const monthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
export const dayStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
export const period = (now: Date) => now.toISOString().slice(0, 7)

const r = schema.aiRequests

// Settled rows count their actual cost. In-flight rows count their reservation. A row left
// "reserved" by a crash keeps counting, because the provider may have billed it.
export const COST = sql`coalesce(${r.costUsd}, ${r.reservedUsd})`

export async function spentSince(tx: Tx | typeof db, tenantId: string, since: Date): Promise<bigint> {
  const [row] = await tx
    .select({ total: sql<string>`coalesce(sum(${COST}), 0)::text` })
    .from(r)
    .where(and(eq(r.tenantId, tenantId), gte(r.createdAt, since)))
  return toMicros(row!.total)
}

const dollars = (micros: bigint) => `$${(Number(micros) / 1e6).toFixed(2)}`

/** Locks the tenant's budget row and returns why `amount` may not be spent, if it may not. */
async function refusal(tx: Tx, tenantId: string, priority: Priority, amount: bigint): Promise<string | null> {
  const [settings] = await tx
    .select()
    .from(schema.budgetSettings)
    .where(eq(schema.budgetSettings.tenantId, tenantId))
    .for('update')
  if (!settings) return 'No budget is configured for this channel'
  const now = new Date()
  const cap = toMicros(settings.monthlyCapUsd)
  const month = (await spentSince(tx, tenantId, monthStart(now))) + amount
  if (month > cap) return `Monthly AI budget of ${dollars(cap)} reached`
  if (priority === 'normal' && month * 100n > cap * BigInt(settings.nonessentialCutoffPct)) {
    return `Over ${settings.nonessentialCutoffPct}% of the monthly budget; only streamer commands run now`
  }
  if (settings.dailyCapUsd != null) {
    const daily = toMicros(settings.dailyCapUsd)
    if ((await spentSince(tx, tenantId, dayStart(now))) + amount > daily) return `Daily AI budget of ${dollars(daily)} reached`
  }
  if (priority === 'normal' && settings.hourlyRequestLimit != null) {
    const [row] = await tx
      .select({ n: count() })
      .from(r)
      .where(and(eq(r.tenantId, tenantId), gte(r.createdAt, new Date(now.getTime() - 3600_000))))
    if (row!.n >= settings.hourlyRequestLimit) return `Hourly limit of ${settings.hourlyRequestLimit} AI requests reached`
  }
  return null
}

export interface ReserveInput {
  tenantId: string
  priority: Priority
  interactionType: string
  provider: string
  model: string
  amount: bigint
  isSimulated: boolean
}

/** Inserts a reserved ai_requests row and commits, or throws BudgetExceeded. */
export async function reserve(input: ReserveInput): Promise<typeof r.$inferSelect> {
  return db.transaction(async (tx) => {
    const reason = await refusal(tx, input.tenantId, input.priority, input.amount)
    if (reason) throw new BudgetExceeded(reason) // rolls back, releasing the row lock
    const [row] = await tx
      .insert(r)
      .values({
        tenantId: input.tenantId,
        interactionType: input.interactionType,
        priority: input.priority,
        isSimulated: input.isSimulated,
        status: 'reserved',
        provider: input.provider,
        model: input.model,
        reservedUsd: fromMicros(input.amount),
      })
      .returning()
    return row!
  })
}

/** Stores each newly crossed threshold once per month and returns the new ones. */
export async function recordAlerts(tx: Tx, tenantId: string): Promise<number[]> {
  const [settings] = await tx
    .select({ cap: schema.budgetSettings.monthlyCapUsd })
    .from(schema.budgetSettings)
    .where(eq(schema.budgetSettings.tenantId, tenantId))
  const cap = settings ? toMicros(settings.cap) : 0n
  if (cap === 0n) return []
  const now = new Date()
  const spent = await spentSince(tx, tenantId, monthStart(now))
  const fresh: number[] = []
  for (const threshold of ALERT_THRESHOLDS) {
    if (spent * 100n < cap * BigInt(threshold)) continue
    const inserted = await tx
      .insert(schema.budgetAlerts)
      .values({ tenantId, period: period(now), thresholdPct: threshold })
      .onConflictDoNothing()
      .returning({ id: schema.budgetAlerts.id })
    if (inserted.length) fresh.push(threshold)
  }
  return fresh
}
