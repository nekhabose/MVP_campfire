/**
 * A migration runner in forty lines.
 *
 * Drizzle-kit can generate migrations but cannot express the constraint triggers this
 * schema depends on, so migrations are plain `.sql` files applied in filename order
 * and recorded in `_migrations`. Each file runs inside its own transaction, so a
 * half-applied migration is not a state this system can reach.
 */
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import type pg from 'pg'

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations')

export interface MigrateOptions {
  /** Called once per applied file. Silent by default. */
  onApply?: (name: string) => void
}

export async function migrate(pool: pg.Pool, options: MigrateOptions = {}): Promise<string[]> {
  const client = await pool.connect()
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS _migrations (
        name        text PRIMARY KEY,
        applied_at  timestamptz NOT NULL DEFAULT now()
      )
    `)

    const { rows } = await client.query<{ name: string }>('SELECT name FROM _migrations')
    const applied = new Set(rows.map((r) => r.name))

    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort()
    const freshlyApplied: string[] = []

    for (const file of files) {
      if (applied.has(file)) continue
      const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf8')
      await client.query('BEGIN')
      try {
        await client.query(sql)
        await client.query('INSERT INTO _migrations (name) VALUES ($1)', [file])
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw new Error(`migration ${file} failed: ${(error as Error).message}`, { cause: error })
      }
      freshlyApplied.push(file)
      options.onApply?.(file)
    }

    return freshlyApplied
  } finally {
    client.release()
  }
}
