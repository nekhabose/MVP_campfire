/**
 * The monthly close checklist.
 *
 * Steps are declared once and instantiated per period. A step with an `agent` is an
 * agent run; a step without one is a human task. This is the on-demand half of the
 * continuous/on-demand split: these agents run because a person started the close,
 * not because a timer fired.
 */
import type { ChecklistStatus } from '@/db/schema'

export interface CloseStep {
  key: string
  title: string
  detail: string
  /** Matches an entry in the agent registry, or null for a manual step. */
  agent: string | null
}

export const CLOSE_STEPS: readonly CloseStep[] = [
  {
    key: 'reconcile_bank',
    title: 'Reconcile bank transactions',
    detail: 'Every bank line for the period is matched to a journal entry or categorized into an account.',
    agent: null,
  },
  {
    key: 'clear_duplicates',
    title: 'Clear duplicate invoices',
    detail: 'Suspected duplicate vendor invoices are reviewed and resolved before accruals are booked.',
    agent: 'duplicate-detector',
  },
  {
    key: 'review_anomalies',
    title: 'Review flagged anomalies',
    detail: 'Transactions outside their trailing-twelve-month distribution are explained or accepted.',
    agent: 'anomaly-detector',
  },
  {
    key: 'flux_analysis',
    title: 'Period-over-period flux analysis',
    detail: 'Every material variance against the prior period carries written commentary sourced to transactions.',
    agent: 'flux-analyst',
  },
  {
    key: 'trial_balance',
    title: 'Verify the trial balance',
    detail: 'Total debits equal total credits, and the balance sheet balances.',
    agent: null,
  },
  {
    key: 'lock_period',
    title: 'Lock the period',
    detail: 'The period is closed. No further entries may be posted, changed, or removed.',
    agent: null,
  },
] as const

export const CLOSE_STEP_KEYS = CLOSE_STEPS.map((s) => s.key)

/** A period may only be locked once every prior step is complete or explicitly skipped. */
export function canLockPeriod(items: { stepKey: string; status: ChecklistStatus }[]): boolean {
  return items
    .filter((i) => i.stepKey !== 'lock_period')
    .every((i) => i.status === 'complete' || i.status === 'skipped')
}

export function closeProgress(items: { status: ChecklistStatus }[]): number {
  if (items.length === 0) return 0
  const done = items.filter((i) => i.status === 'complete' || i.status === 'skipped').length
  return done / items.length
}
