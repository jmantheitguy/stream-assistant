# Changelog

## Unreleased

### Added
- Backend foundation: FastAPI, async SQLAlchemy, Alembic migrations, structured logging with secret redaction, and health checks.
- Authentication with a one-time setup token, Argon2id passwords, server-side sessions, CSRF protection, rate limiting, and per-tenant roles.
- AI core: provider abstraction, an OpenAI Responses adapter, and disabled adapters for Anthropic, Gemini, Groq, xAI, OpenRouter, Ollama, and custom OpenAI-compatible endpoints.
- Personality configuration and prompt construction that keeps chat text out of the instruction channel.
- Usage and cost tracking from provider-reported tokens, a model price table, budget caps with concurrency-safe reservations, and threshold alerts.
- Twitch OAuth connections for the broadcaster and chatbot accounts.
- Dashboard pages: overview, personality, chat playground, usage and costs, AI and budget, Twitch, and activity log.
- Docker image, Railway configuration, CI, and Dependabot.
