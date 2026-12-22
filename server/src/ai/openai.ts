// OpenAI Responses API provider.

import OpenAI from 'openai'
import { type AIProvider, type GenerateRequest, type GenerateResult, ProviderError, type Usage, emptyUsage } from './base'

/** Exported for tests: maps the Responses API usage object to provider-neutral Usage. */
export function parseOpenAIUsage(raw: any): Usage {
  if (!raw) return emptyUsage()
  const inp = raw.input_tokens_details ?? {}
  const writes = inp.cache_write_tokens ?? 0
  const details = inp.cache_write_tokens_details
  return {
    inputTokens: raw.input_tokens ?? 0,
    cachedInputTokens: inp.cached_tokens ?? 0,
    cacheWriteStandardTokens: details ? (details.ttl_30m_tokens ?? 0) : writes,
    cacheWriteExtendedTokens: details ? (details.ttl_12h_tokens ?? 0) : 0,
    outputTokens: raw.output_tokens ?? 0,
    reasoningTokens: raw.output_tokens_details?.reasoning_tokens ?? 0,
  }
}

function message(err: InstanceType<typeof OpenAI.APIError>): string {
  const body = err.error && typeof err.error === 'object' ? (err.error as { message?: string }) : {}
  return String(body.message ?? err.message).slice(0, 300)
}

// Retries happen in the conversation service so every attempt is accounted for.
const client = (apiKey: string, timeoutS: number) => new OpenAI({ apiKey, timeout: timeoutS * 1000, maxRetries: 0 })

export const openaiProvider: AIProvider = {
  name: 'openai',

  async generate(request: GenerateRequest, apiKey: string): Promise<GenerateResult> {
    const params: OpenAI.Responses.ResponseCreateParamsNonStreaming = {
      model: request.model,
      input: [
        {
          role: 'developer',
          content: [
            {
              type: 'input_text',
              text: request.developerPrompt,
              // Cache only the stable prefix. Without this, implicit caching would
              // write the changing chat context at 1.25x input price every request.
              prompt_cache_breakpoint: { mode: 'explicit' },
            } as OpenAI.Responses.ResponseInputText,
          ],
        },
        ...request.messages.map((m) => ({ role: m.role, content: m.content })),
      ],
      max_output_tokens: request.maxOutputTokens,
      store: false,
      prompt_cache_options: { mode: 'explicit', ttl: '30m' } as OpenAI.Responses.ResponseCreateParams['prompt_cache_options'],
    }
    if (request.reasoningEffort) params.reasoning = { effort: request.reasoningEffort as OpenAI.ReasoningEffort }
    if (request.cacheKey) params.prompt_cache_key = request.cacheKey

    let response: OpenAI.Responses.Response
    try {
      response = await client(apiKey, request.timeoutS).responses.create(params)
    } catch (err) {
      if (err instanceof OpenAI.APIConnectionTimeoutError) throw new ProviderError('OpenAI request timed out', true)
      if (err instanceof OpenAI.APIConnectionError) throw new ProviderError('Could not reach OpenAI', true)
      if (err instanceof OpenAI.RateLimitError) throw new ProviderError(`OpenAI rate limit: ${message(err)}`, true)
      if (err instanceof OpenAI.InternalServerError) throw new ProviderError(`OpenAI server error: ${message(err)}`, true)
      if (err instanceof OpenAI.APIError) {
        throw new ProviderError(`OpenAI rejected the request (${err.status}): ${message(err)}`, false)
      }
      throw err
    }

    const usage = parseOpenAIUsage(response.usage)
    if (response.status === 'failed') {
      throw new ProviderError(`OpenAI response failed: ${response.error?.message ?? 'unknown error'}`, true, usage)
    }
    return {
      text: response.output_text.trim(),
      usage,
      model: response.model,
      responseId: response.id,
      incompleteReason: response.incomplete_details?.reason ?? null,
    }
  },

  async checkCredentials(apiKey: string, model: string): Promise<void> {
    try {
      await client(apiKey, 15).models.retrieve(model)
    } catch (err) {
      if (err instanceof OpenAI.AuthenticationError) throw new ProviderError('OpenAI rejected the API key', false)
      if (err instanceof OpenAI.NotFoundError) throw new ProviderError(`This API key cannot use the model '${model}'`, false)
      if (err instanceof OpenAI.APIError) throw new ProviderError(`OpenAI check failed: ${message(err)}`, true)
      throw err
    }
  },
}
