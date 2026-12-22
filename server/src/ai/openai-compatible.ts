// Chat Completions providers: Groq, xAI, OpenRouter, Ollama, and custom compatible endpoints.
// Implemented against each service's docs. Not yet exercised against the live APIs.

import { type AIProvider, ProviderError, type Usage } from './base'
import { checkModel, sendJson } from './http'

export interface CompatibleOptions {
  // xAI's docs suggest reasoning tokens are not part of completion_tokens. Counting
  // them on top can only overstate cost, which is the safe side for a budget.
  reasoningOutsideCompletion?: boolean
  sendReasoningEffort?: boolean
}

export function parseCompatibleUsage(raw: Record<string, any>, opts: CompatibleOptions = {}): Usage {
  const promptDetails = raw.prompt_tokens_details ?? {}
  const reasoning = raw.completion_tokens_details?.reasoning_tokens ?? 0
  let output = raw.completion_tokens ?? 0
  if (opts.reasoningOutsideCompletion) output += reasoning
  return {
    inputTokens: raw.prompt_tokens ?? 0, // includes cached tokens
    cachedInputTokens: promptDetails.cached_tokens ?? 0,
    cacheWriteStandardTokens: promptDetails.cache_write_tokens ?? 0,
    cacheWriteExtendedTokens: 0,
    outputTokens: output,
    reasoningTokens: reasoning,
  }
}

export function openaiCompatible(name: string, label: string, baseUrl: string, opts: CompatibleOptions = {}): AIProvider {
  const base = baseUrl.replace(/\/+$/, '')
  const sendEffort = opts.sendReasoningEffort ?? true
  const auth = (apiKey: string) => ({ Authorization: `Bearer ${apiKey}` })
  return {
    name,

    async generate(request, apiKey) {
      const body: Record<string, unknown> = {
        model: request.model,
        messages: [
          { role: 'system', content: request.developerPrompt },
          ...request.messages.map((m) => ({ role: m.role, content: m.content })),
        ],
        max_completion_tokens: request.maxOutputTokens,
      }
      if (request.reasoningEffort && sendEffort) body.reasoning_effort = request.reasoningEffort
      const data = await sendJson('POST', `${base}/chat/completions`, auth(apiKey), request.timeoutS, label, body)
      const usage = parseCompatibleUsage(data.usage ?? {}, opts)
      const choice = (data.choices ?? [])[0]
      if (!choice) throw new ProviderError(`${label} returned no choices`, true, usage)
      const finish = choice.finish_reason
      return {
        text: String(choice.message?.content ?? '').trim(),
        usage,
        model: data.model ?? request.model,
        responseId: data.id,
        incompleteReason: finish && finish !== 'stop' ? finish : null,
      }
    },

    checkCredentials: (apiKey, model) =>
      checkModel(() => sendJson('GET', `${base}/models/${encodeURIComponent(model)}`, auth(apiKey), 15, label), model),
  }
}
