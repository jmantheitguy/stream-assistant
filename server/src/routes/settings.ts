// Per-channel configuration: personality, AI model settings, budget, and provider keys.

import { and, asc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { ProviderError } from '../ai/base'
import { PriceMissing, getPrice } from '../ai/pricing'
import { PROVIDERS, enabledProviders, getProvider, resolveApiKey } from '../ai/registry'
import { db, schema } from '../db'
import { type AppEnv, HttpError, audit, clientIp, allowedTo, anyAllowed, anyMember, parseBody } from '../http'
import { encryptSecret } from '../security'

const text = (max = 4000) => z.string().max(max).default('')

const PersonalityBody = z.object({
  assistant_name: z.string().min(1).max(50),
  persona: text(),
  lore: text(),
  communication_style: text(),
  humor_level: z.number().int().min(0).max(10),
  response_length: z.enum(['short', 'medium', 'long']),
  language: z.string().min(1).max(50),
  preferred_phrases: z.array(z.string().max(200)).max(30).default([]),
  prohibited_phrases: z.array(z.string().max(200)).max(100).default([]),
  boundaries: text(),
  stream_knowledge: text(8000),
  pronunciations: z
    .record(z.string().max(100), z.string().max(200))
    .refine((v) => Object.keys(v).length <= 50, 'At most 50 pronunciations')
    .default({}),
  custom_instructions: text(),
})

type PersonalityRow = typeof schema.personalities.$inferSelect

const personalityOut = (p: PersonalityRow) => ({
  assistant_name: p.assistantName,
  persona: p.persona,
  lore: p.lore,
  communication_style: p.communicationStyle,
  humor_level: p.humorLevel,
  response_length: p.responseLength,
  language: p.language,
  preferred_phrases: p.preferredPhrases,
  prohibited_phrases: p.prohibitedPhrases,
  boundaries: p.boundaries,
  stream_knowledge: p.streamKnowledge,
  pronunciations: p.pronunciations,
  custom_instructions: p.customInstructions,
})

const AISettingsBody = z.object({
  provider: z.string().max(40),
  model: z.string().min(1).max(100),
  fallback_provider: z.string().max(40).nullable().default(null),
  fallback_model: z.string().max(100).nullable().default(null),
  max_output_tokens: z.number().int().min(16).max(4000),
  reasoning_effort: z.enum(['none', 'low', 'medium', 'high']).nullable(),
  request_timeout_s: z.number().int().min(5).max(120),
  max_retries: z.number().int().min(0).max(3),
  context_messages: z.number().int().min(0).max(50),
  max_input_tokens: z.number().int().min(500).max(100_000),
})

type AIRow = typeof schema.aiSettings.$inferSelect

const aiOut = (a: AIRow) => ({
  provider: a.provider,
  model: a.model,
  fallback_provider: a.fallbackProvider,
  fallback_model: a.fallbackModel,
  max_output_tokens: a.maxOutputTokens,
  reasoning_effort: a.reasoningEffort,
  request_timeout_s: a.requestTimeoutS,
  max_retries: a.maxRetries,
  context_messages: a.contextMessages,
  max_input_tokens: a.maxInputTokens,
})

// Dollar amounts with at most two decimals, sent as numbers or strings.
const money = z
  .union([z.number(), z.string()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(v), 'Use a dollar amount with at most two decimals')
  .refine((v) => Number(v) <= 10_000, 'At most $10,000')

const BudgetBody = z.object({
  monthly_cap_usd: money,
  daily_cap_usd: money.nullable().default(null),
  hourly_request_limit: z.number().int().min(0).max(10_000).nullable().default(null),
  nonessential_cutoff_pct: z.number().int().min(0).max(100),
})

type BudgetRow = typeof schema.budgetSettings.$inferSelect

const budgetOut = (b: BudgetRow) => ({
  monthly_cap_usd: b.monthlyCapUsd,
  daily_cap_usd: b.dailyCapUsd,
  hourly_request_limit: b.hourlyRequestLimit,
  nonessential_cutoff_pct: b.nonessentialCutoffPct,
})

const CredentialBody = z.object({ api_key: z.string().min(10).max(300) })

async function one<T>(rows: Promise<T[]>): Promise<T> {
  const [row] = await rows
  if (!row) throw new HttpError(404, 'Not found')
  return row
}

export const settingsRoutes = new Hono<AppEnv>()
  .get('/personality', anyMember, async (c) => {
    const { tenantId } = c.get('access')
    const p = await one(db.select().from(schema.personalities).where(eq(schema.personalities.tenantId, tenantId)))
    return c.json(personalityOut(p))
  })

  .put('/personality', allowedTo('personality'), async (c) => {
    const body = await parseBody(c, PersonalityBody)
    const { tenantId } = c.get('access')
    const row = await db.transaction(async (tx) => {
      const updated = await one(
        tx
          .update(schema.personalities)
          .set({
            assistantName: body.assistant_name,
            persona: body.persona,
            lore: body.lore,
            communicationStyle: body.communication_style,
            humorLevel: body.humor_level,
            responseLength: body.response_length,
            language: body.language,
            preferredPhrases: body.preferred_phrases,
            prohibitedPhrases: body.prohibited_phrases,
            boundaries: body.boundaries,
            streamKnowledge: body.stream_knowledge,
            pronunciations: body.pronunciations,
            customInstructions: body.custom_instructions,
            updatedAt: new Date(),
          })
          .where(eq(schema.personalities.tenantId, tenantId))
          .returning(),
      )
      await audit(tx, 'personality.updated', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c) })
      return updated
    })
    return c.json(personalityOut(row))
  })

  .get('/ai-settings', anyAllowed('ai_budget', 'api_keys'), async (c) => {
    const row = await one(db.select().from(schema.aiSettings).where(eq(schema.aiSettings.tenantId, c.get('access').tenantId)))
    return c.json(aiOut(row))
  })

  .put('/ai-settings', allowedTo('ai_budget'), async (c) => {
    const body = await parseBody(c, AISettingsBody)
    const { tenantId } = c.get('access')
    const pairs: [string, string][] = [[body.provider, body.model]]
    if (body.fallback_provider || body.fallback_model) {
      if (!(body.fallback_provider && body.fallback_model)) throw new HttpError(422, 'Set both fallback provider and model, or neither')
      pairs.push([body.fallback_provider, body.fallback_model])
    }
    for (const [provider, model] of pairs) {
      if (!enabledProviders().has(provider)) throw new HttpError(422, `Provider '${provider}' is not enabled on this server`)
      try {
        await getPrice(provider, model)
      } catch (err) {
        if (err instanceof PriceMissing) throw new HttpError(422, `${err.message}. Add its price before selecting it.`)
        throw err
      }
    }
    const row = await db.transaction(async (tx) => {
      const updated = await one(
        tx
          .update(schema.aiSettings)
          .set({
            provider: body.provider,
            model: body.model,
            fallbackProvider: body.fallback_provider,
            fallbackModel: body.fallback_model,
            maxOutputTokens: body.max_output_tokens,
            reasoningEffort: body.reasoning_effort,
            requestTimeoutS: body.request_timeout_s,
            maxRetries: body.max_retries,
            contextMessages: body.context_messages,
            maxInputTokens: body.max_input_tokens,
          })
          .where(eq(schema.aiSettings.tenantId, tenantId))
          .returning(),
      )
      await audit(tx, 'ai_settings.updated', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: body })
      return updated
    })
    return c.json(aiOut(row))
  })

  .post('/ai-settings/test', anyAllowed('ai_budget', 'api_keys'), async (c) => {
    // Checks that the configured key can use the configured model, without generating text.
    const { tenantId } = c.get('access')
    const settings = await one(db.select().from(schema.aiSettings).where(eq(schema.aiSettings.tenantId, tenantId)))
    const { key, source } = await resolveApiKey(tenantId, settings.provider).catch((err: Error) => {
      throw new HttpError(400, err.message)
    })
    if (!key) throw new HttpError(400, `No API key is configured for ${settings.provider}`)
    try {
      await getProvider(settings.provider).checkCredentials(key, settings.model)
    } catch (err) {
      if (err instanceof ProviderError) throw new HttpError(400, err.message)
      throw err
    }
    return c.json({ status: 'ok', provider: settings.provider, model: settings.model, key_source: source })
  })

  .get('/budget', anyMember, async (c) => {
    const row = await one(db.select().from(schema.budgetSettings).where(eq(schema.budgetSettings.tenantId, c.get('access').tenantId)))
    return c.json(budgetOut(row))
  })

  .put('/budget', allowedTo('ai_budget'), async (c) => {
    const body = await parseBody(c, BudgetBody)
    const { tenantId } = c.get('access')
    const row = await db.transaction(async (tx) => {
      const before = await one(tx.select().from(schema.budgetSettings).where(eq(schema.budgetSettings.tenantId, tenantId)).for('update'))
      const [updated] = await tx
        .update(schema.budgetSettings)
        .set({
          monthlyCapUsd: body.monthly_cap_usd,
          dailyCapUsd: body.daily_cap_usd,
          hourlyRequestLimit: body.hourly_request_limit,
          nonessentialCutoffPct: body.nonessential_cutoff_pct,
        })
        .where(eq(schema.budgetSettings.tenantId, tenantId))
        .returning()
      await audit(tx, 'budget.updated', {
        actorUserId: c.get('auth').user.id,
        tenantId,
        ip: clientIp(c),
        details: { before: budgetOut(before), after: budgetOut(updated!) },
      })
      return updated!
    })
    return c.json(budgetOut(row))
  })

  .get('/credentials', anyAllowed('ai_budget', 'api_keys'), async (c) => {
    const { tenantId } = c.get('access')
    const stored = new Map(
      (await db.select().from(schema.providerCredentials).where(eq(schema.providerCredentials.tenantId, tenantId))).map((r) => [
        r.provider,
        r.keyHint,
      ]),
    )
    const out = []
    for (const provider of [...enabledProviders()].sort()) {
      if (stored.has(provider)) {
        out.push({ provider, source: 'tenant', key_hint: stored.get(provider)! })
      } else {
        const { key, source } = await resolveApiKey(tenantId, provider)
        out.push({ provider, source, key_hint: key ? key.slice(-4) : null })
      }
    }
    return c.json(out)
  })

  .put('/credentials/:provider', allowedTo('api_keys'), async (c) => {
    const provider = c.req.param('provider')
    if (!enabledProviders().has(provider)) throw new HttpError(404, 'Provider is not enabled')
    const body = await parseBody(c, CredentialBody)
    const { tenantId } = c.get('access')
    const key = body.api_key.trim()
    // Validate against the model this channel uses with that provider, when there is one.
    const [settings] = await db.select().from(schema.aiSettings).where(eq(schema.aiSettings.tenantId, tenantId))
    let model: string | null = null
    if (settings?.provider === provider) model = settings.model
    else if (settings?.fallbackProvider === provider) model = settings.fallbackModel
    if (!model) {
      const [price] = await db
        .select({ model: schema.modelPrices.model })
        .from(schema.modelPrices)
        .where(eq(schema.modelPrices.provider, provider))
        .limit(1)
      model = price?.model ?? null
    }
    if (!model) throw new HttpError(422, `Add a priced model for ${provider} before storing its key`)
    try {
      await getProvider(provider).checkCredentials(key, model)
    } catch (err) {
      if (err instanceof ProviderError) throw new HttpError(400, err.message)
      throw err
    }
    await db.transaction(async (tx) => {
      const where = and(eq(schema.providerCredentials.tenantId, tenantId), eq(schema.providerCredentials.provider, provider))
      await tx.delete(schema.providerCredentials).where(where)
      await tx.insert(schema.providerCredentials).values({ tenantId, provider, encryptedSecret: encryptSecret(key), keyHint: key.slice(-4) })
      await audit(tx, 'credential.stored', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { provider } })
    })
    return c.json({ provider, source: 'tenant', key_hint: key.slice(-4) })
  })

  .delete('/credentials/:provider', allowedTo('api_keys'), async (c) => {
    const provider = c.req.param('provider')
    const { tenantId } = c.get('access')
    await db.transaction(async (tx) => {
      await tx
        .delete(schema.providerCredentials)
        .where(and(eq(schema.providerCredentials.tenantId, tenantId), eq(schema.providerCredentials.provider, provider)))
      await audit(tx, 'credential.deleted', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { provider } })
    })
    return c.body(null, 204)
  })

  .get('/ai-status', anyMember, async (c) => {
    // Whether replies can run, without revealing anything about the key. Moderators see this.
    const { tenantId } = c.get('access')
    for (const provider of enabledProviders()) {
      if ((await resolveApiKey(tenantId, provider)).key) return c.json({ has_key: true })
    }
    return c.json({ has_key: false })
  })

  .get('/providers', anyMember, (c) => {
    const enabled = enabledProviders()
    return c.json([...PROVIDERS].map(([name, info]) => ({ name, label: info.label, enabled: enabled.has(name) })))
  })

  .get('/model-prices', anyMember, async (c) => {
    const p = schema.modelPrices
    const rows = await db.select().from(p).orderBy(asc(p.provider), asc(p.model))
    return c.json(
      rows.map((r) => ({
        provider: r.provider,
        model: r.model,
        input_per_mtok: r.inputPerMtok,
        cached_input_per_mtok: r.cachedInputPerMtok,
        cache_write_per_mtok: r.cacheWritePerMtok,
        cache_write_extended_per_mtok: r.cacheWriteExtendedPerMtok,
        output_per_mtok: r.outputPerMtok,
        source_url: r.sourceUrl,
      })),
    )
  })
