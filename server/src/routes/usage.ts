// Usage, cost, and audit reporting. Every figure comes from stored provider-reported usage.

import { and, asc, desc, eq, gte, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { COST, dayStart, monthStart, period } from '../ai/budget'
import { fromMicros, toMicros } from '../ai/pricing'
import { db, schema } from '../db'
import { type AppEnv, moderatorOrStreamer, streamerOnly } from '../http'

const r = schema.aiRequests
const ok = sql`${r.status} = 'succeeded'`
const int = (expr: ReturnType<typeof sql>) => sql<number>`(${expr})::int`
const money = (expr: ReturnType<typeof sql>) => sql<string>`(${expr})::text`
const avgLatency = sql<number | null>`round(avg(${r.latencyMs}) filter (where ${ok}))::int`

async function totals(tenantId: string, since: Date) {
  const [t] = await db
    .select({
      requests: int(sql`count(*)`),
      succeeded: int(sql`count(*) filter (where ${ok})`),
      failed: int(sql`count(*) filter (where ${r.status} = 'failed')`),
      cost_usd: money(sql`coalesce(sum(${COST}), 0)`),
      simulated_cost_usd: money(sql`coalesce(sum(${COST}) filter (where ${r.isSimulated}), 0)`),
      input_tokens: int(sql`coalesce(sum(${r.inputTokens}), 0)`),
      cached_input_tokens: int(sql`coalesce(sum(${r.cachedInputTokens}), 0)`),
      cache_write_tokens: int(sql`coalesce(sum(${r.cacheWriteTokens}), 0)`),
      output_tokens: int(sql`coalesce(sum(${r.outputTokens}), 0)`),
      reasoning_tokens: int(sql`coalesce(sum(${r.reasoningTokens}), 0)`),
      avg_latency_ms: avgLatency,
    })
    .from(r)
    .where(and(eq(r.tenantId, tenantId), gte(r.createdAt, since)))
  return t!
}

export const usageRoutes = new Hono<AppEnv>()
  .get('/usage/summary', moderatorOrStreamer, async (c) => {
    const { tenantId } = c.get('access')
    const now = new Date()
    const today = await totals(tenantId, dayStart(now))
    const month = await totals(tenantId, monthStart(now))
    const [budget] = await db.select().from(schema.budgetSettings).where(eq(schema.budgetSettings.tenantId, tenantId))
    const cap = budget ? toMicros(budget.monthlyCapUsd) : 0n

    const day = sql<string>`to_char(timezone('UTC', ${r.createdAt}), 'YYYY-MM-DD')`
    const daily = await db
      .select({
        day,
        requests: int(sql`count(*)`),
        cost_usd: money(sql`coalesce(sum(${COST}), 0)`),
        input_tokens: int(sql`coalesce(sum(${r.inputTokens}), 0)`),
        output_tokens: int(sql`coalesce(sum(${r.outputTokens}), 0)`),
        avg_latency_ms: avgLatency,
        errors: int(sql`count(*) filter (where ${r.status} = 'failed')`),
      })
      .from(r)
      .where(and(eq(r.tenantId, tenantId), gte(r.createdAt, new Date(dayStart(now).getTime() - 29 * 86400_000))))
      .groupBy(day)
      .orderBy(day)
    const byType = await db
      .select({ interaction_type: r.interactionType, requests: int(sql`count(*)`), cost_usd: money(sql`coalesce(sum(${COST}), 0)`) })
      .from(r)
      .where(and(eq(r.tenantId, tenantId), gte(r.createdAt, monthStart(now))))
      .groupBy(r.interactionType)
    const alerts = await db
      .select({ pct: schema.budgetAlerts.thresholdPct })
      .from(schema.budgetAlerts)
      .where(and(eq(schema.budgetAlerts.tenantId, tenantId), eq(schema.budgetAlerts.period, period(now))))
      .orderBy(asc(schema.budgetAlerts.thresholdPct))

    // Straight-line projection from spending so far this month.
    const start = monthStart(now)
    const daysElapsed = Math.max((now.getTime() - start.getTime()) / 86400_000, 0.5)
    const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate()
    const spent = toMicros(month.cost_usd)
    const remaining = cap - spent
    return c.json({
      today,
      month,
      monthly_cap_usd: budget?.monthlyCapUsd ?? '0',
      daily_cap_usd: budget?.dailyCapUsd ?? null,
      remaining_month_usd: fromMicros(remaining > 0n ? remaining : 0n),
      projected_month_usd: ((Number(spent) / 1e6 / daysElapsed) * daysInMonth).toFixed(4),
      alerts_this_month: alerts.map((a) => a.pct),
      daily,
      by_type: byType,
    })
  })

  .get('/usage/requests', moderatorOrStreamer, async (c) => {
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200)
    const rows = await db.select().from(r).where(eq(r.tenantId, c.get('access').tenantId)).orderBy(desc(r.createdAt)).limit(limit)
    return c.json(
      rows.map((x) => ({
        id: x.id,
        created_at: x.createdAt,
        interaction_type: x.interactionType,
        priority: x.priority,
        is_simulated: x.isSimulated,
        status: x.status,
        provider: x.provider,
        model: x.model,
        input_tokens: x.inputTokens,
        cached_input_tokens: x.cachedInputTokens,
        cache_write_tokens: x.cacheWriteTokens,
        output_tokens: x.outputTokens,
        reasoning_tokens: x.reasoningTokens,
        latency_ms: x.latencyMs,
        cost_usd: x.costUsd,
        reserved_usd: x.reservedUsd,
        attempts: x.attempts,
        error: x.error,
      })),
    )
  })

  .get('/audit-logs', streamerOnly, async (c) => {
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100) || 100, 1), 500)
    const a = schema.auditLogs
    const rows = await db
      .select({
        id: a.id,
        created_at: a.createdAt,
        action: a.action,
        actor_user_id: a.actorUserId,
        actor_name: schema.user.name,
        ip: a.ip,
        details: a.details,
      })
      .from(a)
      .leftJoin(schema.user, eq(schema.user.id, a.actorUserId))
      .where(eq(a.tenantId, c.get('access').tenantId))
      .orderBy(desc(a.createdAt), desc(a.id))
      .limit(limit)
    return c.json(rows)
  })
