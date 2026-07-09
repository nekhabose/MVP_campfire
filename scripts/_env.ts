/** Load `.env` for standalone scripts. Next.js does this itself; tsx does not. */
import { config } from 'dotenv'
config({ path: '.env', quiet: true })
config({ path: '.env.local', override: true, quiet: true })

if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'postgres://localhost:5432/ledger'
}
if (!process.env.ADMIN_DATABASE_URL) {
  const url = new URL(process.env.DATABASE_URL)
  url.pathname = '/postgres'
  process.env.ADMIN_DATABASE_URL = url.toString()
}
