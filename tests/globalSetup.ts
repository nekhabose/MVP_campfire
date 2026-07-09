/**
 * Creates the scratch database once for the whole run, applies migrations, and drops it
 * afterwards. Test files then seed into it and truncate between suites.
 */
import pg from 'pg'
import { config } from 'dotenv'
import { migrate } from '@/db/migrate'

config({ path: '.env', quiet: true })
config({ path: '.env.local', override: true, quiet: true })

const TEST_DB = 'ledger_test'

function adminUrl(): string {
  const url = new URL(process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://localhost:5432/postgres')
  url.pathname = '/postgres'
  return url.toString()
}

function testUrl(): string {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://localhost:5432/ledger')
  url.pathname = `/${TEST_DB}`
  return url.toString()
}

export async function setup(): Promise<void> {
  const admin = new pg.Pool({ connectionString: adminUrl() })
  await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [TEST_DB],
  )
  await admin.query(`DROP DATABASE IF EXISTS "${TEST_DB}"`)
  await admin.query(`CREATE DATABASE "${TEST_DB}"`)
  await admin.end()

  const target = new pg.Pool({ connectionString: testUrl() })
  await migrate(target)
  await target.end()
}

export async function teardown(): Promise<void> {
  if (process.env.KEEP_TEST_DB) return
  const admin = new pg.Pool({ connectionString: adminUrl() })
  await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [TEST_DB],
  )
  await admin.query(`DROP DATABASE IF EXISTS "${TEST_DB}"`)
  await admin.end()
}
