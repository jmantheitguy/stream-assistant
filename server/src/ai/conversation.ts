// Turns an incoming chat message into an AI reply, with budget and usage accounting.

import { and, desc, eq, lt } from 'drizzle-orm'
import { db, schema } from '../db'
import { log } from '../log'
import { type GenerateRequest, type GenerateResult, ProviderError, type Usage, emptyUsage } from './base'
import * as budget from './budget'
import { type Price, PriceMissing, estimateTokens, fromMicros, getPrice, usageCost, worstCaseCost } from './pricing'
import { TWITCH_MESSAGE_LIMIT, type ChatLine, buildDeveloperPrompt, buildMessages, findProhibited, looksLikeCode, takeReaction } from './prompt'
import { streamInfo } from '../twitch/stream'
import { ProviderUnavailable, getProvider, resolveApiKey } from './registry'

export type AIRequestRow = typeof schema.aiRequests.$inferSelect
type MessageSource = (typeof schema.messageSourceEnum.enumValues)[number]

export interface ReplyOutcome {
  messageId: string
  reply: string | null
  replyMessageId: string | null
  withheldReason: string | null
  error: string | null
  request: AIRequestRow | null
  newBudgetAlerts: number[]
  /** The VTube Studio reaction the AI picked from the ones it was offered, if any. */
  reaction: string | null
}

/** Exposed so tests can skip the backoff. */
export const timing = { sleep: (ms: number) => Bun.sleep(ms) }

async function history(tenantId: string, before: Date, limit: number, simulated: boolean): Promise<ChatLine[]> {
  if (limit === 0) return []
  const m = schema.chatMessages
  const rows = await db
    .select()
    .from(m)
    .where(and(eq(m.tenantId, tenantId), eq(m.isSimulated, simulated), lt(m.createdAt, before)))
    .orderBy(desc(m.createdAt))
    .limit(limit)
  return rows.reverse().map((r) => ({ author: r.authorName, text: r.content, fromAssistant: r.source === 'assistant' }))
}

export async function replyToChat(input: {
  tenantId: string
  author: string
  text: string
  source: MessageSource
  isSimulated: boolean
  priority?: budget.Priority
  /** The incoming message, when the caller already stored it (live chat stores every message). */
  incoming?: { id: string; createdAt: Date }
  /** VTube Studio reactions the AI may pick one of for this reply. */
  reactions?: string[]
}): Promise<ReplyOutcome> {
  const { tenantId, author, text, isSimulated } = input
  const [personality] = await db.select().from(schema.personalities).where(eq(schema.personalities.tenantId, tenantId))
  const [ai] = await db.select().from(schema.aiSettings).where(eq(schema.aiSettings.tenantId, tenantId))
  if (!personality || !ai) throw new Error('Channel is missing its personality or AI settings')

  const [incoming] = input.incoming
    ? [input.incoming]
    : await db.insert(schema.chatMessages).values({ tenantId, source: input.source, authorName: author, content: text, isSimulated }).returning()
  const outcome: ReplyOutcome = {
    messageId: incoming!.id,
    reply: null,
    replyMessageId: null,
    withheldReason: null,
    error: null,
    request: null,
    newBudgetAlerts: [],
    reaction: null,
  }

  const reactions = input.reactions ?? []
  const developerPrompt = buildDeveloperPrompt(personality, reactions.length > 0)
  let lines = await history(tenantId, incoming!.createdAt, ai.contextMessages, isSimulated)
  // The playground gets it too, so test replies match what chat would see.
  const stream = await streamInfo(tenantId)
  let messages = buildMessages(lines, author, text, stream, undefined, reactions)
  // Drop the oldest context until the estimate fits the configured input ceiling.
  while (lines.length && estimateTokens(developerPrompt + messages[0]!.content) > ai.maxInputTokens) {
    lines = lines.slice(1)
    messages = buildMessages(lines, author, text, stream, undefined, reactions)
  }
  const inputEstimate = estimateTokens(developerPrompt + messages[0]!.content)
  if (inputEstimate > ai.maxInputTokens) {
    outcome.error = 'The personality text is longer than the configured input token limit'
    return outcome
  }

  const configured: [string, string][] = [[ai.provider, ai.model]]
  if (ai.fallbackProvider && ai.fallbackModel) configured.push([ai.fallbackProvider, ai.fallbackModel])
  const keys = new Map<string, string>()
  for (const [provider] of configured) {
    try {
      const { key } = await resolveApiKey(tenantId, provider)
      if (key) keys.set(provider, key)
    } catch (err) {
      if (!(err instanceof ProviderUnavailable)) throw err
    }
  }
  const candidates = configured.filter(([p]) => keys.has(p))
  if (!candidates.length) {
    outcome.error = `No enabled provider with an API key is configured (tried ${configured.map(([p]) => p).join(', ')})`
    return outcome
  }
  const prices = new Map<string, Price>()
  try {
    for (const [p, m] of candidates) prices.set(`${p}/${m}`, await getPrice(p, m))
  } catch (err) {
    if (!(err instanceof PriceMissing)) throw err
    outcome.error = err.message
    return outcome
  }
  let reservation = 0n
  for (const price of prices.values()) {
    const cost = worstCaseCost(inputEstimate, ai.maxOutputTokens, price)
    if (cost > reservation) reservation = cost
  }
  reservation *= BigInt(candidates.length * (1 + ai.maxRetries)) // failed attempts can be billed too

  let row: AIRequestRow
  try {
    row = await budget.reserve({
      tenantId,
      priority: input.priority ?? 'normal',
      interactionType: 'chat_reply',
      provider: ai.provider,
      model: ai.model,
      amount: reservation,
      isSimulated,
    })
  } catch (err) {
    if (!(err instanceof budget.BudgetExceeded)) throw err
    outcome.error = err.message
    return outcome
  }

  const started = performance.now()
  let billed = 0n
  const used: Usage = emptyUsage()
  let attempts = 0
  let result: GenerateResult | null = null
  let lastError = ''
  let [provider, model] = candidates[0]!
  for (const [candidateProvider, candidateModel] of candidates) {
    const adapter = getProvider(candidateProvider)
    const price = prices.get(`${candidateProvider}/${candidateModel}`)!
    const request: GenerateRequest = {
      model: candidateModel,
      developerPrompt,
      messages,
      maxOutputTokens: ai.maxOutputTokens,
      timeoutS: ai.requestTimeoutS,
      reasoningEffort: ai.reasoningEffort,
      cacheKey: tenantId,
    }
    for (let attempt = 0; attempt <= ai.maxRetries; attempt++) {
      attempts++
      try {
        result = await adapter.generate(request, keys.get(candidateProvider)!)
        ;[provider, model] = [candidateProvider, candidateModel]
        break
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err
        billed += usageCost(err.usage, price)
        addUsage(used, err.usage)
        lastError = err.message
        log.warn('AI attempt failed', { tenant_id: tenantId, event: 'ai.attempt_failed' })
        if (!err.retryable) break
        if (attempt < ai.maxRetries) await timing.sleep(500 * 2 ** attempt + Math.random() * 250)
      }
    }
    if (result) break
  }

  const latencyMs = Math.round(performance.now() - started)
  let reply: { text: string } | null = null
  if (result) {
    billed += usageCost(result.usage, prices.get(`${provider}/${model}`)!)
    addUsage(used, result.usage)
    // A reaction tag is taken off before anything checks or posts the text.
    const picked = takeReaction(result.text, reactions)
    outcome.reaction = picked.reaction
    const textOut = picked.text.slice(0, TWITCH_MESSAGE_LIMIT).trim()
    const banned = findProhibited(textOut, personality.prohibitedPhrases)
    if (!textOut) outcome.withheldReason = `The model returned no text (${result.incompleteReason || 'empty reply'})`
    else if (banned) outcome.withheldReason = `Reply contained the prohibited phrase '${banned}'`
    else if (looksLikeCode(textOut)) outcome.withheldReason = 'Reply contained code, which Stream Assistant never posts'
    else reply = { text: textOut }
    if (!reply) outcome.reaction = null
  } else {
    outcome.error = lastError
  }

  await db.transaction(async (tx) => {
    const [settled] = await tx
      .update(schema.aiRequests)
      .set({
        status: result ? 'succeeded' : 'failed',
        provider,
        model,
        costUsd: fromMicros(billed),
        attempts,
        latencyMs,
        completedAt: new Date(),
        error: result ? null : lastError,
        providerResponseId: result?.responseId ?? null,
        inputTokens: used.inputTokens,
        cachedInputTokens: used.cachedInputTokens,
        cacheWriteTokens: used.cacheWriteStandardTokens + used.cacheWriteExtendedTokens,
        outputTokens: used.outputTokens,
        reasoningTokens: used.reasoningTokens,
      })
      .where(eq(schema.aiRequests.id, row.id))
      .returning()
    row = settled!
    if (reply) {
      const [sent] = await tx
        .insert(schema.chatMessages)
        .values({
          tenantId,
          source: 'assistant',
          authorName: personality.assistantName,
          content: reply.text,
          isSimulated,
          aiRequestId: row.id,
        })
        .returning({ id: schema.chatMessages.id })
      outcome.reply = reply.text
      outcome.replyMessageId = sent!.id
    }
    outcome.newBudgetAlerts = await budget.recordAlerts(tx, tenantId)
    await tx.update(schema.chatMessages).set({ aiRequestId: row.id }).where(eq(schema.chatMessages.id, incoming!.id))
  })
  outcome.request = row
  return outcome
}

function addUsage(total: Usage, add: Usage) {
  for (const key of Object.keys(total) as (keyof Usage)[]) total[key] += add[key]
}
