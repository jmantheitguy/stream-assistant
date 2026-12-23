# Stream Assistant

Stream Assistant is an AI assistant for Twitch streamers. It chats in your Twitch chat through its own bot account, follows a personality you configure, and keeps AI spending inside a budget you set. Later phases add a Windows companion for voice commands and OBS, Streamer.bot, and Mix It Up control.

Status, test results, and costs are in [docs/STATUS.md](docs/STATUS.md). Design decisions and contracts are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## What works today

- Secure dashboard sign-in, with a one-time setup for the first administrator.
- A personality editor, and a chat playground that gets real AI replies to simulated viewer messages.
- Token, latency, and cost tracking from provider-reported usage, plus enforced monthly, daily, and hourly limits.
- Twitch connections for your broadcaster account and a separate chatbot account.

## Run it locally

You need Docker, [Bun](https://bun.sh) 1.4 or newer, and Node.js 22 or newer.

```bash
docker run -d --name sa-pg -e POSTGRES_USER=stream -e POSTGRES_PASSWORD=stream \
  -e POSTGRES_DB=stream_assistant -p 5432:5432 postgres:17-alpine

cp .env.example server/.env         # then fill in ENCRYPTION_KEY, BETTER_AUTH_SECRET, SETUP_TOKEN
cd server
bun install
bun run migrate
bun run dev                         # http://localhost:8000

# in another terminal
cd frontend
npm install
npm run dev                         # http://localhost:5173, proxies /api to :8000
```

Open the dashboard and create the administrator account with your `SETUP_TOKEN`. Add an OpenAI key under **AI & budget**, or set `OPENAI_API_KEY` in `server/.env`.

## Tests and checks

```bash
docker exec sa-pg psql -U stream -d postgres -c "create database stream_assistant_test"
cd server && bun test && bun run typecheck && bun run lint
cd frontend && npx oxlint src && npm run build
```

## Deploy to Railway

1. Create a project with a PostgreSQL service and an app service connected to this repository. Railway builds the `Dockerfile` and runs migrations on every deploy.
2. Set the app's variables: `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `ENCRYPTION_KEY`, `BETTER_AUTH_SECRET`, `SETUP_TOKEN`, `ENVIRONMENT=production`, and `PUBLIC_BASE_URL` (the app's public URL).
3. Generate a public domain, open it, and complete setup. Then remove `SETUP_TOKEN`.
4. For Twitch, create an application at <https://dev.twitch.tv/console/apps> with redirect URL `{PUBLIC_BASE_URL}/api/twitch/callback`, then set `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`.

Back up `ENCRYPTION_KEY` somewhere outside Railway. Without it, stored API keys and Twitch tokens cannot be decrypted. For database backups, enable Railway's Postgres backups, or run `pg_dump "$DATABASE_URL" > backup.sql` and restore with `psql "$DATABASE_URL" < backup.sql`.

## Enabling other AI providers

Adapters exist for Anthropic, Google Gemini, Groq, xAI, OpenRouter, Ollama, and any OpenAI-compatible endpoint. To turn one on:

1. Add it to `ENABLED_AI_PROVIDERS`, for example `openai,anthropic`.
2. Add a `model_prices` row for each model through a migration (`bun run db:generate --custom` in `server/`).
3. Store its key in the dashboard or the environment.

Only OpenAI has been tested against its live API.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Deploy fails its health check | Look at the deploy logs. A migration error or a missing `ENCRYPTION_KEY` or `BETTER_AUTH_SECRET` stops startup. |
| "No API key is configured" | Save a key under **AI & budget**, or set `OPENAI_API_KEY`. |
| Twitch says the redirect URI is invalid | The app's redirect URL must match `{PUBLIC_BASE_URL}/api/twitch/callback` exactly. |
| "Reconnect needed" on a Twitch account | Twitch revoked the token or a new permission is needed; click **Reconnect**. |
| Replies stop near month end | The budget's chat cutoff was reached; streamer commands still run until the hard cap. |
