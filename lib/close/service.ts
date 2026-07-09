/**
 * Driving a period to close.
 *
 * The checklist is not a to-do list that a human ticks off. Four of its six steps are
 * *derived*: their status is a query against the books, recomputed every time the page
 * loads. A step is complete because the condition it names is true, not because someone
 * said it was. `refreshDerived` is the only writer of those statuses.
 *
 * The two exceptions are `flux_analysis` — completed by the flux analyst's `apply` when
 * the last pending commentary is approved — and `lock_period`, which is the human act
 * the whole checklist exists to earn.
 */
import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm'
import { db, type Queryable, type Tx } from '@/db/client'
import {
  bankTransactions,
  closeChecklistItems,
  periods,
  proposals,
  type ChecklistStatus,
  type ChecklistItem,
  type Period,
} from '@/db/schema'
import { AUDIT_ACTIONS, record } from '@/lib/audit'
import { CLOSE_STEPS, canLockPeriod, closeProgress } from '@/lib/close/checklist'
import { trialBalance } from '@/lib/ledger/queries'
import * as Money from '@/lib/money'

export class CloseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CloseError'
  }
}

export interface CloseBlocker {
  stepKey: string
  /** What is still true that ought not to be. Written for the person who has to fix it. */
  detail: string
  count: number
}

export interface CloseState {
  period: Period
  items: ChecklistItem[]
  progress: number
  blockers: CloseBlocker[]
  canLock: boolean
  outOfBalanceBy: string
}

export async function periodByLabel(tx: Queryable, label: string): Promise<Period | null> {
  const [period] = await tx.select().from(periods).where(eq(periods.label, label)).limit(1)
  return period ?? null
}

/** Create the checklist rows for a period the first time anyone looks at it. Idempotent. */
export async function ensureChecklist(periodId: string): Promise<void> {
  await db
    .insert(closeChecklistItems)
    .values(
      CLOSE_STEPS.map((step, position) => ({
        periodId,
        stepKey: step.key,
        title: step.title,
        detail: step.detail,
        agent: step.agent,
        position,
      })),
    )
    .onConflictDoNothing()
}

/** Bank lines in the period that nobody has matched, categorized, or explicitly ignored. */
async function unreconciledCount(tx: Queryable, period: Period): Promise<number> {
  const rows = await tx
    .select({ n: sql<string>`COUNT(*)` })
    .from(bankTransactions)
    .where(
      and(
        gte(bankTransactions.postedOn, period.startsOn),
        lte(bankTransactions.postedOn, period.endsOn),
        eq(bankTransactions.status, 'unreconciled'),
      ),
    )
  return Number(rows[0]?.n ?? 0)
}

/** Proposals of the given kinds still waiting on a human. */
async function pendingCount(tx: Queryable, kinds: ('duplicate' | 'anomaly' | 'flux_commentary')[]): Promise<number> {
  const rows = await tx
    .select({ n: sql<string>`COUNT(*)` })
    .from(proposals)
    .where(and(eq(proposals.status, 'pending'), inArray(proposals.kind, kinds)))
  return Number(rows[0]?.n ?? 0)
}

/** Invoices still carrying the duplicate flag nobody resolved. */
async function unresolvedDuplicates(tx: Queryable): Promise<number> {
  const rows = await tx
    .select({ n: sql<string>`COUNT(*)` })
    .from(proposals)
    .where(and(eq(proposals.agent, 'duplicate-detector'), eq(proposals.status, 'pending')))
  return Number(rows[0]?.n ?? 0)
}

async function setStatus(tx: Queryable, periodId: string, stepKey: string, status: ChecklistStatus): Promise<void> {
  await tx
    .update(closeChecklistItems)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(closeChecklistItems.periodId, periodId), eq(closeChecklistItems.stepKey, stepKey)))
}

/**
 * Recompute the four derived steps from the books, and return everything the close page
 * needs to render. Cheap enough to run on every request; correct because it never trusts
 * a stored answer.
 */
export async function closeState(periodId: string): Promise<CloseState> {
  await ensureChecklist(periodId)

  const [period] = await db.select().from(periods).where(eq(periods.id, periodId)).limit(1)
  if (!period) throw new CloseError(`no period ${periodId}`)

  const [unreconciled, pendingDuplicates, pendingAnomalies, pendingFlux, tb] = await Promise.all([
    unreconciledCount(db, period),
    unresolvedDuplicates(db),
    pendingCount(db, ['anomaly']),
    pendingCount(db, ['flux_commentary']),
    trialBalance(db, period.endsOn),
  ])

  const balanced = tb.balanced

  // Derived statuses. A step whose condition holds is complete; otherwise it is either
  // waiting on a reviewer (proposals exist) or simply pending (the work is unstarted).
  if (period.status !== 'closed') {
    await db.transaction(async (tx) => {
      await setStatus(tx, periodId, 'reconcile_bank', unreconciled === 0 ? 'complete' : 'pending')
      await setStatus(tx, periodId, 'clear_duplicates', pendingDuplicates === 0 ? 'complete' : 'awaiting_review')
      await setStatus(tx, periodId, 'review_anomalies', pendingAnomalies === 0 ? 'complete' : 'awaiting_review')
      await setStatus(tx, periodId, 'trial_balance', balanced ? 'complete' : 'pending')
      if (pendingFlux > 0) await setStatus(tx, periodId, 'flux_analysis', 'awaiting_review')
    })
  }

  const items = await db
    .select()
    .from(closeChecklistItems)
    .where(eq(closeChecklistItems.periodId, periodId))
    .orderBy(closeChecklistItems.position)

  const blockers: CloseBlocker[] = []
  const push = (stepKey: string, count: number, detail: string) => {
    if (count > 0) blockers.push({ stepKey, count, detail })
  }
  push('reconcile_bank', unreconciled, `${unreconciled} bank transaction(s) are neither matched nor categorized`)
  push('clear_duplicates', pendingDuplicates, `${pendingDuplicates} suspected duplicate(s) await review`)
  push('review_anomalies', pendingAnomalies, `${pendingAnomalies} flagged anomal(y/ies) await review`)
  push('flux_analysis', pendingFlux, `${pendingFlux} variance commentar(y/ies) await review`)
  if (!balanced) {
    blockers.push({
      stepKey: 'trial_balance',
      count: 1,
      detail: `the trial balance is out by ${Money.format(tb.outOfBalanceBy)}`,
    })
  }

  /*
   * A step can be incomplete for a reason none of the queries above knows about: nobody
   * has run it. "You cannot close this period" alongside an empty blocker list is the
   * worst thing this page could say, so every step that is neither complete nor skipped
   * contributes a blocker, and the condition-derived ones above win where both apply.
   */
  if (period.status !== 'closed') {
    for (const item of items) {
      if (item.stepKey === 'lock_period') continue
      if (item.status === 'complete' || item.status === 'skipped') continue
      if (blockers.some((blocker) => blocker.stepKey === item.stepKey)) continue
      blockers.push({ stepKey: item.stepKey, count: 1, detail: `“${item.title}” has not been done yet` })
    }
  }

  return {
    period,
    items,
    progress: closeProgress(items),
    blockers,
    canLock: period.status !== 'closed' && blockers.length === 0 && canLockPeriod(items),
    outOfBalanceBy: Money.toDecimal(tb.outOfBalanceBy),
  }
}

/** Mark a step complete by hand. Only steps with no derived condition may be set this way. */
export async function completeStep(periodId: string, stepKey: string, actor: string): Promise<void> {
  if (stepKey === 'lock_period') throw new CloseError('lock the period with lockPeriod, not completeStep')

  await db.transaction(async (tx) => {
    await setStatus(tx, periodId, stepKey, 'complete')
    await record(tx, {
      actorType: 'human',
      actor,
      action: AUDIT_ACTIONS.CHECKLIST_ADVANCED,
      detail: { periodId, stepKey, status: 'complete' },
    })
  })
}

/** Mark the flux step complete. Called from the flux analyst's `apply`, inside its transaction. */
export async function markFluxComplete(tx: Tx, periodId: string): Promise<void> {
  await setStatus(tx, periodId, 'flux_analysis', 'complete')
}

/**
 * Close the books.
 *
 * The period's status flips to `closed`, and from that instant the database's
 * `assert_period_open` trigger refuses every insert, update, and delete of a journal
 * entry dated inside it. That is what "closed" means here: not a flag the UI honours,
 * but a door the database holds shut.
 */
export async function lockPeriod(periodId: string, actor: string): Promise<Period> {
  const state = await closeState(periodId)

  if (state.period.status === 'closed') throw new CloseError(`${state.period.label} is already closed`)
  if (state.blockers.length > 0) {
    throw new CloseError(`${state.period.label} cannot be closed: ${state.blockers.map((b) => b.detail).join('; ')}`)
  }
  if (!canLockPeriod(state.items)) {
    throw new CloseError(`${state.period.label} has checklist steps that are neither complete nor skipped`)
  }

  return db.transaction(async (tx) => {
    const [closed] = await tx
      .update(periods)
      .set({ status: 'closed', closedAt: new Date(), closedBy: actor })
      .where(and(eq(periods.id, periodId), eq(periods.status, 'open')))
      .returning()

    if (!closed) throw new CloseError('the period changed status mid-close')

    await setStatus(tx, periodId, 'lock_period', 'complete')
    await record(tx, {
      actorType: 'human',
      actor,
      action: AUDIT_ACTIONS.PERIOD_CLOSED,
      detail: { periodId, label: closed.label, outOfBalanceBy: state.outOfBalanceBy },
    })

    return closed
  })
}

/** Every period, newest first, with a headline number for the picker. */
export async function listPeriods(): Promise<Period[]> {
  return db.select().from(periods).orderBy(sql`${periods.startsOn} DESC`)
}

/** The period a close would naturally target: the earliest one still open. */
export async function currentClosePeriod(): Promise<Period | null> {
  const [period] = await db
    .select()
    .from(periods)
    .where(eq(periods.status, 'open'))
    .orderBy(periods.startsOn)
    .limit(1)
  return period ?? null
}

export type { ChecklistItem }
