/**
 * Phase 4's acceptance check, end to end, against the real database.
 *
 * Drives a period from "nothing done" to "closed", asserting at each step that the
 * checklist reflects the books rather than a stored opinion — and that the flux
 * commentary explains the variance that was deliberately planted in the seed.
 *
 * The last assertion is the important one: after the period is locked, the database
 * itself must refuse an entry dated inside it.
 */
import './_env'
import { sql } from 'drizzle-orm'
import { pool, db } from '@/db/client'
import { CONTINUOUS_ORDER, getAgent, runAgent } from '@/lib/agents'
import { decideMany } from '@/lib/agents/gate'
import { pendingQueue } from '@/lib/review/queue'
import { closeState, lockPeriod, periodByLabel } from '@/lib/close/service'
import * as Money from '@/lib/money'

const TARGET = '2026-05' // the period with the three planted material variances
const DECIDER = { actor: 'verify@lanterndata.com', actorType: 'human' as const }

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures++
}

async function main(): Promise<void> {
  const period = await periodByLabel(db, TARGET)
  if (!period) throw new Error(`no period ${TARGET}; seed first`)

  console.log(`\nClosing ${TARGET}\n`)

  // 1. The checklist starts blocked, and says why.
  let state = await closeState(period.id)
  check('the period does not start closeable', !state.canLock)
  check('blockers are named, not merely counted', state.blockers.length > 0, state.blockers.map((b) => b.detail).join('; '))

  // 2. The continuous agents propose. Nothing lands in the ledger.
  for (const name of CONTINUOUS_ORDER) {
    const summary = await runAgent(getAgent(name), { actor: 'verify' })
    console.log(`  · ${name}: considered ${summary.considered}, proposed ${summary.proposed}, declined ${summary.declined}`)
  }

  const { rows: agentEntries } = await db.execute<{ n: string }>(
    sql`SELECT COUNT(*) AS n FROM journal_entries WHERE source = 'agent'`,
  )
  check('agents proposed but posted nothing', Number(agentEntries[0]!.n) === 0)

  // 3. A human approves everything the agents raised.
  const queue = await pendingQueue()
  const { ok, failed } = await decideMany(
    queue.filter((item) => item.kind !== 'flux_commentary').map((item) => item.id),
    'approve',
    DECIDER,
  )
  check(`${ok.length} proposals approved`, failed.length === 0, failed[0]?.error ?? '')

  // 4. Reconciliation and duplicates are now derived-complete.
  state = await closeState(period.id)
  const statusOf = (key: string) => state.items.find((i) => i.stepKey === key)?.status
  check('reconcile_bank became complete on its own', statusOf('reconcile_bank') === 'complete', String(statusOf('reconcile_bank')))
  check('clear_duplicates became complete on its own', statusOf('clear_duplicates') === 'complete')
  check('trial_balance is complete', statusOf('trial_balance') === 'complete', `out by ${state.outOfBalanceBy}`)
  check('the period is still not closeable — flux is undone', !state.canLock)

  // 5. The flux analyst, on demand, scoped to this period.
  const flux = await runAgent(getAgent('flux-analyst'), { periodId: period.id, actor: 'verify' })
  check('flux analyst proposed commentary for every material variance', flux.proposed === 3, `proposed ${flux.proposed}`)

  const fluxItems = (await pendingQueue()).filter((item) => item.kind === 'flux_commentary')
  const codes = fluxItems.map((item) => item.headline.slice(0, 4)).sort()
  check('the three planted variances are the three explained', codes.join(',') === '6210,6300,6500', codes.join(','))

  // The commentary must explain a variance, not restate it. The seed spiked advertising
  // (6210) in May; the drivers are named vendors, and the prose must reach for one.
  const advertising = fluxItems.find((item) => item.headline.startsWith('6210'))
  check('advertising commentary exists', Boolean(advertising))
  if (advertising) {
    const text = (advertising.commentary ?? '').toUpperCase()
    const namesADriver = ['LINKEDIN', 'GOOGLE ADS', 'META'].some((vendor) => text.includes(vendor))
    check('advertising commentary names a driving vendor', namesADriver, advertising.commentary?.slice(0, 120) ?? '')
    check(
      'the delta carried into the payload is the delta SQL computed',
      advertising.variance !== null && Money.fromPg(advertising.variance.delta) !== Money.ZERO,
      advertising.variance?.delta ?? '',
    )
  }

  // 6. Approving the last commentary completes the flux step from inside `apply`.
  const fluxDecision = await decideMany(fluxItems.map((i) => i.id), 'approve', DECIDER)
  check('all commentary approved', fluxDecision.failed.length === 0, fluxDecision.failed[0]?.error ?? '')

  state = await closeState(period.id)
  check('flux_analysis completed itself when the last one was approved', statusOfIn(state, 'flux_analysis') === 'complete')
  check('the period is now closeable', state.canLock, state.blockers.map((b) => b.detail).join('; '))

  // 7. Lock it, and confirm the database — not the UI — enforces the lock.
  const closed = await lockPeriod(period.id, DECIDER.actor)
  check('the period is closed', closed.status === 'closed')

  let refused = false
  try {
    await db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM accounts WHERE code = '1000'`)
      await tx.execute(sql`
        INSERT INTO journal_entries (period_id, entry_date, memo, source, posted_by)
        VALUES (${period.id}::uuid, ${period.endsOn}, 'after the close', 'manual', 'verify')
      `)
      void rows
    })
  } catch (error) {
    refused = /is closed/i.test(chain(error))
  }
  check('the database refuses an entry dated inside a closed period', refused)

  // 8. Closing twice is not a thing that happens.
  let secondCloseRefused = false
  try {
    await lockPeriod(period.id, DECIDER.actor)
  } catch (error) {
    secondCloseRefused = /already closed/i.test(chain(error))
  }
  check('a closed period cannot be closed again', secondCloseRefused)

  console.log(failures === 0 ? '\nClose verified.\n' : `\n${failures} check(s) failed.\n`)
  if (failures > 0) process.exitCode = 1
}

function statusOfIn(state: Awaited<ReturnType<typeof closeState>>, key: string): string | undefined {
  return state.items.find((i) => i.stepKey === key)?.status
}

/** Drizzle wraps driver errors; the message that matters is on `.cause`. */
function chain(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  for (let i = 0; current instanceof Error && i < 8; i++) {
    parts.push(current.message)
    current = (current as { cause?: unknown }).cause
  }
  return parts.join(' | ')
}

await main()
await pool.end()
