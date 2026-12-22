// What the bot knows about the stream right now: title, category, and live status.
// Read from Twitch at most once a minute per channel, and refreshed after the bot changes it.

import { and, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db'
import { log } from '../log'
import { type StreamInfo, getStreamInfo } from './api'
import * as oauth from './oauth'

export const STREAM_INFO_TTL_MS = 60_000

const cache = new Map<string, { info: StreamInfo | null; at: number }>()

/** Forgets cached info, for tests and after the bot changes the title or category. */
export const forgetStreamInfo = (tenantId?: string) => (tenantId ? cache.delete(tenantId) : cache.clear())

/** The stream's current info, or null when the channel account is not connected or Twitch fails. */
export async function streamInfo(tenantId: string): Promise<StreamInfo | null> {
  const hit = cache.get(tenantId)
  if (hit && Date.now() - hit.at < STREAM_INFO_TTL_MS) return hit.info
  const t = schema.twitchConnections
  const [broadcaster] = await db
    .select({ id: t.twitchUserId })
    .from(t)
    .where(and(eq(t.tenantId, tenantId), eq(t.kind, 'broadcaster'), isNull(t.invalidReason)))
  let info: StreamInfo | null = null
  if (broadcaster) {
    try {
      info = await getStreamInfo(await oauth.getAccessToken(tenantId, 'broadcaster'), broadcaster.id)
    } catch (err) {
      // Replies still work without it, using the last known info until the next try.
      log.warn('Could not read stream info', { tenant_id: tenantId, event: 'twitch.stream_info_failed', exc: err })
      info = hit?.info ?? null
    }
  }
  cache.set(tenantId, { info, at: Date.now() })
  return info
}
