/**
 * The database handle.
 *
 * One pool per process, memoized across Next.js dev-server hot reloads via a global.
 * `numeric` and `int8` are left as strings on purpose — see lib/money.ts. Overriding
 * node-postgres's parsers to hand back `number` would silently corrupt the ledger.
 */
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import * as schema from './schema'

// 1700 = numeric, 20 = int8. Both stay as strings.
pg.types.setTypeParser(1700, (v) => v)
pg.types.setTypeParser(20, (v) => v)
// 1082 = date. Keep the wire format 'YYYY-MM-DD' instead of a timezone-shifted Date.
pg.types.setTypeParser(1082, (v) => v)

export type Database = NodePgDatabase<typeof schema>
/** A handle usable inside `db.transaction(...)`. Identical surface to `Database`. */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]
/** Anything you can run a query on: the pool, or a transaction. */
export type Queryable = Database | Tx

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. Copy .env.example to .env and point it at a Postgres 14+ database.',
    )
  }
  return url
}

function createPool(): pg.Pool {
  const url = databaseUrl()
  return new pg.Pool({
    connectionString: url,
    max: 10,
    idleTimeoutMillis: 30_000,
    // Neon and most managed Postgres require TLS; local sockets do not.
    ssl: /\bsslmode=require\b/.test(url) ? { rejectUnauthorized: false } : undefined,
  })
}

declare global {
  // eslint-disable-next-line no-var
  var __ledgerPool: pg.Pool | undefined
  // eslint-disable-next-line no-var
  var __ledgerDb: Database | undefined
}

export const pool: pg.Pool = globalThis.__ledgerPool ?? createPool()
export const db: Database = globalThis.__ledgerDb ?? drizzle(pool, { schema, casing: 'snake_case' })

if (process.env.NODE_ENV !== 'production') {
  globalThis.__ledgerPool = pool
  globalThis.__ledgerDb = db
}

/** Build an isolated handle against another database. Used by tests and scripts. */
export function connect(connectionString: string): { db: Database; pool: pg.Pool } {
  const isolated = new pg.Pool({ connectionString, max: 4 })
  return { db: drizzle(isolated, { schema, casing: 'snake_case' }), pool: isolated }
}

export { schema }
