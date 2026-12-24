// Database schema. Every streamer-owned row carries tenantId; queries must filter on it.
// The first four tables belong to Better Auth (https://www.better-auth.com/docs/concepts/database).

import { sql } from 'drizzle-orm'
import { type ChatAccess, DEFAULT_CHAT_ACCESS, type Permission } from '../permissions'
import {
  bigserial,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' })
const ts = (name: string) => timestamp(name, { withTimezone: true })
const created = () => ts('created_at').notNull().defaultNow()
const usd = (name: string) => numeric(name, { precision: 12, scale: 6 })

// ---- Better Auth core tables ----

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  isPlatformAdmin: boolean('is_platform_admin').notNull().default(false),
  // Set by a platform admin. A disabled account has no sessions and cannot sign in.
  disabledAt: ts('disabled_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
})

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    token: text('token').notNull().unique(),
    expiresAt: ts('expires_at').notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('session_user_id_idx').on(t.userId)],
)

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    accessTokenExpiresAt: ts('access_token_expires_at'),
    refreshTokenExpiresAt: ts('refresh_token_expires_at'),
    scope: text('scope'),
    idToken: text('id_token'),
    password: text('password'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('account_user_id_idx').on(t.userId)],
)

export const verification = pgTable('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: ts('expires_at').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
})

// ---- Application tables ----

// streamer is the channel owner. Managers edit settings; moderators only read.
export const roleEnum = pgEnum('role', ['streamer', 'manager', 'moderator'])
export const responseLengthEnum = pgEnum('response_length', ['short', 'medium', 'long'])
export const messageSourceEnum = pgEnum('message_source', ['simulated_chat', 'twitch_chat', 'voice', 'assistant'])
export const requestStatusEnum = pgEnum('request_status', ['reserved', 'succeeded', 'failed'])
export const twitchKindEnum = pgEnum('twitch_account_kind', ['broadcaster', 'bot'])

export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 100 }).notNull(),
  createdAt: created(),
})

const tenantFk = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' })

/**
 * A channel's own role: dashboard permissions for the members who hold it, and Twitch
 * usernames who may use the chat commands the role is allowed.
 */
export const teamRoles = pgTable(
  'team_roles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: tenantFk(),
    name: varchar('name', { length: 40 }).notNull(),
    permissions: jsonb('permissions').$type<Permission[]>().notNull().default([]),
    twitchLogins: jsonb('twitch_logins').$type<string[]>().notNull().default([]),
    createdAt: created(),
  },
  (t) => [unique().on(t.tenantId, t.name)],
)

export const memberships = pgTable(
  'memberships',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    tenantId: tenantFk(),
    role: roleEnum('role').notNull(),
    // What a delegate may change (see permissions.ts), unless a custom role sets it. Owners can do everything.
    permissions: jsonb('permissions').$type<Permission[]>().notNull().default([]),
    teamRoleId: uuid('team_role_id').references(() => teamRoles.id, { onDelete: 'set null' }),
    createdAt: created(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.tenantId] }),
    // Each channel has exactly one owner, and each account owns at most one channel.
    uniqueIndex('memberships_one_owner_per_tenant').on(t.tenantId).where(sql`${t.role} = 'streamer'`),
    uniqueIndex('memberships_one_owned_channel_per_user').on(t.userId).where(sql`${t.role} = 'streamer'`),
  ],
)

export const personalities = pgTable('personalities', {
  tenantId: tenantFk().primaryKey(),
  assistantName: varchar('assistant_name', { length: 50 }).notNull().default('Assistant'),
  persona: text('persona').notNull().default(''),
  lore: text('lore').notNull().default(''),
  communicationStyle: text('communication_style').notNull().default(''),
  humorLevel: integer('humor_level').notNull().default(5),
  responseLength: responseLengthEnum('response_length').notNull().default('short'),
  language: varchar('language', { length: 50 }).notNull().default('English'),
  preferredPhrases: jsonb('preferred_phrases').$type<string[]>().notNull().default([]),
  prohibitedPhrases: jsonb('prohibited_phrases').$type<string[]>().notNull().default([]),
  boundaries: text('boundaries').notNull().default(''),
  streamKnowledge: text('stream_knowledge').notNull().default(''),
  pronunciations: jsonb('pronunciations').$type<Record<string, string>>().notNull().default({}),
  customInstructions: text('custom_instructions').notNull().default(''),
  updatedAt: ts('updated_at').notNull().defaultNow(),
})

export const aiSettings = pgTable('ai_settings', {
  tenantId: tenantFk().primaryKey(),
  provider: varchar('provider', { length: 40 }).notNull().default('openai'),
  model: varchar('model', { length: 100 }).notNull().default('gpt-6-luna'),
  fallbackProvider: varchar('fallback_provider', { length: 40 }),
  fallbackModel: varchar('fallback_model', { length: 100 }),
  maxOutputTokens: integer('max_output_tokens').notNull().default(300),
  reasoningEffort: varchar('reasoning_effort', { length: 20 }).default('none'),
  requestTimeoutS: integer('request_timeout_s').notNull().default(20),
  maxRetries: integer('max_retries').notNull().default(1),
  contextMessages: integer('context_messages').notNull().default(12),
  maxInputTokens: integer('max_input_tokens').notNull().default(8000),
})

export const budgetSettings = pgTable('budget_settings', {
  tenantId: tenantFk().primaryKey(),
  monthlyCapUsd: usd('monthly_cap_usd').notNull().default('10'),
  dailyCapUsd: usd('daily_cap_usd').default('1'),
  hourlyRequestLimit: integer('hourly_request_limit').default(150),
  // Above this share of the monthly cap, only high-priority requests (streamer commands) run.
  nonessentialCutoffPct: integer('nonessential_cutoff_pct').notNull().default(90),
})

/** How the bot takes part in live Twitch chat. Off until the streamer turns it on. */
export const chatSettings = pgTable('chat_settings', {
  tenantId: tenantFk().primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
  // Replies to messages that @mention the bot or reply to it.
  replyToMentions: boolean('reply_to_mentions').notNull().default(true),
  // In a Twitch Shared Chat (collab), also answer viewers chatting from partner channels.
  // They never get stream commands: their badges belong to another channel.
  replyToSharedChat: boolean('reply_to_shared_chat').notNull().default(false),
  // "@bot shoutout @name" sends Twitch's shoutout and a chat message. Off until the streamer turns it on.
  shoutoutsEnabled: boolean('shoutouts_enabled').notNull().default(false),
  // Shout out each raider automatically. Needs shoutouts on too.
  autoShoutoutRaids: boolean('auto_shoutout_raids').notNull().default(false),
  // Chance, in percent, of joining in on any other message.
  randomReplyPct: integer('random_reply_pct').notNull().default(5),
  // Minimum gap between unprompted replies, and between replies to the same chatter.
  cooldownSeconds: integer('cooldown_seconds').notNull().default(60),
  userCooldownSeconds: integer('user_cooldown_seconds').notNull().default(20),
  // Twitch logins, lowercase. Other bots are ignored by default.
  ignoredUsers: jsonb('ignored_users')
    .$type<string[]>()
    .notNull()
    .default(['nightbot', 'streamelements', 'streamlabs', 'moobot', 'fossabot', 'wizebot', 'soundalerts', 'sery_bot']),
  pausedUntil: ts('paused_until'),
  // Who in chat the bot answers, and who may use each command (see permissions.ts).
  access: jsonb('access').$type<ChatAccess>().notNull().default(DEFAULT_CHAT_ACCESS),
  updatedAt: ts('updated_at').notNull().defaultNow(),
})

/** An API key encrypted with ENCRYPTION_KEY. The plaintext never leaves the server. */
export const providerCredentials = pgTable(
  'provider_credentials',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: tenantFk(),
    provider: varchar('provider', { length: 40 }).notNull(),
    encryptedSecret: bytea('encrypted_secret').notNull(),
    keyHint: varchar('key_hint', { length: 12 }).notNull(),
    createdAt: created(),
  },
  (t) => [unique().on(t.tenantId, t.provider)],
)

/**
 * USD per million tokens. The newest row with effectiveFrom <= now applies.
 * Cache writes have a standard-lifetime rate and an extended-lifetime rate.
 */
export const modelPrices = pgTable(
  'model_prices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: varchar('provider', { length: 40 }).notNull(),
    model: varchar('model', { length: 100 }).notNull(),
    inputPerMtok: usd('input_per_mtok').notNull(),
    cachedInputPerMtok: usd('cached_input_per_mtok').notNull(),
    cacheWritePerMtok: usd('cache_write_per_mtok').notNull(),
    cacheWriteExtendedPerMtok: usd('cache_write_extended_per_mtok').notNull(),
    outputPerMtok: usd('output_per_mtok').notNull(),
    effectiveFrom: ts('effective_from').notNull(),
    sourceUrl: varchar('source_url', { length: 300 }).notNull(),
  },
  (t) => [unique().on(t.provider, t.model, t.effectiveFrom)],
)

/** One logical AI interaction, including its retries. Costs come from provider-reported usage. */
export const aiRequests = pgTable(
  'ai_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: tenantFk(),
    interactionType: varchar('interaction_type', { length: 40 }).notNull(),
    priority: varchar('priority', { length: 10 }).notNull(),
    isSimulated: boolean('is_simulated').notNull().default(false),
    status: requestStatusEnum('status').notNull(),
    provider: varchar('provider', { length: 40 }).notNull(),
    model: varchar('model', { length: 100 }).notNull(),
    reservedUsd: usd('reserved_usd').notNull(),
    costUsd: usd('cost_usd'),
    inputTokens: integer('input_tokens').notNull().default(0),
    cachedInputTokens: integer('cached_input_tokens').notNull().default(0),
    cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    reasoningTokens: integer('reasoning_tokens').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    latencyMs: integer('latency_ms'),
    error: text('error'),
    providerResponseId: varchar('provider_response_id', { length: 100 }),
    createdAt: ts('created_at').notNull().default(sql`clock_timestamp()`),
    completedAt: ts('completed_at'),
  },
  (t) => [index('ai_requests_tenant_created_idx').on(t.tenantId, t.createdAt)],
)

export const chatMessages = pgTable(
  'chat_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: tenantFk(),
    source: messageSourceEnum('source').notNull(),
    authorName: varchar('author_name', { length: 100 }).notNull(),
    content: text('content').notNull(),
    isSimulated: boolean('is_simulated').notNull().default(false),
    aiRequestId: uuid('ai_request_id').references(() => aiRequests.id),
    // Twitch's message ID, for chat read from or sent to Twitch. Unique per channel, so a
    // redelivered event, or the bot's own reply echoing back, is stored and handled once.
    externalId: varchar('external_id', { length: 64 }),
    // For an assistant reply that Twitch did not post: why.
    deliveryError: varchar('delivery_error', { length: 200 }),
    // clock_timestamp, not now(): messages written in one transaction must still order.
    createdAt: ts('created_at').notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    index('chat_messages_tenant_created_idx').on(t.tenantId, t.createdAt),
    uniqueIndex('chat_messages_tenant_external_idx').on(t.tenantId, t.externalId),
  ],
)

/** Records that a spending threshold was crossed, so each alert fires once per month. */
export const budgetAlerts = pgTable(
  'budget_alerts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: tenantFk(),
    period: varchar('period', { length: 7 }).notNull(),
    thresholdPct: integer('threshold_pct').notNull(),
    createdAt: created(),
  },
  (t) => [unique().on(t.tenantId, t.period, t.thresholdPct)],
)

/** An authorized Twitch account used by the bot. Tokens are encrypted with ENCRYPTION_KEY. */
export const twitchConnections = pgTable(
  'twitch_connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: tenantFk(),
    kind: twitchKindEnum('kind').notNull(),
    twitchUserId: varchar('twitch_user_id', { length: 32 }).notNull(),
    login: varchar('login', { length: 64 }).notNull(),
    scopes: jsonb('scopes').$type<string[]>().notNull().default([]),
    encryptedAccessToken: bytea('encrypted_access_token').notNull(),
    encryptedRefreshToken: bytea('encrypted_refresh_token').notNull(),
    accessExpiresAt: ts('access_expires_at').notNull(),
    lastValidatedAt: ts('last_validated_at').notNull(),
    // Set when Twitch rejects the refresh token; the streamer must reconnect.
    invalidReason: varchar('invalid_reason', { length: 200 }),
    connectedBy: text('connected_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: created(),
  },
  (t) => [unique().on(t.tenantId, t.kind)],
)

/** A pending Twitch authorization. Single use, short-lived, bound to the starting session. */
export const oauthStates = pgTable('oauth_states', {
  stateHash: bytea('state_hash').primaryKey(),
  tenantId: tenantFk(),
  sessionId: text('session_id')
    .notNull()
    .references(() => session.id, { onDelete: 'cascade' }),
  // Which connection the sign-in is for: a Twitch account kind, or the Discord bot.
  kind: varchar('kind', { length: 16 }).$type<'broadcaster' | 'bot' | 'discord'>().notNull(),
  expiresAt: ts('expires_at').notNull(),
})

/**
 * The Discord server a channel added the bot to, and the text channel it posts clips in.
 * The server comes from Discord's token exchange, never from the browser.
 */
export const discordConnections = pgTable('discord_connections', {
  tenantId: uuid('tenant_id')
    .primaryKey()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  guildId: varchar('guild_id', { length: 32 }).notNull(),
  guildName: varchar('guild_name', { length: 100 }).notNull(),
  channelId: varchar('channel_id', { length: 32 }),
  channelName: varchar('channel_name', { length: 100 }),
  // The bot's nickname in this server, set from the dashboard. Null keeps its account name.
  botName: varchar('bot_name', { length: 32 }),
  connectedBy: text('connected_by').references(() => user.id, { onDelete: 'set null' }),
  lastPostedAt: ts('last_posted_at'),
  // Why the last post failed, such as the bot losing access to the channel. Cleared on success.
  lastError: varchar('last_error', { length: 300 }),
  createdAt: created(),
})

/**
 * Access granted by email to someone without an account yet. Claimed when an account with
 * that email is created or signs in. The sign-up link carries a token; only its hash is stored.
 */
export const invites = pgTable(
  'invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Null for an account invite from a platform admin: it creates the account and nothing else.
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    tokenHash: bytea('token_hash').notNull().unique(),
    role: roleEnum('role'),
    permissions: jsonb('permissions').$type<Permission[]>().notNull().default([]),
    teamRoleId: uuid('team_role_id').references(() => teamRoles.id, { onDelete: 'set null' }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    expiresAt: ts('expires_at').notNull(),
    acceptedBy: text('accepted_by').references(() => user.id, { onDelete: 'set null' }),
    acceptedAt: ts('accepted_at'),
    createdAt: created(),
  },
  (t) => [index('invites_tenant_idx').on(t.tenantId), index('invites_email_idx').on(t.email)],
)

/** Sign-in and setup attempt counters (see RateLimiter). Old rows are removed daily. */
export const rateLimits = pgTable('rate_limits', {
  key: text('key').primaryKey(),
  windowStart: ts('window_start').notNull(),
  hits: integer('hits').notNull(),
})

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }),
    actorUserId: text('actor_user_id').references(() => user.id, { onDelete: 'set null' }),
    action: varchar('action', { length: 80 }).notNull(),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    ip: varchar('ip', { length: 64 }),
    createdAt: created(),
  },
  (t) => [index('audit_logs_tenant_created_idx').on(t.tenantId, t.createdAt)],
)

/** How the streamer talks to the bot through the Windows companion app. */
export const voiceSettings = pgTable('voice_settings', {
  tenantId: tenantFk().primaryKey(),
  // Said at the start of a question, such as "Proto, what game is this?". Push-to-talk needs none.
  wakeWord: varchar('wake_word', { length: 32 }).notNull().default('Assistant'),
  // Read answers aloud on the streamer's PC.
  speakReplies: boolean('speak_replies').notNull().default(true),
  // Also post answers in Twitch chat as the bot.
  postToChat: boolean('post_to_chat').notNull().default(false),
  // Paired apps also send their log to the server log, for troubleshooting. Owner only: the log
  // holds everything the mic hears.
  shareLog: boolean('share_log').notNull().default(false),
  // The ElevenLabs voice that reads answers aloud.
  elevenVoiceId: varchar('eleven_voice_id', { length: 64 }),
  updatedAt: ts('updated_at').notNull().defaultNow(),
})

/**
 * VTube Studio reactions, run by the companion app on the streamer's PC. Everything starts off.
 * Only hotkeys listed here are ever triggered, and the app checks the list again before it does.
 */
export const vtsSettings = pgTable('vts_settings', {
  tenantId: tenantFk().primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
  // What may trigger a reaction: the AI picking one for its reply, the streamer asking by
  // voice, a random chance after a reply, and people allowed by the chat rule for "vts".
  onAi: boolean('on_ai').notNull().default(false),
  onVoice: boolean('on_voice').notNull().default(false),
  onRandom: boolean('on_random').notNull().default(false),
  onChat: boolean('on_chat').notNull().default(false),
  // VTube Studio hotkey names, as the app reported them.
  hotkeys: jsonb('hotkeys').$type<string[]>().notNull().default([]),
  // Chance, in percent, of a random reaction after a reply.
  randomPct: integer('random_pct').notNull().default(10),
  // Minimum gap between reactions the AI or chance started.
  cooldownSeconds: integer('cooldown_seconds').notNull().default(60),
  updatedAt: ts('updated_at').notNull().defaultNow(),
})

/** A paired Windows companion. The app keeps the secret; only its hash is stored here. */
export const companionDevices = pgTable(
  'companion_devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: tenantFk(),
    name: varchar('name', { length: 64 }).notNull(),
    secretHash: bytea('secret_hash').notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    lastSeenAt: ts('last_seen_at'),
    createdAt: created(),
  },
  (t) => [index('companion_devices_tenant_idx').on(t.tenantId)],
)

/** A short code shown on the dashboard and typed into the app once. Single use, five minutes. */
export const companionPairingCodes = pgTable('companion_pairing_codes', {
  codeHash: bytea('code_hash').primaryKey(),
  tenantId: tenantFk(),
  createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
  expiresAt: ts('expires_at').notNull(),
})
