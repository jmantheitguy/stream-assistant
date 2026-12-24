# Architecture

Stream Assistant is one Bun + Hono service that also serves the compiled React dashboard, backed by one PostgreSQL database, deployed on Railway. A small Windows companion app connects outbound to it over WSS for voice. This document records the plan, the decisions behind it, and the contracts other components build on.

## System overview

```
 Browser (dashboard) ──HTTPS──┐
                              │
 Windows companion ──WSS──────┤   Bun app (Railway)      ──private network──  PostgreSQL
 (voice, outbound only)       │     ├─ REST API + static dashboard
                              │     ├─ AI core (providers, budget, prompts)
 Twitch EventSub ──WSS────────┘     └─ Twitch OAuth, EventSub chat bot
 AI providers  ◄──HTTPS── outbound calls only
```

The Twitch chatbot runs entirely in the cloud service, so it keeps working when the companion is offline. The companion handles only what must be local: the microphone, cutting it into stretches of speech, and playing answers. Speech recognition and the voice are ElevenLabs, called by the server so the key stays there. OBS, Streamer.bot, and Mix It Up would join it later.

## Decisions

| Decision | Choice | Why |
| --- | --- | --- |
| Services | One app service plus Postgres | Meets the MVP's load with the lowest cost and fewest moving parts. Redis or workers only when measurements justify them. |
| Server stack | Bun, Hono, Drizzle ORM, postgres.js, TypeScript | One language with the dashboard; Bun starts fast and idles at about 50 MB, which keeps a small Railway container cheap. Drizzle generates plain SQL migrations. |
| Authentication | [Better Auth](https://www.better-auth.com) with email and password; public sign-up disabled | Maintained library for users, password hashing, and sessions, including Sign in with Twitch. Custom `/api/auth/setup`, `/login`, and `/logout` wrap it to add the setup token, rate limits, audit entries, and the dashboard's response shape; Better Auth's own sign-in, sign-up, and sign-out endpoints are disabled. |
| Delegate access | Like StreamElements managers: every account is its own and may own one channel; owners grant others access by email with a set of permissions (Manager and Moderator are starting points) or a custom role. | One login can run several channels from a switcher. Keys, Twitch connections, and access stay with the owner. The server's own AI keys only pay for channels a platform admin owns, so new channels bring their own. |
| Sessions | Better Auth sessions in Postgres, signed HttpOnly SameSite=Lax cookie plus CSRF header | Revocable on logout, nothing secret reachable from JavaScript. The CSRF token is an HMAC of the session token, so nothing extra is stored. |
| Passwords | scrypt (Better Auth default) | Memory-hard and OWASP-listed. |
| Secret storage | AES-256-GCM with `ENCRYPTION_KEY` | Provider keys and Twitch tokens are encrypted at rest; the key lives only in Railway variables. |
| AI providers | Small `AIProvider` protocol; OpenAI via its SDK, others via fetch | Adding a provider touches only `server/src/ai/`. Only `ENABLED_AI_PROVIDERS` can be called, and base URLs come from server config only. |
| Model prices | `model_prices` table with `effective_from`, seeded by migration | No price or model ID is hardcoded in application logic; a price change is a new row. Money is computed as integer micro-dollars, so sums are exact. |
| Budget | Reserve worst case before a call, settle to actual after, under a row lock | Concurrent requests, including on several instances, cannot overspend. |
| Prompt layout | Stable developer prompt first, chat as JSON in a user message | Lets providers cache the prefix, and keeps viewer text out of the instruction channel. |
| Desktop app | .NET 10 WinForms tray app, published as one self-contained `StreamAssistant.exe` | Nothing to install or download: .NET and the tray UI are inside the file. WinForms gives a tray icon, a settings window, and a global hotkey with little code. Answers play from ElevenLabs audio sent with them, with a Windows voice as the fallback. |
| Speech recognition and voice | ElevenLabs Scribe v3 and Flash v2.5, called by the server with the channel's key | Local Whisper misheard too much and the local voices sounded poor. The server holds the key and passes audio through without storing it, so model or voice changes need no new app release. About $0.20 per hour of speech heard and $0.04 per 1,000 characters spoken. |
| Twitch chat transport | EventSub over WebSocket from the app, one connection per channel with replies on, using the bot's token | No public webhook endpoint or secret rotation needed for one instance; conduits later for scale. Replies go out through Helix as the bot, threaded under the message they answer. |
| Stream context | Title, category, and uptime from Helix, cached for a minute, sent as JSON in the user message | The developer prompt stays identical between requests for caching, and the streamer-set title stays data. |
| Stream changes from chat | `@bot title …`, `@bot category …`, `@bot clip`, and `@bot shoutout @name` (off by default; raids can trigger it too through EventSub `channel.raid`), parsed without the AI, allowed per command by a rule (see Permissions) | Predictable commands run deterministically and cost nothing; a reply reports success only after Twitch's API confirms; for a clip, after `GET /clips` finds it, since Twitch makes clips in the background. Natural-language actions wait for tool calling in Phase 6. |
| Chat engagement | Always answer mentions and replies to the bot; join in on a set share (default 5%) of other messages; channel and per-viewer cooldowns; at most 3 replies waiting; skip ignored users, `!commands`, Shared Chat partners unless the streamer opts in (they never run commands), and messages over 30 s old | Keeps the bot useful without flooding chat, including after a reconnect. Chat stays JSON data in the prompt, so viewers cannot rewrite instructions. |

## Repository layout

```
server/             Bun + Hono app, Better Auth, Drizzle schema, tests
  src/ai/           provider protocol, adapters, pricing, budget, prompts, conversation
  src/routes/       HTTP routes: auth, settings, playground, usage, twitch
  src/twitch/       Twitch OAuth and token lifecycle
  drizzle/          SQL migrations (run automatically on deploy)
frontend/           React + TypeScript + Vite + Tailwind dashboard, builds into server/static
companion/          Windows voice app (.NET 10): Core library (wake word, speech detection, connection), tray app, tests
docs/               architecture, status, operations
Dockerfile          single image: dashboard build + server
railway.toml        build, health check, restart policy
```

## Data model

Every streamer-owned table has `tenant_id`, and every query filters on it. Access checks resolve the tenant from the URL and the caller's membership before any handler runs.

| Table | Purpose |
| --- | --- |
| `tenants` | A streamer's channel workspace. |
| `user`, `account`, `session`, `verification` | Better Auth's tables: dashboard accounts (`is_platform_admin` and `disabled_at` added), password hashes, and login sessions. |
| `memberships` | Each user's access per tenant: `streamer` (owner) or a delegate with its own permission list or a custom role (`team_role_id`, which then sets the permissions). `role` is `manager` when a delegate can change anything, else `moderator`. An account owns at most one tenant and can be a delegate in any number. |
| `team_roles` | Custom roles per tenant: a name, dashboard permissions, and Twitch usernames used by chat command rules. |
| `invites` | Access granted to an email with no account yet: permissions or a custom role (both empty, with no channel, for an admin's account-only invite), a hash of the sign-up link's token, 14-day expiry. Claimed when that email signs up or signs in. |
| `personalities` | Name, persona, lore, style, humor, length, language, phrases, boundaries, knowledge, pronunciations. |
| `ai_settings` | Provider, model, fallback, max output and input tokens, reasoning effort, timeout, retries, context size. |
| `budget_settings` | Monthly and daily caps, hourly request limit, chat cutoff percentage. |
| `provider_credentials` | Encrypted per-tenant API keys with a four-character hint. |
| `model_prices` | Per-million-token prices with an effective date and source URL. |
| `ai_requests` | One row per AI interaction: reservation, provider-reported tokens, cost, latency, attempts, errors. |
| `budget_alerts` | Records each 50/75/90/100% threshold once per month. |
| `chat_messages` | Playground and live Twitch chat, flagged `is_simulated`. Live rows carry Twitch's message ID (unique per channel, so redeliveries and the bot's own echoed replies are handled once) and, for a reply Twitch refused, why. |
| `discord_connections` | Per tenant, the Discord server the bot was added to (from Discord's token exchange), the chosen clips channel, when the last clip was posted, and why the last post failed. |
| `chat_settings` | Live chat on/off, pause, answering mentions, chance of unprompted replies, channel and per-viewer cooldowns, ignored users, and `access`: who may use each chat command (see Permissions). |
| `twitch_connections` | Broadcaster and bot accounts, encrypted tokens, scopes, validity. |
| `oauth_states` | Pending Twitch authorizations: single use, ten-minute expiry, bound to the login session. |
| `voice_settings` | Per tenant: wake word, whether answers are read aloud, whether they also go to chat. |
| `companion_devices` | Paired PCs: name, a hash of the device secret, last seen. Removing one closes its connection at once. |
| `companion_pairing_codes` | One pending code per tenant, stored hashed, five-minute expiry, single use. |
| `audit_logs` | Configuration and security events with actor and IP. |

Planned for later phases: `actions` and `action_executions` (idempotency keys, expiry, acknowledgments), `memories` and `summaries`, `eventsub_events` (deduplication by message ID).

## API contracts

All routes are under `/api`. Mutating requests need the session cookie and the `X-CSRF-Token` header. Tenant routes return 404 for tenants the caller cannot access.

| Method and path | Role | Purpose |
| --- | --- | --- |
| `GET /health/live`, `GET /health/ready` | public | Liveness, and readiness including the database. |
| `GET /auth/setup-status`, `POST /auth/setup` | public, setup token | Create the first admin and channel, once. |
| `POST /auth/login`, `POST /auth/logout`, `GET /auth/me` | public / signed in | Sessions; login takes `login` (an email, or a channel name that exactly one channel has) and refuses disabled accounts; `me` returns the CSRF token and memberships. Other `/auth/*` paths are Better Auth's, such as `get-session`. |
| `POST /auth/password` | signed in | Change password; needs the current one, signs out other devices, and emails a notice. |
| `POST /auth/twitch/sign-in`, `POST /auth/twitch/link`, `DELETE /auth/twitch` | public / signed in | Sign in with Twitch. Works only for an account that linked Twitch from its Account page: it never creates accounts or links by matching email. Twitch tokens are not stored. Better Auth finishes the flow at `/auth/callback/twitch`. |
| `POST /auth/forgot-password`, `POST /auth/reset-password` | public | Email a one-hour, single-use reset link (same answer for unknown emails; 5 per address per hour), then set the new password and sign out every device. Tokens are stored hashed. Off without `RESEND_API_KEY`; `bun src/reset-link.ts <email>` prints a link instead. |
| `GET /tenants/{id}/members`, `POST .../delegates`, `DELETE .../delegates/pending/{id}`, `PATCH|DELETE .../members/{user}` | owner | Who has access; grant by email (immediate for existing accounts, else a sign-up link, which is emailed when email is on); change permissions or role; remove. |
| `GET|POST /tenants/{id}/roles`, `PUT|DELETE .../roles/{role}` | owner | Custom roles. Edits apply to holders on their next request; deleting one leaves its holders view-only and removes it from chat rules. |
| `POST /tenants/{id}/transfer` | owner | Hand the channel, with its keys and Twitch connections, to a delegate who owns no channel; needs the owner's password. The old owner becomes a manager. |
| `POST /tenants/{id}/leave` | delegate | Give up your own access. |
| `POST /channels` | signed in | Create the channel you own (one per account). |
| `GET /invites/{token}`, `POST .../accept`, `POST .../accept-new` | public / signed in | Sign-up link: create the account for the invited email, or join with it. |
| `GET /admin/users`, `POST /admin/invites`, `DELETE /admin/invites/{id}` | platform admin (others get 404) | All accounts with last sign-in and channels, and pending account invites; invite an email to create an account. |
| `PATCH /admin/users/{id}`, `POST .../reset-link`, `DELETE /admin/users/{id}` | platform admin | Disable or enable (disabling ends sessions), grant or remove admin, copy a reset link, delete an account that owns no channel. Not allowed on yourself. Audited as `admin.*`. |
| `GET /tenants/{id}/ai-status` | member | Whether replies can run, without key details. |
| `GET|PUT /tenants/{id}/personality` | member reads, `personality` writes | Personality. |
| `GET|PUT /tenants/{id}/ai-settings`, `POST .../ai-settings/test` | `ai_budget` or `api_keys` reads and tests, `ai_budget` writes | Model settings; test checks key and model access. |
| `GET|PUT /tenants/{id}/budget` | member reads, `ai_budget` writes | Spending limits; changes are audited with before and after values. |
| `GET /tenants/{id}/providers`, `GET .../model-prices` | member | Registered providers with enabled flag; stored prices. |
| `GET /tenants/{id}/credentials`, `PUT|DELETE .../credentials/{provider}` | `ai_budget` or `api_keys` reads, `api_keys` writes | Key status and hint; store (verified first) or remove. |
| `POST|GET|DELETE /tenants/{id}/playground/messages` | `playground` | Simulated chat with real AI replies and per-request usage. |
| `GET /tenants/{id}/usage/summary`, `GET .../usage/requests` | member | Totals, 30-day series, projections, request log. |
| `GET /tenants/{id}/audit-logs` | `activity` | Activity log. |
| `GET /tenants/{id}/twitch` | member | Both Twitch connections' status. |
| `POST /tenants/{id}/twitch/{broadcaster|bot}/connect` | `twitch` | Returns the Twitch authorize URL. |
| `GET /twitch/callback` | signed in, same session | OAuth redirect target. |
| `GET /tenants/{id}/chat`, `GET .../chat/recent` | member | Live chat state (from missing accounts through connected), settings with command rules, custom role names, and the latest messages. |
| `PUT /tenants/{id}/chat`, `POST .../chat/pause`, `POST .../chat/resume` | `live_chat` | Turn replies on or off, change engagement settings and command rules, pause for some minutes. |
| `POST .../twitch/{kind}/check`, `DELETE .../twitch/{kind}` | `twitch` | Validate now; disconnect and revoke. |
| `GET /tenants/{id}/discord` | member | Whether Discord is set up on the server, the bot's server and clips channel, and the last post's result. |
| `POST /tenants/{id}/discord/connect` | `discord` | Returns Discord's add-to-server URL (`bot` scope, View Channel, Send Messages, Embed Links, Change Nickname, code grant). |
| `GET /discord/callback` | signed in, same session | Exchanges the code; the response names the server, and the user token is revoked at once. |
| `GET .../discord/channels`, `PUT .../discord/channel`, `PUT .../discord/bot-name`, `POST .../discord/test`, `DELETE .../discord` | `discord` | List the server's text channels, choose one, set the bot's nickname in that server (empty resets it), send a test message, remove the bot. |

## Permissions

Defined in `server/src/permissions.ts`. Owners can do everything; platform admins can too, on every channel, including ones they were never added to. Among delegates, managing the team, custom roles, and transfer stays with the owner, so nobody can give themselves more access.

| Permission | Lets a delegate change |
| --- | --- |
| `personality` | The personality. |
| `ai_budget` | Model settings and spending limits. |
| `playground` | The chat playground. |
| `live_chat` | Replies on or off, pausing, reply settings, and chat command rules. |
| `activity` | Reading the activity log. |
| `api_keys` | Provider API keys. |
| `twitch` | Twitch connections. |
| `discord` | The Discord server and clips channel. |

Chat commands (`replies`, `title`, `category`, `clip`) each have a rule: a Twitch audience (`broadcaster`, `moderator`, `vip`, `subscriber`, `everyone`, each including the narrower ones, judged by the message's badges) plus custom roles. A command can follow a group's rule instead of its own; the default `stream` group (moderators) holds title, category, and clip, and replies are open to everyone. A custom role in a rule covers its Twitch usernames and the linked Twitch accounts of members who hold it. The broadcaster can always use every command.

## Voice companion protocol

Pairing: the channel owner clicks "Pair a PC" on the Voice page and gets an eight-character code (shown as `XXXX-XXXX`) valid for five minutes, one at a time. The app posts it with the PC's name to `POST /api/companion/pair` (rate limited per IP) and receives a device ID, a random device secret, and the channel name. The server stores only the secret's hash; the app stores the secret encrypted with Windows DPAPI in `%APPDATA%\StreamAssistant\settings.json`. Owners remove PCs from the Voice page.

Connection: the app opens `wss://<app>/api/companion/ws` and must send `hello {device_id, secret, version}` within five seconds. Messages are JSON `{ "type": "...", "payload": { } }`.

| Direction | Type | Meaning |
| --- | --- | --- |
| app → server | `hello` | First message. A wrong or removed device is closed with code 4401, and the app stops and asks to pair again. |
| server → app | `welcome` | `{channel, settings}` after a good hello. A second connection for the same device replaces the first (close 4000). |
| server → app | `settings` | `{wake_word, speak_replies, post_to_chat, share_log}`, pushed whenever the Voice page saves. |
| app → server | `transcript` | `{request_id, text, via}` where `via` is `wake_word` or `push_to_talk`. Text only; audio never leaves the PC. |
| server → app | `reply` | `{request_id, text, kind, speak}`. `kind` is `answer`, `command`, or `error`; `speak` says whether to read it aloud. |
| app → server | `log` | `{line}`: one line of the app's log, sent only while the owner's `share_log` setting is on; the server writes it to its log and drops lines when sharing is off or past 120 a minute. |
| both | `ping` / `pong` | The app pings every 20 s. |

Handling: the server takes one transcript at a time per device and at most 30 per ten minutes. "Clip that", "change the title to …", "set the category to …", and "what's the title/category" run the same stream commands as `@bot` in chat, as the broadcaster, with no AI call. Anything else goes to the AI as a high-priority question from the streamer, using the channel's personality and budget, and is posted to chat too when that setting is on. Reconnects back off from 1 s to 60 s.

In the app: speech detection on 16 kHz audio splits utterances; each one goes to the server as 16-bit PCM in an `audio` message (0.1 to 20 seconds, at most 300 per 10 minutes per PC), and the server answers `heard` with ElevenLabs' words or an error; the wake word must open a sentence of the utterance, so a lead-in such as "Okay, let's see." is fine (fuzzy only for words of six letters or more; short ones accept one voiced or unvoiced twin sound, such as "Prodo"), and a follow-up within twelve seconds needs no wake word. A global hotkey (Ctrl+F9 by default) starts and ends a push-to-talk question while a game has focus. The mic is ignored while an answer is being read aloud. Replies that are read aloud carry `audio` (base64 16-bit mono PCM) and `sample_rate`. `StreamAssistant.exe --selftest report.txt` speaks a test question with a Windows voice and runs it through speech detection and the wake word step; CI runs it on Windows for every push, and tagging `companion-vX.Y.Z` publishes the exe as a GitHub release that the Voice page links to.

## Security boundaries

| Actor | Can do | Cannot do |
| --- | --- | --- |
| Platform administrator | Everything, across tenants; audited. | Read stored secrets in plaintext through the API. |
| Streamer | Configure their tenant, connect accounts, approve sensitive actions. | Touch another tenant. |
| Moderator | Read configuration and usage; later, approved moderation actions. | Change AI, budget, keys, or connections. |
| Viewer | Send chat that the assistant may answer. | Instruct the model, change memory or settings, or trigger privileged actions. |
| Windows companion | Send the streamer's transcribed questions for its own channel and receive answers; run VTube Studio hotkeys on the allowed list it was sent. | Call the dashboard API, reach other tenants, or pair itself (pairing needs a code from the channel owner). |
| Internal service | Run scheduled jobs such as Twitch token validation. | Accept external input. |

Untrusted inputs are chat, transcriptions, external API responses, and AI-generated tool arguments. The model never decides authorization: every privileged tool call goes through code that checks the actor's role, the action's allowlist entry, and its argument schema, and sensitive actions (ending a stream, bans, deleting data, security settings, disabling integrations) also need explicit confirmation. Voice is not treated as identity: a paired PC is trusted as the streamer because only the owner can pair it, and today it can only clip and change the title and category, the same commands moderators have in chat.

## Risks

| Risk | Mitigation |
| --- | --- |
| Personality prompt shorter than the 1,024-token minimum for OpenAI caching | Measure cache hits in the usage log; padding with useful stable context is an option if it pays off. |
| Twitch EventSub WebSocket allows only a few connections per client and drops after keepalive misses | One connection per tenant, reconnect with the `session_reconnect` URL, move to conduits when tenants grow. |
| Single-instance assumptions (chat cooldowns and EventSub sockets live in memory) | Rate limits are in Postgres. Two instances would each open sockets, but the unique message ID means only one replies; move to conduits and shared pacing before scaling out. |
| `ENCRYPTION_KEY` loss | Back it up outside Railway; rotation needs a re-encryption migration. |
| Untested provider adapters | Anthropic, Gemini, Groq, xAI, OpenRouter, and Ollama follow their docs but have not run against live APIs; they stay disabled until tested. |
| ElevenLabs cost from nonstop talking | Speech to text is billed for every stretch the app hears, about $0.20 an hour. Rate limited per PC; a Starter plan covers roughly 20 hours of talking plus answers a month. |

## Implementation checklist

- [x] Phase 1: repository, backend and frontend scaffolding, Docker, Postgres, migrations, authentication, Railway config
- [x] Phase 2: OpenAI provider, provider abstraction, personality, conversation, token and cost tracking, budget enforcement, AI test page
- [x] Twitch account connections (broadcaster and bot), pulled forward from Phase 3
- [x] Backend rewritten in Bun + Hono with Better Auth, keeping the same API
- [x] Deploy to Railway
- [x] Phase 3: EventSub chat, chat replies, cooldowns and engagement policy, stream context, title and category changes and clips from chat
- [x] Password reset and access emails (Resend), ownership transfer, Sign in with Twitch, Postgres rate limits, daily cleanup
- [x] Phase 4 and 5: Windows companion (one exe), pairing, WSS protocol, tray, Whisper, wake word, push-to-talk, voice commands, ElevenLabs speech recognition and voice. 0.2.0 not yet tried on a real streaming PC.
- [ ] Phase 6: tool calling, Twitch actions, OBS, Streamer.bot, Mix It Up, authorization and confirmation
- [ ] Phase 7: summaries, memory, analytics, security testing, installation docs
- [ ] Phase 8: multi-streamer onboarding, tenant isolation review, commercialization
