// The Voice page: the companion app's settings, its ElevenLabs key and voice, pairing codes, and
// paired devices.

import { and, desc, eq, lt } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { PAIRING_TTL_MS, closeDevice, connectedDevices, newPairingCode, normalizeCode, pushSettings, voiceSettings, vtsStatuses } from '../companion'
import { vtsSettings } from '../vts'
import { db, schema } from '../db'
import { ELEVENLABS, ElevenLabsError, elevenLabsKey, listVoices } from '../elevenlabs'
import { type AppEnv, HttpError, allowedTo, anyAllowed, anyMember, audit, clientIp, ownerOnly, parseBody } from '../http'
import { encryptSecret, hashToken, loginLimiter, newToken } from '../security'

const dev = schema.companionDevices
const creds = schema.providerCredentials

/** Whether the channel has an ElevenLabs key, without revealing it. */
async function keyStatus(tenantId: string) {
  const [row] = await db.select({ hint: creds.keyHint }).from(creds).where(and(eq(creds.tenantId, tenantId), eq(creds.provider, ELEVENLABS)))
  if (row) return { source: 'tenant' as const, key_hint: row.hint }
  return { source: (await elevenLabsKey(tenantId)).source, key_hint: null }
}

const elevenError = (err: unknown) => (err instanceof ElevenLabsError ? new HttpError(400, err.message) : err)
const codes = schema.companionPairingCodes

const SettingsBody = z.object({
  // A word or short phrase: letters, numbers, spaces, apostrophes, hyphens.
  wake_word: z
    .string()
    .trim()
    .min(2)
    .max(32)
    .regex(/^[\p{L}\p{N}' -]+$/u, 'Use letters, numbers, and spaces only'),
  speak_replies: z.boolean(),
  post_to_chat: z.boolean(),
  share_log: z.boolean().optional(),
  voice_id: z.string().regex(/^[A-Za-z0-9]{1,64}$/).optional(),
})
const KeyBody = z.object({ api_key: z.string().trim().min(10).max(200) })
const VtsBody = z.object({
  enabled: z.boolean(),
  on_ai: z.boolean(),
  on_voice: z.boolean(),
  on_random: z.boolean(),
  on_chat: z.boolean(),
  hotkeys: z.array(z.string().trim().min(1).max(64)).max(50),
  random_pct: z.number().int().min(1).max(100),
  cooldown_seconds: z.number().int().min(5).max(3600),
})

/** The VTube Studio settings as the dashboard shows them. */
async function vtsView(tenantId: string) {
  const s = await vtsSettings(tenantId)
  return {
    enabled: s.enabled,
    on_ai: s.onAi,
    on_voice: s.onVoice,
    on_random: s.onRandom,
    on_chat: s.onChat,
    hotkeys: s.hotkeys,
    random_pct: s.randomPct,
    cooldown_seconds: s.cooldownSeconds,
  }
}
const PairBody = z.object({ code: z.string().max(20), name: z.string().trim().min(1).max(64) })

/** Routes under /api/tenants/:tenantId/voice. */
export const voiceRoutes = new Hono<AppEnv>()
  .get('/', anyMember, async (c) => {
    const { tenantId } = c.get('access')
    const devices = await db.select().from(dev).where(eq(dev.tenantId, tenantId)).orderBy(desc(dev.createdAt))
    const online = connectedDevices(tenantId)
    const vts = vtsStatuses(tenantId)
    return c.json({
      settings: await voiceSettings(tenantId),
      elevenlabs: await keyStatus(tenantId),
      vts: await vtsView(tenantId),
      devices: devices.map((d) => ({ id: d.id, name: d.name, connected: online.has(d.id), vts: vts.get(d.id) ?? null, last_seen_at: d.lastSeenAt, created_at: d.createdAt })),
    })
  })

  .put('/vts', allowedTo('live_chat'), async (c) => {
    const body = await parseBody(c, VtsBody)
    const { tenantId } = c.get('access')
    const values = {
      enabled: body.enabled,
      onAi: body.on_ai,
      onVoice: body.on_voice,
      onRandom: body.on_random,
      onChat: body.on_chat,
      hotkeys: [...new Set(body.hotkeys)],
      randomPct: body.random_pct,
      cooldownSeconds: body.cooldown_seconds,
      updatedAt: new Date(),
    }
    await db.transaction(async (tx) => {
      await tx.insert(schema.vtsSettings).values({ tenantId, ...values }).onConflictDoUpdate({ target: schema.vtsSettings.tenantId, set: values })
      await audit(tx, 'voice.vts_settings_changed', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: body })
    })
    // The app connects to VTube Studio, or lets go of it, and learns the new allowed list.
    await pushSettings(tenantId)
    return c.json(await vtsView(tenantId))
  })

  .put('/', allowedTo('live_chat'), async (c) => {
    const body = await parseBody(c, SettingsBody)
    const { tenantId, role } = c.get('access')
    // Only the owner, or a platform admin, decides whether the app's log, which holds everything the mic hears, leaves the PC.
    const shareLog = (role === 'streamer' || c.get('auth').user.isPlatformAdmin) && body.share_log !== undefined ? body.share_log : (await voiceSettings(tenantId)).share_log
    const values = {
      wakeWord: body.wake_word,
      speakReplies: body.speak_replies,
      postToChat: body.post_to_chat,
      shareLog,
      ...(body.voice_id && { elevenVoiceId: body.voice_id }),
      updatedAt: new Date(),
    }
    await db.transaction(async (tx) => {
      await tx.insert(schema.voiceSettings).values({ tenantId, ...values }).onConflictDoUpdate({ target: schema.voiceSettings.tenantId, set: values })
      await audit(tx, 'voice.settings_changed', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: body })
    })
    await pushSettings(tenantId)
    return c.json(await voiceSettings(tenantId))
  })

  // Like the AI provider keys: checked with ElevenLabs, then stored encrypted.
  .put('/elevenlabs-key', allowedTo('api_keys'), async (c) => {
    const { api_key: key } = await parseBody(c, KeyBody)
    const { tenantId } = c.get('access')
    try {
      await listVoices(key)
    } catch (err) {
      throw elevenError(err)
    }
    await db.transaction(async (tx) => {
      await tx.delete(creds).where(and(eq(creds.tenantId, tenantId), eq(creds.provider, ELEVENLABS)))
      await tx.insert(creds).values({ tenantId, provider: ELEVENLABS, encryptedSecret: encryptSecret(key), keyHint: key.slice(-4) })
      await audit(tx, 'credential.stored', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { provider: ELEVENLABS } })
    })
    return c.json(await keyStatus(tenantId))
  })

  .delete('/elevenlabs-key', allowedTo('api_keys'), async (c) => {
    const { tenantId } = c.get('access')
    await db.transaction(async (tx) => {
      await tx.delete(creds).where(and(eq(creds.tenantId, tenantId), eq(creds.provider, ELEVENLABS)))
      await audit(tx, 'credential.deleted', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { provider: ELEVENLABS } })
    })
    return c.json(await keyStatus(tenantId))
  })

  /** The voices the channel's ElevenLabs account can use, to pick the one that reads answers. */
  .get('/voices', anyAllowed('live_chat', 'api_keys'), async (c) => {
    const { key } = await elevenLabsKey(c.get('access').tenantId)
    if (!key) return c.json([])
    try {
      return c.json(await listVoices(key))
    } catch (err) {
      throw elevenError(err)
    }
  })

  // Pairing gives the app the streamer's voice commands, so only the owner can do it.
  .post('/pairing-code', ownerOnly, async (c) => {
    const { tenantId } = c.get('access')
    const code = newPairingCode()
    const expiresAt = new Date(Date.now() + PAIRING_TTL_MS)
    await db.transaction(async (tx) => {
      // One code at a time: a new one replaces the last.
      await tx.delete(codes).where(eq(codes.tenantId, tenantId))
      await tx.insert(codes).values({ codeHash: hashToken(code), tenantId, createdBy: c.get('auth').user.id, expiresAt })
    })
    return c.json({ code: `${code.slice(0, 4)}-${code.slice(4)}`, expires_at: expiresAt }, 201)
  })

  .delete('/devices/:deviceId', ownerOnly, async (c) => {
    const { tenantId } = c.get('access')
    const id = c.req.param('deviceId')
    if (!z.uuid().safeParse(id).success) throw new HttpError(404, 'Not found')
    const [gone] = await db.transaction(async (tx) => {
      const rows = await tx.delete(dev).where(and(eq(dev.id, id), eq(dev.tenantId, tenantId))).returning()
      if (rows[0]) await audit(tx, 'voice.device_removed', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: { name: rows[0].name } })
      return rows
    })
    if (!gone) throw new HttpError(404, 'Not found')
    closeDevice(gone.id)
    return c.body(null, 204)
  })

/** POST /api/companion/pair: the app trades a pairing code for its device ID and secret. */
export const companionPairRoutes = new Hono<AppEnv>().post('/pair', async (c) => {
  const body = await parseBody(c, PairBody)
  if (!(await loginLimiter.allow(`pair:${clientIp(c) ?? 'unknown'}`))) throw new HttpError(429, 'Too many attempts. Try again later.')
  const [pending] = await db.delete(codes).where(eq(codes.codeHash, hashToken(normalizeCode(body.code)))).returning()
  await db.delete(codes).where(lt(codes.expiresAt, new Date()))
  if (!pending || pending.expiresAt < new Date()) throw new HttpError(400, 'That code is wrong or expired. Make a new one on the Voice page.')
  const secret = newToken()
  const [device] = await db.transaction(async (tx) => {
    const rows = await tx.insert(dev).values({ tenantId: pending.tenantId, name: body.name, secretHash: hashToken(secret), createdBy: pending.createdBy }).returning()
    await audit(tx, 'voice.device_paired', { actorUserId: pending.createdBy, tenantId: pending.tenantId, ip: clientIp(c), details: { name: body.name } })
    return rows
  })
  const [tenant] = await db.select({ name: schema.tenants.name }).from(schema.tenants).where(eq(schema.tenants.id, pending.tenantId))
  return c.json({ device_id: device!.id, secret, channel: tenant?.name ?? '' }, 201)
})
