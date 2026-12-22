// Anthropic Messages API provider (https://platform.claude.com/docs/en/api/http/messages/create).
// Implemented against the docs, version 2026-10-21. Not yet exercised against the live API.

import type { AIProvider, Usage } from './base'
import { checkModel, sendJson } from './http'

const BASE_URL = 'https://api.anthropic.com/v1'
const API_VERSION = '2026-10-21'

const headers = (apiKey: string) => ({ Authorization: `Bearer ${apiKey}`, 'anthropic-version': API_VERSION })

export function parseAnthropicUsage(raw: Record<string, any>): Usage {
  // Anthropic's input_tokens excludes cache reads and writes; Usage.inputTokens is the total.
  const creation = raw.cache_creation ?? {}
  const writes = raw.cache_creation_input_tokens ?? 0
  const reads = raw.cache_read_input_tokens ?? 0
  return {
    inputTokens: (raw.input_tokens ?? 0) + reads + writes,
    cachedInputTokens: reads,
    cacheWriteStandardTokens: creation.ephemeral_5m_input_tokens ?? writes,
    cacheWriteExtendedTokens: creation.ephemeral_1h_input_tokens ?? 0,
    outputTokens: raw.output_tokens ?? 0, // includes thinking tokens
    reasoningTokens: raw.output_tokens_details?.thinking_tokens ?? 0,
  }
}

export const anthropicProvider: AIProvider = {
  name: 'anthropic',

  async generate(request, apiKey) {
    const body: Record<string, unknown> = {
      model: request.model,
      max_tokens: request.maxOutputTokens,
      // Cache the stable personality prefix; chat context after it is not cached.
      system: [{ type: 'text', text: request.developerPrompt, cache_control: { type: 'ephemeral' } }],
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
    }
    if (request.reasoningEffort === 'none') body.thinking = { type: 'disabled' }
    else if (request.reasoningEffort) body.output_config = { effort: request.reasoningEffort }
    const data = await sendJson('POST', `${BASE_URL}/messages`, headers(apiKey), request.timeoutS, 'Anthropic', body)
    const text = (data.content ?? [])
      .filter((b: { type?: string }) => b.type === 'text')
      .map((b: { text?: string }) => b.text ?? '')
      .join('')
    const stop = data.stop_reason
    return {
      text: text.trim(),
      usage: parseAnthropicUsage(data.usage ?? {}),
      model: data.model ?? request.model,
      responseId: data.id,
      incompleteReason: stop === 'max_tokens' || stop === 'refusal' ? stop : null,
    }
  },

  checkCredentials: (apiKey, model) =>
    checkModel(() => sendJson('GET', `${BASE_URL}/models/${encodeURIComponent(model)}`, headers(apiKey), 15, 'Anthropic'), model),
}
