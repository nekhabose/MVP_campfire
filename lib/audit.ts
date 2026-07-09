/**
 * The audit log.
 *
 * Append-only, enforced by trigger. Every write to the ledger, every proposal, and
 * every human decision passes through here. The table cannot be updated, deleted
 * from, or truncated — the database refuses.
 *
 * `record` takes a `Queryable`, so callers pass the surrounding transaction and the
 * audit row commits or rolls back with the thing it describes. An audit log that can
 * disagree with the ledger is not an audit log.
 */
import { auditLog } from '@/db/schema'
import type { Queryable } from '@/db/client'

/** Verbs are closed. A typo in an action name is a hole in the trail. */
export const AUDIT_ACTIONS = {
  RUN_STARTED: 'agent.run.started',
  RUN_FINISHED: 'agent.run.finished',
  RUN_FAILED: 'agent.run.failed',
  PROPOSAL_CREATED: 'proposal.created',
  PROPOSAL_SUPPRESSED: 'proposal.suppressed',
  PROPOSAL_APPROVED: 'proposal.approved',
  PROPOSAL_REJECTED: 'proposal.rejected',
  PROPOSAL_AUTO_APPLIED: 'proposal.auto_applied',
  PROPOSAL_APPLY_FAILED: 'proposal.apply_failed',
  ENTRY_POSTED: 'ledger.entry.posted',
  PERIOD_CLOSED: 'period.closed',
  PERIOD_REOPENED: 'period.reopened',
  CHECKLIST_ADVANCED: 'close.checklist.advanced',
  ASK_ANSWERED: 'ask.answered',
} as const

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS]

export interface AuditRecord {
  actorType: 'human' | 'agent' | 'system'
  actor: string
  action: AuditAction
  proposalId?: string | null
  entryId?: string | null
  runId?: string | null
  detail?: Record<string, unknown>
}

export async function record(tx: Queryable, entry: AuditRecord): Promise<void> {
  await tx.insert(auditLog).values({
    actorType: entry.actorType,
    actor: entry.actor,
    action: entry.action,
    proposalId: entry.proposalId ?? null,
    entryId: entry.entryId ?? null,
    runId: entry.runId ?? null,
    detail: entry.detail ?? {},
  })
}
