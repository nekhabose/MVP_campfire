/**
 * Driving a period to close, and proving the close is real.
 *
 * "Closed" here does not mean a flag the UI honours. It means the database refuses to
 * accept an entry dated inside the period — the last test in this file writes raw SQL to
 * demonstrate exactly that, bypassing every guard the application code provides.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { CONTINUOUS_ORDER, getAgent, runAgent } from '@/lib/agents'
import { decideMany } from '@/lib/agents/gate'
import { closeState, lockPeriod, periodByLabel } from '@/lib/close/service'
import { pendingQueue } from '@/lib/review/queue'
import { expectRejection, freshBooks, periodId } from '../helpers'

const DECIDER = { actor: 'ada@lanterndata.com', actorType: 'human' as const }
const TARGET = '2026-05' // three material variances were planted here

let may: string

/** Approve everything an agent raised, so the derived checklist steps can go green. */
async function approveAllExceptFlux(): Promise<void> {
  const queue = await pendingQueue()
  const ids = queue.filter((item) => item.kind !== 'flux_commentary').map((item) => item.id)
  const { failed } = await decideMany(ids, 'approve', DECIDER)
  expect(failed, 'every approval must apply cleanly').toEqual([])
}

const statusOf = (items: { stepKey: string; status: string }[], key: string) =>
  items.find((item) => item.stepKey === key)?.status

beforeAll(async () => {
  await freshBooks()
  may = await periodId(TARGET)
})

describe('the checklist is derived, not asserted', () => {
  it('starts blocked, and always names a reason', async () => {
    const state = await closeState(may)

    expect(state.canLock).toBe(false)
    // The failure mode this guards against: "you cannot close" with nothing to act on.
    expect(state.blockers.length).toBeGreaterThan(0)
    for (const blocker of state.blockers) {
      expect(blocker.detail.length).toBeGreaterThan(10)
    }
  })

  it('turns steps green because the books changed, not because anyone ticked them', async () => {
    for (const name of CONTINUOUS_ORDER) {
      await runAgent(getAgent(name), { actor: 'test' })
    }

    const before = await closeState(may)
    expect(statusOf(before.items, 'clear_duplicates'), 'duplicates are proposed but undecided').toBe('awaiting_review')

    await approveAllExceptFlux()

    const after = await closeState(may)
    expect(statusOf(after.items, 'reconcile_bank')).toBe('complete')
    expect(statusOf(after.items, 'clear_duplicates')).toBe('complete')
    expect(statusOf(after.items, 'review_anomalies')).toBe('complete')
    expect(statusOf(after.items, 'trial_balance')).toBe('complete')
    expect(after.outOfBalanceBy).toBe('0.0000')

    // Flux has not run. The period must still refuse to close, and must say so.
    expect(after.canLock).toBe(false)
    expect(after.blockers.map((b) => b.stepKey)).toContain('flux_analysis')
  })
})

describe('the flux analyst', () => {
  it('explains exactly the variances SQL called material, and never invents a figure', async () => {
    const summary = await runAgent(getAgent('flux-analyst'), { periodId: may, actor: 'test' })
    expect(summary.proposed, 'three material variances were planted in May').toBe(3)

    const flux = (await pendingQueue()).filter((item) => item.kind === 'flux_commentary')
    expect(flux.map((item) => item.headline.slice(0, 4)).sort()).toEqual(['6210', '6300', '6500'])

    const advertising = flux.find((item) => item.headline.startsWith('6210'))!
    expect(advertising.variance!.delta, 'the delta is carried from SQL, verbatim').toBe('37200.0000')
    // The commentary must reach for a cause, which means naming a driving vendor.
    expect(advertising.commentary!.toUpperCase()).toMatch(/LINKEDIN|GOOGLE ADS|META/)
  })

  it('completes its own checklist step when the last commentary is approved', async () => {
    const flux = (await pendingQueue()).filter((item) => item.kind === 'flux_commentary')
    expect(flux.length).toBe(3)

    // Approve two: the step must not complete early.
    await decideMany(flux.slice(0, 2).map((item) => item.id), 'approve', DECIDER)
    const midway = await closeState(may)
    expect(statusOf(midway.items, 'flux_analysis')).toBe('awaiting_review')

    await decideMany([flux[2]!.id], 'approve', DECIDER)
    const done = await closeState(may)
    expect(statusOf(done.items, 'flux_analysis')).toBe('complete')
    expect(done.canLock).toBe(true)
    expect(done.blockers).toEqual([])
  })

  it('posts no journal entry — commentary is prose, not a transaction', async () => {
    const { rows } = await db.execute<{ n: string }>(
      sql`SELECT COUNT(*) AS n FROM proposals WHERE kind = 'flux_commentary' AND applied_entry_id IS NOT NULL`,
    )
    expect(Number(rows[0]!.n)).toBe(0)
  })
})

describe('locking a period', () => {
  it('closes it, and the database — not the application — enforces the lock', async () => {
    const closed = await lockPeriod(may, DECIDER.actor)
    expect(closed.status).toBe('closed')
    expect(closed.closedBy).toBe(DECIDER.actor)

    // Raw SQL, deliberately bypassing `postEntry`. The trigger is the thing under test.
    await expectRejection(
      db.transaction(async (tx) => {
        await tx.execute(sql`
          INSERT INTO journal_entries (period_id, entry_date, memo, source, posted_by)
          VALUES (${may}::uuid, ${closed.endsOn}, 'after the close', 'manual', 'test')
        `)
      }),
      /is closed/i,
    )
  })

  it('records the close in the append-only audit log', async () => {
    const { rows } = await db.execute<{ actor: string }>(
      sql`SELECT actor FROM audit_log WHERE action = 'period.closed'`,
    )
    expect(rows.map((row) => row.actor)).toEqual([DECIDER.actor])
  })

  it('refuses to close twice', async () => {
    await expectRejection(lockPeriod(may, DECIDER.actor), /already closed/i)
  })

  it('leaves an open period open', async () => {
    const june = await closeState(await periodId('2026-06'))
    expect(june.period.status).toBe('open')
  })
})
