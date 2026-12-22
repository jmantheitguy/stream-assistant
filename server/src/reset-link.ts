// Prints a one-hour password reset link for an account, for when email is not set up.
// Run on the server: bun src/reset-link.ts someone@example.com

import { eq } from 'drizzle-orm'
import { createResetLink } from './auth'
import { db, schema, sql } from './db'

const address = process.argv[2]?.trim().toLowerCase()
if (!address) {
  console.error('Usage: bun src/reset-link.ts <email>')
  process.exit(2)
}
const [user] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, address))
if (!user) {
  console.error(`No account uses ${address}`)
  process.exit(1)
}
const link = await createResetLink(user.id)
await db.insert(schema.auditLogs).values({ action: 'auth.reset_link_created', actorUserId: user.id, details: { via: 'cli' } })
console.log(link)
await sql.end()
