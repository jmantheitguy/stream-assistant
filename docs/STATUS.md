# Project status

**The first milestone works locally but is not deployed.** You can sign in, edit the personality, chat in the playground, and see real tokens, latency, and cost. Two things remain: deploying to Railway, which needs approval for the recurring cost, and an OpenAI API key for real replies.

Last updated: 2026-12-22.

## Completed

- Server: Bun + Hono in TypeScript, Drizzle ORM with SQL migrations (run on deploy), JSON logs with secret redaction, health checks, and security headers. It replaced the earlier Python backend with the same API, so the dashboard did not change.
- Authentication: Better Auth with email and password and public sign-up closed, a one-time setup token for the first admin, scrypt passwords, server-side revocable sessions, CSRF tokens, login and invite rate limits stored in Postgres (shared across instances), and tenant-scoped roles.
- User management: platform admins get a Users page that lists every account (last sign-in, owned channel, channels they help with, linked Twitch) and can invite someone by email to create an account, copy a password reset link, make or remove admins, disable or re-enable an account (signs it out everywhere and blocks both password and Twitch sign-in), and delete an account that owns no channel. Admins cannot change or delete themselves. Every action is in the audit log. Other accounts get a 404 for these routes.
- Sign-in accepts an email or a channel name. A channel name signs in that channel's owner, matching case-insensitively, and only when exactly one channel has that name. The error does not say which part was wrong.
- Sign in with Twitch: link a Twitch account from the Account page, then sign in with it. It never creates accounts or links by matching email, and Twitch tokens from sign-in are not stored. It uses the same Twitch application as the channel connections, with a second redirect URL.
- Email through Resend (off until `RESEND_API_KEY` and `EMAIL_FROM` are set): only sign-up links (account invites and channel invites to an email with no account), password reset links (one hour, single use, stored hashed, every device signed out after), and a security notice after any password change or reset. Nothing else sends email, to stay inside Resend's free quota: granting access to an existing account and ownership transfers are shown in the dashboard and activity log instead. `EMAIL_FROM` is `Stream Assistant <streambot@vtuberoffices.com>`, on the vtuberoffices.com domain already verified in Resend. Without email, invite links are copied from the Team page and `bun src/reset-link.ts <email>` prints a reset link.
- Maintenance: a daily cleanup job removes expired sessions, verification tokens, Twitch OAuth states, old invites, and stale rate-limit rows.
- Account and delegate access: password change from the Account page (signs out other devices). Any account can own one channel and help run others, switching from a channel menu. Owners grant access by email with permissions per area (personality, AI and budget, playground, live chat, activity log, API keys, Twitch, Discord), starting from Manager or Moderator (view only), or with a custom role that sets them for everyone holding it; an email without an account gets a sign-up link only it can use. The dashboard shows each person only the pages and buttons their permissions allow. Delegates can leave; owners can change access, remove access, or transfer the channel to a delegate (password required; the old owner becomes a manager). Unique indexes guarantee one owner per channel and one owned channel per account, even under concurrent requests.
- The server's own `OPENAI_API_KEY` only pays for channels a platform admin owns. Other channels must save their own key.
- AI core:
  - Provider abstraction with adapters for OpenAI (enabled), Anthropic, Gemini, Groq, xAI, OpenRouter, Ollama, and any OpenAI-compatible endpoint (all disabled).
  - Personality-driven prompts with prompt-injection separation and a prohibited-phrase filter.
  - Retries with backoff and a fallback provider.
- Usage and budget:
  - Provider-reported token accounting, covering cached, cache-write, and reasoning tokens.
  - Costs computed from the `model_prices` table.
  - Monthly and daily caps, an hourly request limit, and a chat cutoff that keeps streamer commands running.
  - Concurrency-safe reservations and 50/75/90/100% alerts.
- Twitch: OAuth connection for the broadcaster account (`channel:bot`) and the chatbot account (`user:read:chat`, `user:write:chat`, `user:bot`), with encrypted tokens, refresh, hourly validation, revocation, and a warning when both use the same account.
- Live Twitch chat: an EventSub WebSocket per channel reads chat as the bot account; replies go out through Twitch's API as the bot, threaded under the message they answer. It always answers mentions and replies to the bot, joins in on about 5% of other messages (adjustable), and respects a channel cooldown, a per-viewer cooldown, and a 3-reply queue. It skips ignored users (common bots by default), `!commands`, Shared Chat partner channels, and messages over 30 seconds old, so a reconnect cannot flood chat. Redelivered events and the bot's own echoed replies are handled once. A reply Twitch refuses is shown as not posted. Every reply knows the stream's title, category, live time, and viewer count, read from Twitch at most once a minute and placed in the chat message as data, so the instructions stay cacheable and a title cannot act as an instruction. People allowed by each command's rule (moderators by default; set per command or per group of commands, by Twitch audience from streamer only to everyone, plus custom roles listing Twitch usernames) can change the title or category by writing `@bot title …` or `@bot category …`, and make a clip with `@bot clip` (no AI call, so no cost). The bot confirms only after Twitch accepts the change, and links a clip only after Twitch has finished making it (one clip per 30 seconds). Each change and clip is in the activity log. The overview has an on/off switch, a 10-minute pause, live status, the stream info, and recent messages; the Twitch page has the reply settings.
- Discord clips: the streamer adds the Stream Assistant bot to their own Discord server from the Twitch page, picks a text channel, and every clip made from chat is posted there with Discord's preview. Discord's token exchange says which server the bot joined, so the browser can't claim another server, and only that server's text channels can be chosen. Posts never ping anyone. A failed post shows on the dashboard until the next one works, and a test message checks the channel. Removing the bot takes it out of the server unless another channel still posts there. It uses REST calls only, with no always-on Discord connection. Hidden until the three `DISCORD_*` settings are set.
- Dashboard: overview, personality editor, chat playground, usage and costs, AI and budget settings with encrypted key storage, Twitch connections, and an activity log. Simulated data is labeled.
- Delivery: one Docker image, `railway.toml`, CI (lint, types, tests, build, dependency audit), and Dependabot.

## In progress / next

1. Create a Resend account, verify a sending domain, and set `RESEND_API_KEY` and `EMAIL_FROM`. Then send a real reset email to confirm delivery.
2. Set `OPENAI_API_KEY` (or save a key in the dashboard) and run a live reply to confirm caching parameters and usage parsing against the real API.
3. Register a Twitch application with both redirect URLs (`/api/twitch/callback` and `/api/auth/callback/twitch`), set `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`, connect both accounts, turn on live chat, and try Sign in with Twitch. Live chat has only run against a local stand-in for Twitch's EventSub server, plus a real Twitch handshake with placeholder tokens.
4. Channel accounts connected before this change must be reconnected once to grant `channel:manage:broadcast` and `clips:edit`, which title and category changes and clips need. Chat replies keep working without it.
5. Create a Discord application with a bot, add the redirect URL `/api/discord/callback`, turn on "Requires OAuth2 Code Grant" on its Bot page, and set `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, and `DISCORD_BOT_TOKEN`. Then add the bot to a test server and make a clip. The Discord flow has only run against a stand-in for Discord's API.

## Known issues

- OpenAI prompt caching needs a stable prefix of at least 1,024 tokens. A typical personality prompt is shorter, so cached tokens will probably read 0 until the personality grows. The explicit breakpoint request has not run against the live API yet.
- Only the OpenAI adapter has been checked against a real SDK. The other adapters follow their official docs but have not run against live APIs.
- Live chat pacing (cooldowns and the reply queue) and the EventSub connections live in one server's memory. Run one instance; a second would open its own connections, and the unique message ID keeps it from double-replying, but pacing would not be shared.
- The hourly Twitch token validator runs in every server instance. That is harmless but duplicates work if more than one instance runs.
- Live chat notices a disconnected or changed Twitch account within 30 seconds, not instantly.
- Moving from the Python backend means a fresh database. Nothing was deployed, so no data needs migrating.
- Twitch callbacks require being signed in in the same browser session that started the connection.

## Test results

- Server: 89 tests pass with `bun test` against Postgres 17. They cover cost math for each provider's usage format, concurrent budget reservations (verified to fail without the row lock), the chat cutoff, alert thresholds, retries and billing of failed attempts, prompt-injection separation, prohibited phrases, tenant isolation, roles, CSRF, session revocation, the Twitch OAuth state, scope, and encryption rules, login rate limiting, the closed Better Auth sign-up endpoint, password changes, delegate grants by email, each dashboard permission, custom roles (edits apply at once, deleting leaves view-only, other channels' roles refused), the Discord bot (server taken from the token exchange, states not shared with Twitch, channel choice limited to that server, posts without pings, failure display, leaving shared servers, the permission, and posting after a finished chat clip), leaving and removal, channel creation, the platform-key limit, the cleanup job, and password reset and sign-up emails (only sign-up, reset, and password-changed emails are sent; single use, hashed tokens, no account probing, escaped names, rate limits, and the copy-link fallback), and ownership transfer, including concurrent channel creation, and Sign in with Twitch (explicit linking only, no sign-up, no stored tokens, one dashboard account per Twitch account), and live chat (reply rules, cooldowns, queue limit, echo and duplicate handling, refused messages, and the EventSub handshake, reconnect handoff, keepalive timeout, and error display against a local fake Twitch server), and stream context, title and category commands, and clips (clip confirmation, cooldown, offline and refused clips, who may use them, chat rules by badge level, group, custom role username, and linked Twitch account, category lookup, Twitch refusals, late commands, and the prompt placement of the title), and user management (admin-only routes, account invites, disabling blocks sign-in and ends sessions, no self-changes, channel owners not deletable, and sign-in by channel name).
- Lint and types: `tsc` and oxlint are clean.
- Dependencies: no known vulnerabilities found by bun audit or npm audit.
- Container: builds, migrates a fresh database on boot, and serves the dashboard and API.

## Deployment status

Deployed on Railway in the project `stream-assistant` (production environment) at https://streambot.vtuberoffices.com. It has two services: `app`, built from this repository's `main` branch with the Dockerfile and redeployed on each push, and `Postgres`, the official Railway database. Migrations run on each boot, and `railway.toml` sets the `/api/health/ready` health check and restart-on-failure policy.

The app service's variables:
- Set: `ENVIRONMENT=production`, `PORT=8000`, `DATABASE_URL` (a reference to Postgres), `PUBLIC_BASE_URL=https://streambot.vtuberoffices.com` (DNS in Cloudflare: a DNS-only CNAME to Railway plus its verification TXT record), `ENABLED_AI_PROVIDERS=openai`, and `LOG_LEVEL=info`.
- Generated once by Railway and never shown: `ENCRYPTION_KEY`, `BETTER_AUTH_SECRET`, and `SETUP_TOKEN`. Keep `ENCRYPTION_KEY`; changing it makes saved API keys and Twitch tokens unreadable.
- Empty until the accounts exist: `OPENAI_API_KEY`, `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_BOT_TOKEN`, `RESEND_API_KEY`, and `EMAIL_FROM`. Each feature stays off while its values are empty.

## Estimated operating costs

| Item | Estimate per month | Basis |
| --- | --- | --- |
| AI (GPT-6 Luna) | about $2.00 | 15M input × $0.10/M + 1M output × $0.50/M, before any caching discount |
| Railway app service | about $2–5 | One small always-on container, about 0.1 vCPU and 75 MB at idle |
| Railway Postgres | about $1–3 | Small database and volume |
| Railway plan | $5 | Hobby plan, which includes $5 of usage |

These are planning numbers. The dashboard reports measured AI costs, and Railway's usage page reports measured infrastructure costs.
