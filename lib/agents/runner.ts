/**
 * The agent runner.
 *
 * Generic over every agent, because every agent is the same three-step shape. The
 * runner owns the run row, the suppression rule, the confidence gate, the audit trail,
 * and the transaction boundaries. An agent module owns only its domain logic.
 *
 * Failure containment: one input's `propose` throwing does not fail the run. It is
 * recorded and the runner moves on. A run that dies on the fourth of two hundred bank
 * lines is worse than useless.
 */
import { and, eq, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { agentRuns, proposals } from '@/db/schema'
import type { TokenUsage } from '@/db/schema'
import { AUDIT_ACTIONS, record } from '@/lib/audit'
import { activeProvider, isOffline, modelFor } from '@/lib/llm/provider'
import { autoApplyProposal } from '@/lib/agents/gate'
import {
  mergeUsage,
  type AgentContext,
  type AgentProgress,
  type AnyAgentSpec,
  type RunSummary,
} from '@/lib/agents/types'

export interface RunOptions {
  periodId?: string
  actor?: string
  onProgress?: (event: AgentProgress) => void
  /** Cap the units of work. Used by the cron to bound a single tick. */
  limit?: number
}

/**
 * Has this agent already decided about this subject?
 *
 * Any prior proposal counts, including a rejected one. A human saying "no" to a match
 * is a decision, and a continuous agent waking up fifteen minutes later to propose the
 * very same match again is how a review queue becomes something people stop reading.
 */
async function alreadyDecided(agent: string, subjectKey: string): Promise<boolean> {
  const [existing] = await db
    .select({ id: proposals.id })
    .from(proposals)
    .where(and(eq(proposals.agent, agent), eq(proposals.subjectKey, subjectKey)))
    .limit(1)
  return existing !== undefined
}

export async function runAgent(spec: AnyAgentSpec, options: RunOptions = {}): Promise<RunSummary> {
  const actor = options.actor ?? spec.name
  const emit = options.onProgress ?? (() => {})

  /*
   * Record what actually ran, not what the agent asked for. `spec.model` is a role; the
   * provider decides which model serves it. Offline, no model ran at all, and the run row
   * says so rather than naming one that was never called.
   */
  const model = spec.model === null || isOffline() ? null : modelFor(spec.model)

  const [run] = await db
    .insert(agentRuns)
    .values({
      agent: spec.name,
      kind: spec.kind,
      periodId: options.periodId ?? null,
      model,
      status: 'running',
    })
    .returning({ id: agentRuns.id })

  const runId = run!.id
  await record(db, {
    actorType: 'agent',
    actor: spec.name,
    action: AUDIT_ACTIONS.RUN_STARTED,
    runId,
    detail: {
      kind: spec.kind,
      role: spec.model,
      model,
      provider: activeProvider(),
      periodId: options.periodId ?? null,
    },
  })

  const summary: RunSummary = {
    runId,
    agent: spec.name,
    considered: 0,
    proposed: 0,
    declined: 0,
    suppressed: 0,
    autoApplied: 0,
    usage: {},
    status: 'succeeded',
  }

  const ctx: AgentContext = { db, runId, periodId: options.periodId, actor, progress: emit }

  try {
    let inputs = await spec.gather(ctx)
    if (options.limit !== undefined) inputs = inputs.slice(0, options.limit)
    emit({ type: 'gathered', count: inputs.length })

    for (const [index, input] of inputs.entries()) {
      const label = spec.label(input)
      const subjectKey = spec.subjectKey(input)
      emit({ type: 'considering', index, total: inputs.length, label })

      if (await alreadyDecided(spec.name, subjectKey)) {
        summary.suppressed++
        emit({ type: 'suppressed', index, reason: 'already decided' })
        continue
      }

      summary.considered++

      let draft
      try {
        draft = await spec.propose(input, ctx)
      } catch (error) {
        // One bad input does not fail the run.
        summary.declined++
        emit({ type: 'error', message: `${label}: ${(error as Error).message}` })
        continue
      }

      if (!draft) {
        summary.declined++
        emit({ type: 'declined', index, reason: 'agent declined' })
        continue
      }

      summary.usage = mergeUsage(summary.usage, draft.usage)

      if (draft.confidence < 0 || draft.confidence > 1) {
        throw new Error(`${spec.name} returned a confidence outside [0,1]: ${draft.confidence}`)
      }

      const eligible = draft.autoApplyEligible !== false && draft.confidence >= spec.autoApplyAbove

      await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(proposals)
          .values({
            runId,
            agent: spec.name,
            kind: spec.proposalKind,
            confidence: draft.confidence.toFixed(2),
            rationale: draft.rationale,
            payload: draft.payload,
            sourceRefs: draft.sourceRefs,
            subjectKey: draft.subjectKey,
          })
          .returning({ id: proposals.id })

        const proposalId = created!.id

        await record(tx, {
          actorType: 'agent',
          actor: spec.name,
          action: AUDIT_ACTIONS.PROPOSAL_CREATED,
          proposalId,
          runId,
          detail: {
            kind: spec.proposalKind,
            confidence: draft.confidence,
            subjectKey: draft.subjectKey,
            sourceRefs: draft.sourceRefs,
            autoApplyThreshold: spec.autoApplyAbove,
            autoApplyEligible: eligible,
          },
        })

        summary.proposed++
        emit({ type: 'proposed', index, confidence: draft.confidence, summary: draft.rationale })

        if (eligible) {
          const result = await autoApplyProposal(tx, proposalId, spec.name)
          summary.autoApplied++
          emit({ type: 'auto_applied', proposalId, summary: result.applied?.summary ?? '' })
        }
      })
    }

    await db
      .update(agentRuns)
      .set({
        status: 'succeeded',
        finishedAt: new Date(),
        tokenUsage: summary.usage,
        considered: summary.considered,
        proposed: summary.proposed,
      })
      .where(eq(agentRuns.id, runId))

    await record(db, {
      actorType: 'agent',
      actor: spec.name,
      action: AUDIT_ACTIONS.RUN_FINISHED,
      runId,
      detail: {
        considered: summary.considered,
        proposed: summary.proposed,
        declined: summary.declined,
        suppressed: summary.suppressed,
        autoApplied: summary.autoApplied,
        usage: summary.usage as Record<string, unknown>,
      },
    })

    emit({ type: 'done', proposed: summary.proposed, considered: summary.considered })
    return summary
  } catch (error) {
    const message = (error as Error).message
    summary.status = 'failed'
    summary.error = message

    await db
      .update(agentRuns)
      .set({ status: 'failed', finishedAt: new Date(), error: message, tokenUsage: summary.usage })
      .where(eq(agentRuns.id, runId))

    await record(db, {
      actorType: 'agent',
      actor: spec.name,
      action: AUDIT_ACTIONS.RUN_FAILED,
      runId,
      detail: { error: message },
    })

    emit({ type: 'error', message })
    return summary
  }
}

/** Aggregate token spend for an agent, for the run history view. */
export async function agentUsageTotals(agent: string): Promise<TokenUsage & { runs: number }> {
  const { rows } = await db.execute<{
    runs: string
    input_tokens: string
    output_tokens: string
    cache_read: string
    cache_creation: string
  }>(sql`
    SELECT
      COUNT(*)                                                       AS runs,
      COALESCE(SUM((token_usage->>'inputTokens')::bigint), 0)        AS input_tokens,
      COALESCE(SUM((token_usage->>'outputTokens')::bigint), 0)       AS output_tokens,
      COALESCE(SUM((token_usage->>'cacheReadInputTokens')::bigint), 0)     AS cache_read,
      COALESCE(SUM((token_usage->>'cacheCreationInputTokens')::bigint), 0) AS cache_creation
    FROM agent_runs WHERE agent = ${agent}
  `)

  const row = rows[0]
  return {
    runs: Number(row?.runs ?? 0),
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
    cacheReadInputTokens: Number(row?.cache_read ?? 0),
    cacheCreationInputTokens: Number(row?.cache_creation ?? 0),
  }
}
