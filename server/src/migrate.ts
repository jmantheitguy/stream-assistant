// Applies pending migrations from ./drizzle. Runs before the server starts; a failure stops the deploy.

import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { db, sql } from './db'

await migrate(db, { migrationsFolder: new URL('../drizzle', import.meta.url).pathname })
await sql.end()
console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', msg: 'Migrations applied' }))
