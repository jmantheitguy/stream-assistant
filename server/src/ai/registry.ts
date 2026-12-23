// Available providers, which of them are enabled, and where each tenant's key comes from.
//
// Every adapter is registered, but only providers listed in ENABLED_AI_PROVIDERS can be
// selected or called. Base URLs come from server configuration only, never from users,
// so a tenant cannot point the server at an arbitrary host.

import { and, eq } from 'drizzle-orm'
import { config } from '../config'
import { db, schema } from '../db'
import { decryptSecret } from '../security'
import { anthropicProvider } from './anthropic'
import type { AIProvider } from './base'
import { geminiProvider } from './gemini'
import { openaiProvider } from './openai'
import { openaiCompatible } from './openai-compatible'

export class ProviderUnavailable extends Error {}

export interface ProviderInfo {
  label: string
  adapter: AIProvider
  // Ollama ignores keys; it gets a placeholder when no key is configured.
  requiresKey: boolean
  platformKey?: string
}

/** Mutable so tests can install fake adapters. */
export const PROVIDERS = new Map<string, ProviderInfo>([
  ['openai', { label: 'OpenAI', adapter: openaiProvider, requiresKey: true, platformKey: config.OPENAI_API_KEY }],
  ['anthropic', { label: 'Anthropic', adapter: anthropicProvider, requiresKey: true, platformKey: config.ANTHROPIC_API_KEY }],
  ['gemini', { label: 'Google Gemini', adapter: geminiProvider, requiresKey: true, platformKey: config.GEMINI_API_KEY }],
  [
    'groq',
    { label: 'Groq', adapter: openaiCompatible('groq', 'Groq', 'https://api.groq.com/openai/v1'), requiresKey: true, platformKey: config.GROQ_API_KEY },
  ],
  [
    'xai',
    {
      label: 'xAI',
      adapter: openaiCompatible('xai', 'xAI', 'https://api.x.ai/v1', { reasoningOutsideCompletion: true }),
      requiresKey: true,
      platformKey: config.XAI_API_KEY,
    },
  ],
  [
    'openrouter',
    {
      label: 'OpenRouter',
      adapter: openaiCompatible('openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1'),
      requiresKey: true,
      platformKey: config.OPENROUTER_API_KEY,
    },
  ],
  [
    'ollama',
    { label: 'Ollama', adapter: openaiCompatible('ollama', 'Ollama', config.OLLAMA_BASE_URL), requiresKey: false, platformKey: config.OLLAMA_API_KEY },
  ],
])

if (config.OPENAI_COMPATIBLE_BASE_URL) {
  PROVIDERS.set('custom', {
    label: 'Custom (OpenAI-compatible)',
    adapter: openaiCompatible('custom', 'Custom endpoint', config.OPENAI_COMPATIBLE_BASE_URL),
    requiresKey: true,
    platformKey: config.OPENAI_COMPATIBLE_API_KEY,
  })
}

export function enabledProviders(): Set<string> {
  const listed = config.ENABLED_AI_PROVIDERS.split(',').map((p) => p.trim())
  return new Set(listed.filter((p) => PROVIDERS.has(p)))
}

export function getProvider(name: string): AIProvider {
  if (!enabledProviders().has(name)) throw new ProviderUnavailable(`AI provider '${name}' is not enabled on this server`)
  return PROVIDERS.get(name)!.adapter
}

export type KeySource = 'tenant' | 'platform' | 'none'

/**
 * The server's own keys pay for the operator's channels only: ones a platform admin owns.
 * Any account can create a channel, so other channels must bring their own key.
 */
export async function ownedByPlatformAdmin(tenantId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.user.id })
    .from(schema.memberships)
    .innerJoin(schema.user, eq(schema.user.id, schema.memberships.userId))
    .where(and(eq(schema.memberships.tenantId, tenantId), eq(schema.memberships.role, 'streamer'), eq(schema.user.isPlatformAdmin, true)))
    .limit(1)
  return !!row
}

/** The tenant's stored key first, then the platform key from the environment. */
export async function resolveApiKey(tenantId: string, provider: string): Promise<{ key: string | null; source: KeySource }> {
  getProvider(provider) // throws when the provider is disabled
  const [credential] = await db
    .select()
    .from(schema.providerCredentials)
    .where(and(eq(schema.providerCredentials.tenantId, tenantId), eq(schema.providerCredentials.provider, provider)))
  if (credential) return { key: decryptSecret(credential.encryptedSecret), source: 'tenant' }
  const info = PROVIDERS.get(provider)!
  if (info.platformKey && (await ownedByPlatformAdmin(tenantId))) return { key: info.platformKey, source: 'platform' }
  if (!info.requiresKey) return { key: 'unused', source: 'platform' }
  return { key: null, source: 'none' }
}
