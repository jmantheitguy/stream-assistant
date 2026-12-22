// Cost math. Expected values are computed by hand from each provider's documented rules.

import { expect, test } from 'bun:test'
import { parseAnthropicUsage } from '../src/ai/anthropic'
import { parseGeminiUsage } from '../src/ai/gemini'
import { parseOpenAIUsage } from '../src/ai/openai'
import { parseCompatibleUsage } from '../src/ai/openai-compatible'
import { fromMicros, usageCost, worstCaseCost } from '../src/ai/pricing'

// $1 input, $0.10 cached, $1.25 standard write, $2.50 extended write, $10 output, per 1M.
const PRICE = {
  inputPerMtok: '1',
  cachedInputPerMtok: '0.1',
  cacheWritePerMtok: '1.25',
  cacheWriteExtendedPerMtok: '2.5',
  outputPerMtok: '10',
}

test('OpenAI usage matches the documented caching example', () => {
  // 12,000 input = 1,000 ordinary + 4,000 cached + 3,000 written for 30m + 4,000 for 12h,
  // costing $0.01515 of input, plus 100 output tokens at $10/M = $0.001.
  const usage = parseOpenAIUsage({
    input_tokens: 12000,
    input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000, cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 } },
    output_tokens: 100,
    output_tokens_details: { reasoning_tokens: 40 },
  })
  expect(fromMicros(usageCost(usage, PRICE))).toBe('0.016150')
  expect(usage.reasoningTokens).toBe(40)
})

test("Anthropic's input_tokens exclude the cache, so the total is summed", () => {
  const usage = parseAnthropicUsage({
    input_tokens: 50,
    cache_read_input_tokens: 1000,
    cache_creation_input_tokens: 300,
    cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 },
    output_tokens: 20,
  })
  expect(usage.inputTokens).toBe(1350)
  // 50*1 + 1000*0.1 + 200*1.25 + 100*2.5 + 20*10 = 850 per 1M.
  expect(fromMicros(usageCost(usage, PRICE))).toBe('0.000850')
})

test('Gemini thinking tokens are billed as output', () => {
  const usage = parseGeminiUsage({ promptTokenCount: 1000, cachedContentTokenCount: 600, candidatesTokenCount: 30, thoughtsTokenCount: 70 })
  expect(usage.outputTokens).toBe(100)
  // 400*1 + 600*0.1 + 100*10 = 1460 per 1M.
  expect(fromMicros(usageCost(usage, PRICE))).toBe('0.001460')
})

test('xAI adds reasoning tokens outside completion_tokens; Groq does not', () => {
  const raw = { prompt_tokens: 100, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 94 } }
  expect(parseCompatibleUsage(raw, { reasoningOutsideCompletion: true }).outputTokens).toBe(103)
  expect(parseCompatibleUsage(raw).outputTokens).toBe(9)
})

test('sub-micro-dollar costs round half to even', () => {
  const p = { ...PRICE, inputPerMtok: '0.5' }
  const u = { inputTokens: 1, cachedInputTokens: 0, cacheWriteStandardTokens: 0, cacheWriteExtendedTokens: 0, outputTokens: 0, reasoningTokens: 0 }
  expect(usageCost(u, p)).toBe(0n) // 0.5 micro-dollars rounds down to even
  expect(usageCost({ ...u, inputTokens: 3 }, p)).toBe(2n) // 1.5 rounds up to even
})

test('the worst case prices all input at the highest input rate', () => {
  // 1000 input at $2.50 + 100 output at $10 = 2500 + 1000 = 3500 micro-dollars.
  expect(worstCaseCost(1000, 100, PRICE)).toBe(3500n)
})
