// The Voice page: the companion app's settings, pairing codes, and paired devices.

import { and, desc, eq, lt } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { PAIRING_TTL_MS, closeDevice, connectedDevices, newPairingCode, normalizeCode, pushSettings, voiceSettings } from '../companion'
import { db, schema } from '../db'
import { type AppEnv, HttpError, allowedTo, anyMember, audit, clientIp, ownerOnly, parseBody } from '../http'
import { hashToken, loginLimiter, newToken } from '../security'

const dev = schema.companionDevices
const codes = schema.companionPairingCodes

const SettingsBody = z.object({
  // A word or short phrase Whisper can write down: letters, numbers, spaces, apostrophes, hyphens.
  wake_word: z
    .string()
    .trim()
    .min(2)
    .max(32)
    .regex(/^[\p{L}\p{N}' -]+$/u, 'Use letters, numbers, and spaces only'),
  speak_replies: z.boolean(),
  post_to_chat: z.boolean(),
  share_log: z.boolean().optional(),
})
const PairBody = z.object({ code: z.string().max(20), name: z.string().trim().min(1).max(64) })

/** Routes under /api/tenants/:tenantId/voice. */
export const voiceRoutes = new Hono<AppEnv>()
  .get('/', anyMember, async (c) => {
    const { tenantId } = c.get('access')
    const devices = await db.select().from(dev).where(eq(dev.tenantId, tenantId)).orderBy(desc(dev.createdAt))
    const online = connectedDevices(tenantId)
    return c.json({
      settings: await voiceSettings(tenantId),
      devices: devices.map((d) => ({ id: d.id, name: d.name, connected: online.has(d.id), last_seen_at: d.lastSeenAt, created_at: d.createdAt })),
    })
  })

  .put('/', allowedTo('live_chat'), async (c) => {
    const body = await parseBody(c, SettingsBody)
    const { tenantId, role } = c.get('access')
    // Only the owner decides whether the app's log, which holds everything the mic hears, leaves the PC.
    const shareLog = role === 'streamer' && body.share_log !== undefined ? body.share_log : (await voiceSettings(tenantId)).share_log
    const values = { wakeWord: body.wake_word, speakReplies: body.speak_replies, postToChat: body.post_to_chat, shareLog, updatedAt: new Date() }
    await db.transaction(async (tx) => {
      await tx.insert(schema.voiceSettings).values({ tenantId, ...values }).onConflictDoUpdate({ target: schema.voiceSettings.tenantId, set: values })
      await audit(tx, 'voice.settings_changed', { actorUserId: c.get('auth').user.id, tenantId, ip: clientIp(c), details: body })
    })
    await pushSettings(tenantId)
    return c.json(await voiceSettings(tenantId))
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
