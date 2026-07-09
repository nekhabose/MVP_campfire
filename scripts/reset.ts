/**
 * Drop and recreate the target database. Destructive, and refuses to touch anything
 * that is not obviously a development database.
 */
import './_env'
import pg from 'pg'

const target = new URL(process.env.DATABASE_URL!)
const name = target.pathname.slice(1)

if (!name) throw new Error('DATABASE_URL has no database name')
if (/(prod|production)/i.test(name)) {
  throw new Error(`refusing to drop a database named ${JSON.stringify(name)}`)
}
if (process.env.NODE_ENV === 'production') {
  throw new Error('refusing to run db:reset with NODE_ENV=production')
}

const admin = new pg.Pool({ connectionString: process.env.ADMIN_DATABASE_URL })

await admin.query(
  `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = $1 AND pid <> pg_backend_pid()`,
  [name],
)
const quoted = `"${name.replace(/"/g, '""')}"`
await admin.query(`DROP DATABASE IF EXISTS ${quoted}`)
await admin.query(`CREATE DATABASE ${quoted}`)
await admin.end()

console.log(`Recreated database "${name}".`)
