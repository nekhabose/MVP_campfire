import './_env'
import pg from 'pg'
import { migrate } from '@/db/migrate'

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })

const applied = await migrate(pool, { onApply: (name) => console.log(`  applied ${name}`) })
console.log(applied.length ? `${applied.length} migration(s) applied.` : 'Schema already current.')

await pool.end()
