// Runs before any test file imports app code, so config reads these values.
// Tests use a real Postgres database (TEST_DATABASE_URL), migrated from ./drizzle.

process.env.ENVIRONMENT = 'test'
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://stream:stream@localhost:5432/stream_assistant_test'
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
process.env.BETTER_AUTH_SECRET = 'test-secret-'.repeat(4)
process.env.SETUP_TOKEN = 'test-setup-token'
process.env.OPENAI_API_KEY = 'sk-test-platform-key-0000'
process.env.TWITCH_CLIENT_ID = 'test-client'
process.env.TWITCH_CLIENT_SECRET = 'test-secret'
process.env.DISCORD_CLIENT_ID = 'discord-client'
process.env.DISCORD_CLIENT_SECRET = 'discord-secret'
process.env.DISCORD_BOT_TOKEN = 'discord-bot-token'
process.env.RESEND_API_KEY = 're_test_key'
// A real key in the shell must never reach tests; the ElevenLabs tests expect none.
delete process.env.ELEVENLABS_API_KEY
process.env.EMAIL_FROM = 'Stream Assistant <bot@example.com>'
process.env.COOKIE_SECURE = 'false'
process.env.LOG_LEVEL = 'error'

const { migrate } = await import('drizzle-orm/postgres-js/migrator')
const { db, sql } = await import('../src/db')
await sql`drop schema if exists public cascade`
await sql`drop schema if exists drizzle cascade`
await sql`create schema public`
await migrate(db, { migrationsFolder: new URL('../drizzle', import.meta.url).pathname })

// Every test starts from empty tables and fresh rate limits.
const { afterEach } = await import('bun:test')
const { sql: dsql } = await import('drizzle-orm')
const { outbox } = await import('./helpers')
afterEach(async () => {
  outbox.length = 0
  await db.execute(dsql`truncate audit_logs, chat_messages, ai_requests, budget_alerts, provider_credentials,
    oauth_states, invites, twitch_connections, discord_connections, memberships, personalities, ai_settings, budget_settings,
    session, account, verification, rate_limits, "user", tenants cascade`)
})
