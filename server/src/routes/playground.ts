// Simulated Twitch chat. Replies use the real AI provider and count toward the real budget.

import { and, desc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { type AIRequestRow, replyToChat } from '../ai/conversation'
import { db, schema } from '../db'
import { type AppEnv, audit, clientIp, allowedTo, parseBody } from '../http'

const MessageBody = z.object({
  author: z
    .string()
    .min(1)
    .max(25)
    .regex(/^[A-Za-z0-9_]+$/, 'Use letters, numbers, and underscores'),
  text: z.string().min(1).max(500),
})

export function requestStats(r: AIRequestRow | null) {
  if (!r) return null
  return {
    id: r.id,
    status: r.status,
    provider: r.provider,
    model: r.model,
    input_tokens: r.inputTokens,
    cached_input_tokens: r.cachedInputTokens,
    cache_write_tokens: r.cacheWriteTokens,
    output_tokens: r.outputTokens,
    reasoning_tokens: r.reasoningTokens,
    latency_ms: r.latencyMs,
    cost_usd: r.costUsd,
    attempts: r.attempts,
    error: r.error,
  }
}

const m = schema.chatMessages

export const playgroundRoutes = new Hono<AppEnv>()
  .post('/messages', allowedTo('playground'), async (c) => {
    const body = await parseBody(c, MessageBody)
    const outcome = await replyToChat({
      tenantId: c.get('access').tenantId,
      author: body.author,
      text: body.text,
      source: 'simulated_chat',
      isSimulated: true,
    })
    return c.json({
      reply: outcome.reply,
      withheld_reason: outcome.withheldReason,
      error: outcome.error,
      request: requestStats(outcome.request),
      new_budget_alerts: outcome.newBudgetAlerts,
    })
  })

  .get('/messages', allowedTo('playground'), async (c) => {
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100) || 100, 1), 500)
    const rows = await db
      .select({ message: m, request: schema.aiRequests })
      .from(m)
      .leftJoin(schema.aiRequests, eq(schema.aiRequests.id, m.aiRequestId))
      .where(and(eq(m.tenantId, c.get('access').tenantId), eq(m.isSimulated, true)))
      .orderBy(desc(m.createdAt))
      .limit(limit)
    return c.json(
      rows.reverse().map(({ message, request }) => ({
        id: message.id,
        author: message.authorName,
        text: message.content,
        from_assistant: message.source === 'assistant',
        created_at: message.createdAt,
        request: requestStats(request),
      })),
    )
  })

  .delete('/messages', allowedTo('playground'), async (c) => {
    // Clears simulated chat history. Usage records stay, because they reflect real spending.
    const { tenantId } = c.get('access')
    await db.transaction(async (tx) => {
      await tx.delete(m).where(and(eq(m.tenantId, tenantId), eq(m.isSimulated, true)))
      await audit(tx, 'playground.cleared', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c) })
    })
    return c.body(null, 204)
  })
