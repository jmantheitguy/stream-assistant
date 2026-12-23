// Background housekeeping. Assumes one server instance, like the rest of the app.

import { and, isNotNull, lt, or } from 'drizzle-orm'
import { db, schema } from './db'
import { log } from './log'

const DAY_MS = 24 * 3600 * 1000

/** Deletes rows nothing will read again: expired sessions, OAuth states, links, and counters. */
export async function cleanup(now = new Date()): Promise<Record<string, number>> {
  const dayAgo = new Date(now.getTime() - DAY_MS)
  const monthAgo = new Date(now.getTime() - 30 * DAY_MS)
  const counts: Record<string, number> = {}
  const run = async (name: string, query: Promise<unknown[]>) => {
    counts[name] = (await query).length
  }
  const i = schema.invites
  await run('sessions', db.delete(schema.session).where(lt(schema.session.expiresAt, now)).returning({ id: schema.session.id }))
  await run('verifications', db.delete(schema.verification).where(lt(schema.verification.expiresAt, now)).returning({ id: schema.verification.id }))
  await run('oauth_states', db.delete(schema.oauthStates).where(lt(schema.oauthStates.expiresAt, now)).returning({ k: schema.oauthStates.kind }))
  // Used or expired sign-up links are kept a month so the Team page can explain what happened.
  await run('invites', db.delete(i).where(or(and(isNotNull(i.acceptedAt), lt(i.acceptedAt, monthAgo)), lt(i.expiresAt, monthAgo))).returning({ id: i.id }))
  await run('pairing_codes', db.delete(schema.companionPairingCodes).where(lt(schema.companionPairingCodes.expiresAt, now)).returning({ t: schema.companionPairingCodes.tenantId }))
  await run('rate_limits', db.delete(schema.rateLimits).where(lt(schema.rateLimits.windowStart, dayAgo)).returning({ k: schema.rateLimits.key }))
  return counts
}

export function startDailyCleanup() {
  const pass = () =>
    cleanup()
      .then((counts) => log.info('Cleanup finished', { event: 'jobs.cleanup', ...counts }))
      .catch((err) => log.error('Cleanup failed', { exc: err }))
  void pass()
  setInterval(pass, DAY_MS)
}
