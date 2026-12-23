// Settings read from environment variables (see ../.env.example). Validated once at startup.

import { z } from 'zod'

const optional = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined))
const bool = z
  .string()
  .optional()
  .transform((v) => v === undefined || !['false', '0', 'no'].includes(v.toLowerCase()))

const schema = z.object({
  ENVIRONMENT: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().default('postgresql://stream:stream@localhost:5432/stream_assistant'),
  PORT: z.coerce.number().int().default(8000),

  // 32 random bytes, base64. Encrypts stored provider keys and Twitch tokens (AES-256-GCM).
  ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'ENCRYPTION_KEY must be 32 bytes, base64-encoded'),
  // Signs Better Auth session cookies and derives CSRF tokens. At least 32 characters.
  BETTER_AUTH_SECRET: z.string().min(32, 'BETTER_AUTH_SECRET must be at least 32 characters'),
  // One-time token that authorizes creating the first platform administrator.
  SETUP_TOKEN: optional,

  // Comma-separated providers that may be selected and called. Adapters exist for
  // openai, anthropic, gemini, groq, xai, openrouter, ollama, and custom.
  ENABLED_AI_PROVIDERS: z.string().default('openai'),
  OPENAI_API_KEY: optional,
  ANTHROPIC_API_KEY: optional,
  GEMINI_API_KEY: optional,
  GROQ_API_KEY: optional,
  XAI_API_KEY: optional,
  OPENROUTER_API_KEY: optional,
  OLLAMA_API_KEY: optional,
  OLLAMA_BASE_URL: z.string().default('http://localhost:11434/v1'),
  // Any other OpenAI-compatible Chat Completions endpoint, registered as "custom".
  OPENAI_COMPATIBLE_BASE_URL: optional,
  OPENAI_COMPATIBLE_API_KEY: optional,

  // Twitch application (https://dev.twitch.tv/console/apps). Redirect URLs:
  // {PUBLIC_BASE_URL}/api/twitch/callback and {PUBLIC_BASE_URL}/api/auth/callback/twitch
  TWITCH_CLIENT_ID: optional,
  TWITCH_CLIENT_SECRET: optional,
  PUBLIC_BASE_URL: z.string().default('http://localhost:8000'),

  // Discord application (https://discord.com/developers/applications) whose bot posts new
  // clips to a channel in the streamer's own server. Redirect URL:
  // {PUBLIC_BASE_URL}/api/discord/callback. Turn on "Requires OAuth2 Code Grant" on the Bot page.
  DISCORD_CLIENT_ID: optional,
  DISCORD_CLIENT_SECRET: optional,
  DISCORD_BOT_TOKEN: optional,

  // ElevenLabs (https://elevenlabs.io): hears the streamer and reads answers aloud in the voice
  // app. Used for channels a platform admin owns; other channels save their own key.
  ELEVENLABS_API_KEY: optional,

  // Email through Resend (https://resend.com): password reset links, access notices, and
  // password-change alerts. Without a key, email is off and invite links are copied by hand.
  RESEND_API_KEY: optional,
  // A sender on a domain verified in Resend, such as "Stream Assistant <bot@example.com>".
  EMAIL_FROM: optional,

  SESSION_TTL_HOURS: z.coerce.number().int().min(1).default(24 * 7),
  // Cookies are Secure everywhere except local development over plain HTTP.
  COOKIE_SECURE: bool,
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
})

export type Config = z.infer<typeof schema>

function load(): Config {
  const parsed = schema.safeParse(process.env)
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n  ')
    console.error(`Invalid configuration:\n  ${problems}`)
    process.exit(1)
  }
  if (parsed.data.RESEND_API_KEY && !parsed.data.EMAIL_FROM) {
    console.error('Invalid configuration:\n  EMAIL_FROM: required when RESEND_API_KEY is set')
    process.exit(1)
  }
  return parsed.data
}

export const config = load()
