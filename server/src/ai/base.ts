// Provider-neutral types. The rest of the app talks to AI providers only through these.

export interface InputMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface GenerateRequest {
  model: string
  // Stable instructions placed first so providers can cache them across requests.
  developerPrompt: string
  messages: InputMessage[]
  maxOutputTokens: number
  timeoutS: number
  reasoningEffort?: string | null
  // Groups requests for prompt-cache accounting; the tenant ID, never viewer data.
  cacheKey?: string
}

export interface Usage {
  inputTokens: number // total, including cached and cache-written tokens
  cachedInputTokens: number
  // Cache writes at the provider's default lifetime (OpenAI 30m, Anthropic 5m)
  // and at its extended lifetime (OpenAI 12h, Anthropic 1h), which costs more.
  cacheWriteStandardTokens: number
  cacheWriteExtendedTokens: number
  outputTokens: number // total, including reasoning tokens
  reasoningTokens: number
}

export const emptyUsage = (): Usage => ({
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteStandardTokens: 0,
  cacheWriteExtendedTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
})

export const usage = (partial: Partial<Usage> = {}): Usage => ({ ...emptyUsage(), ...partial })

export interface GenerateResult {
  text: string
  usage: Usage
  model: string
  responseId?: string | null
  incompleteReason?: string | null
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    // Usage the provider still billed for a failed attempt, when it reported any.
    readonly usage: Usage = emptyUsage(),
  ) {
    super(message)
  }
}

export interface AIProvider {
  name: string
  generate(request: GenerateRequest, apiKey: string): Promise<GenerateResult>
  /** Throws ProviderError when the key cannot use `model`. */
  checkCredentials(apiKey: string, model: string): Promise<void>
}
