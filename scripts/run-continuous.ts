/**
 * Run the continuous agents once, from the command line.
 *
 * The same code path the Vercel cron hits every fifteen minutes. Prints what each agent
 * proposed. Nothing posts to the ledger: every agent ships with auto-apply off, so this
 * fills the review queue and stops.
 */
import './_env'
import { pool } from '@/db/client'
import { CONTINUOUS_ORDER, getAgent, runAgent } from '@/lib/agents'
import { isOffline } from '@/lib/llm/client'

console.log(
  isOffline()
    ? '\nRunning in DETERMINISTIC OFFLINE MODE — no ANTHROPIC_API_KEY set.\n'
    : '\nRunning against the Claude API.\n',
)

for (const name of CONTINUOUS_ORDER) {
  const spec = getAgent(name)
  process.stdout.write(`${spec.title.padEnd(22)}`)

  const summary = await runAgent(spec)

  if (summary.status === 'failed') {
    console.log(`FAILED — ${summary.error}`)
    continue
  }

  const usage = summary.usage.inputTokens
    ? `  [${summary.usage.inputTokens} in / ${summary.usage.outputTokens} out` +
      `, ${summary.usage.cacheReadInputTokens} cache read]`
    : ''

  console.log(
    `considered ${String(summary.considered).padStart(3)}` +
      `   proposed ${String(summary.proposed).padStart(3)}` +
      `   declined ${String(summary.declined).padStart(3)}` +
      `   suppressed ${String(summary.suppressed).padStart(3)}` +
      `   auto-applied ${summary.autoApplied}${usage}`,
  )
}

console.log('\nProposals are pending review. Nothing has been posted to the ledger.\n')
await pool.end()
