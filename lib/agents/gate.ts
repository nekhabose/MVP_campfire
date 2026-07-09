/**
 * The approval gate.
 *
 * Nothing mutates the ledger except through this file. A proposal is approved,
 * rejected, or auto-applied; each path takes a row lock, runs inside one transaction,
 * and writes an audit row that commits with the change it describes.
 *
 * If `apply` throws, the transaction rolls back and the proposal stays pending. There
 * is no state in which the ledger moved but the proposal did not, or the reverse: the
 * database's deferred trigger rejects an agent-sourced entry at COMMIT unless an
 * approved proposal points at it.
 */
import { and, eq, sql } from 'drizzle-orm'
import { db, type Tx } from '@/db/client'
import { proposals, type Proposal } from '@/db/schema'
import { AUDIT_ACTIONS, record } from '@/lib/audit'
import { getAgent } from '@/lib/agents/registry'
import type { ApplyResult } from '@/lib/agents/types'

export class GateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GateError'
  }
}

export interface Decision {
  actor: string
  actorType: 'human' | 'agent'
  note?: string
}

export interface DecisionResult {
  proposal: Proposal
  applied: ApplyResult | null
}

/**
 * Lock a proposal and assert it is still pending.
 *
 * `FOR UPDATE` is not decoration. Two reviewers clicking Approve at the same moment,
 * or a cron auto-applying while a human rejects, would otherwise both read `pending`
 * and both run `apply`.
 */
async function lockPending(tx: Tx, proposalId: string): Promise<Proposal> {
  const { rows } = await tx.execute<Proposal>(
    sql`SELECT * FROM proposals WHERE id = ${proposalId} FOR UPDATE`,
  )
  const row = rows[0]
  if (!row) throw new GateError(`proposal ${proposalId} does not exist`)

  // node-postgres hands back snake_case from a raw query; re-read through Drizzle for
  // the camelCase shape the rest of the code expects.
  const [proposal] = await tx.select().from(proposals).where(eq(proposals.id, proposalId)).limit(1)
  if (!proposal) throw new GateError(`proposal ${proposalId} does not exist`)

  if (proposal.status !== 'pending') {
    throw new GateError(`proposal ${proposalId} is already ${proposal.status}; decisions are final`)
  }
  return proposal
}

/**
 * Run the agent's `apply` and mark the proposal decided. Shared by the human-approval
 * and auto-apply paths, which differ only in who is credited and which status lands.
 */
async function applyAndSettle(
  tx: Tx,
  proposal: Proposal,
  decision: Decision,
  status: 'approved' | 'auto_applied',
): Promise<DecisionResult> {
  const spec = getAgent(proposal.agent)

  const result = await spec.apply(proposal.payload, tx, {
    proposalId: proposal.id,
    actor: decision.actor,
    actorType: decision.actorType,
    runId: proposal.runId,
  })

  // The entry is linked before COMMIT, which is exactly what the deferred trigger on
  // `journal_entries` checks for when `source = 'agent'`.
  const [updated] = await tx
    .update(proposals)
    .set({
      status,
      decidedBy: decision.actor,
      decidedAt: new Date(),
      decisionNote: decision.note ?? null,
      appliedEntryId: result.entryId ?? null,
    })
    .where(and(eq(proposals.id, proposal.id), eq(proposals.status, 'pending')))
    .returning()

  if (!updated) throw new GateError(`proposal ${proposal.id} changed status mid-decision`)

  // Every change to the ledger emits the same event, whoever caused it. The audit page
  // reads this one action to answer "what moved, and why".
  if (result.entryId) {
    await record(tx, {
      actorType: decision.actorType,
      actor: decision.actor,
      action: AUDIT_ACTIONS.ENTRY_POSTED,
      proposalId: proposal.id,
      entryId: result.entryId,
      runId: proposal.runId,
      detail: { agent: proposal.agent, kind: proposal.kind, summary: result.summary },
    })
  }

  await record(tx, {
    actorType: decision.actorType,
    actor: decision.actor,
    action: status === 'approved' ? AUDIT_ACTIONS.PROPOSAL_APPROVED : AUDIT_ACTIONS.PROPOSAL_AUTO_APPLIED,
    proposalId: proposal.id,
    entryId: result.entryId ?? null,
    runId: proposal.runId,
    detail: {
      agent: proposal.agent,
      kind: proposal.kind,
      confidence: proposal.confidence,
      summary: result.summary,
      sourceRefs: proposal.sourceRefs,
      note: decision.note ?? null,
    },
  })

  return { proposal: updated, applied: result }
}

/** A human approves. The agent's `apply` runs; the ledger moves. */
export async function approveProposal(proposalId: string, decision: Decision): Promise<DecisionResult> {
  return db.transaction(async (tx) => {
    const proposal = await lockPending(tx, proposalId)
    return applyAndSettle(tx, proposal, decision, 'approved')
  })
}

/**
 * Auto-apply, inside the caller's transaction so the run and the posting commit
 * together. Only the runner calls this, and only when the confidence clears the
 * agent's threshold and the draft did not veto it.
 */
export async function autoApplyProposal(
  tx: Tx,
  proposalId: string,
  agentName: string,
): Promise<DecisionResult> {
  const proposal = await lockPending(tx, proposalId)
  return applyAndSettle(tx, proposal, { actor: agentName, actorType: 'agent' }, 'auto_applied')
}

/** A human rejects. Nothing is applied. The rejection is permanent and audited. */
export async function rejectProposal(proposalId: string, decision: Decision): Promise<DecisionResult> {
  return db.transaction(async (tx) => {
    const proposal = await lockPending(tx, proposalId)

    const [updated] = await tx
      .update(proposals)
      .set({
        status: 'rejected',
        decidedBy: decision.actor,
        decidedAt: new Date(),
        decisionNote: decision.note ?? null,
      })
      .where(and(eq(proposals.id, proposalId), eq(proposals.status, 'pending')))
      .returning()

    if (!updated) throw new GateError(`proposal ${proposalId} changed status mid-decision`)

    await record(tx, {
      actorType: decision.actorType,
      actor: decision.actor,
      action: AUDIT_ACTIONS.PROPOSAL_REJECTED,
      proposalId,
      runId: proposal.runId,
      detail: {
        agent: proposal.agent,
        kind: proposal.kind,
        confidence: proposal.confidence,
        note: decision.note ?? null,
        sourceRefs: proposal.sourceRefs,
      },
    })

    return { proposal: updated, applied: null }
  })
}

/** Approve or reject many at once. Each decision is its own transaction: one bad apply does not sink the batch. */
export async function decideMany(
  proposalIds: string[],
  action: 'approve' | 'reject',
  decision: Decision,
): Promise<{ ok: string[]; failed: { id: string; error: string }[] }> {
  const ok: string[] = []
  const failed: { id: string; error: string }[] = []

  for (const id of proposalIds) {
    try {
      await (action === 'approve' ? approveProposal(id, decision) : rejectProposal(id, decision))
      ok.push(id)
    } catch (error) {
      failed.push({ id, error: (error as Error).message })
    }
  }

  return { ok, failed }
}
