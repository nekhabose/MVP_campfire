/**
 * Test bootstrap.
 *
 * Points every suite at a scratch database, created and migrated once per run. This
 * must happen before any module imports `@/db/client`, which reads `DATABASE_URL` at
 * import time — hence `setupFiles`, which vitest runs before the test module graph.
 */
import { config } from 'dotenv'

config({ path: '.env', quiet: true })
config({ path: '.env.local', override: true, quiet: true })

const base = process.env.DATABASE_URL ?? 'postgres://localhost:5432/ledger'
const url = new URL(base)
url.pathname = '/ledger_test'

process.env.DATABASE_URL = url.toString()
// NODE_ENV is already 'test' — vitest sets it, and @types/node types it read-only.

// Tests are hermetic and deterministic. Even with a key in the developer's environment,
// the suite runs the agents' offline paths so that a prompt change cannot make CI flaky.
// `npm run score` with SCORE_LIVE=1 is the escape hatch for grading the real models.
//
// Every provider's key must go, and `LLM_PROVIDER` with them: one exported key would
// otherwise silently turn the whole suite into a live billed run against a model.
if (!process.env.SCORE_LIVE) {
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.DEEPSEEK_API_KEY
  delete process.env.LLM_PROVIDER
}

// Neither pglite nor a mock: real Postgres, because the invariants under test are
// deferred constraint triggers and there is nowhere else to run them.
