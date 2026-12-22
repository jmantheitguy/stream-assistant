// Google Gemini generateContent provider (https://ai.google.dev/api/generate-content).
// Implemented against the docs. Not yet exercised against the live API.

import type { AIProvider, Usage } from './base'
import { checkModel, sendJson } from './http'

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'

export function parseGeminiUsage(raw: Record<string, any>): Usage {
  // promptTokenCount already includes cached tokens. Thinking tokens are billed as output
  // but reported outside candidatesTokenCount, so they are added here.
  const thoughts = raw.thoughtsTokenCount ?? 0
  return {
    inputTokens: (raw.promptTokenCount ?? 0) + (raw.toolUsePromptTokenCount ?? 0),
    cachedInputTokens: raw.cachedContentTokenCount ?? 0,
    cacheWriteStandardTokens: 0,
    cacheWriteExtendedTokens: 0,
    outputTokens: (raw.candidatesTokenCount ?? 0) + thoughts,
    reasoningTokens: thoughts,
  }
}

export const geminiProvider: AIProvider = {
  name: 'gemini',

  async generate(request, apiKey) {
    const generationConfig: Record<string, unknown> = { maxOutputTokens: request.maxOutputTokens }
    // Gemini has no "none" level; leaving thinkingConfig out uses the model's default.
    if (request.reasoningEffort && request.reasoningEffort !== 'none') {
      generationConfig.thinkingConfig = { thinkingLevel: request.reasoningEffort }
    }
    const body = {
      systemInstruction: { parts: [{ text: request.developerPrompt }] },
      contents: request.messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      generationConfig,
    }
    const url = `${BASE_URL}/models/${encodeURIComponent(request.model)}:generateContent`
    const data = await sendJson('POST', url, { 'x-goog-api-key': apiKey }, request.timeoutS, 'Gemini', body)
    const usage = parseGeminiUsage(data.usageMetadata ?? {})
    const first = (data.candidates ?? [])[0]
    if (!first) {
      const reason = data.promptFeedback?.blockReason ?? 'no candidates'
      return { text: '', usage, model: request.model, incompleteReason: `blocked: ${reason}` }
    }
    const text = (first.content?.parts ?? [])
      .filter((p: { thought?: boolean }) => !p.thought)
      .map((p: { text?: string }) => p.text ?? '')
      .join('')
    const finish = first.finishReason
    return {
      text: text.trim(),
      usage,
      model: data.modelVersion ?? request.model,
      responseId: data.responseId,
      incompleteReason: finish && finish !== 'STOP' ? finish : null,
    }
  },

  checkCredentials: (apiKey, model) =>
    checkModel(
      () => sendJson('GET', `${BASE_URL}/models/${encodeURIComponent(model)}`, { 'x-goog-api-key': apiKey }, 15, 'Gemini'),
      model,
    ),
}
