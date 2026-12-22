# Changelog

## Unreleased

### Changed
- Rewrote the backend in Bun + Hono + Drizzle with Better Auth, keeping the same API. Secrets now use AES-256-GCM and need a fresh `ENCRYPTION_KEY`; `BETTER_AUTH_SECRET` is now required.

### Added
- Password change on a new Account page.
- Delegate access: accounts own one channel and switch between channels they help run. Owners grant Manager or Moderator access by email.
- Backend foundation: database migrations, structured logging with secret redaction, and health checks.
- Authentication with a one-time setup token, hashed passwords, server-side sessions, CSRF protection, rate limiting, and per-tenant roles.
- AI core: provider abstraction, an OpenAI Responses adapter, and disabled adapters for Anthropic, Gemini, Groq, xAI, OpenRouter, Ollama, and custom OpenAI-compatible endpoints.
- Personality configuration and prompt construction that keeps chat text out of the instruction channel.
- Usage and cost tracking from provider-reported tokens, a model price table, budget caps with concurrency-safe reservations, and threshold alerts.
- Twitch OAuth connections for the broadcaster and chatbot accounts.
- Dashboard pages: overview, personality, chat playground, usage and costs, AI and budget, Twitch, and activity log.
- Docker image, Railway configuration, CI, and Dependabot.
