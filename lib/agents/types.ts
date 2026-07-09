/**
 * The agent contract.
 *
 * Three functions, and the split between them is the whole safety model:
 *
 *   gather   SQL only.   Never calls a model.
 *   propose  Model only. Never touches the ledger.
 *   apply    SQL only.   Never calls a model.
 *
 * Because `propose` cannot write and `apply` cannot think, the only thing a model ever
 * produced is a `payload` and a `rationale` — and both were reviewed against
 * `sourceRefs` before `apply` ran. An auditor can follow that line without trusting
 * anything about the model.
 */
import type { Database, Queryable, Tx } from '@/db/client'
import type { AgentKind, ProposalKind, SourceRef, TokenUsage } from '@/db/schema'
import type { ModelRole } from '@/lib/llm/provider'

export interface AgentContext {
  /** Read-only handle for `gather` and `propose`. */
  db: Database
  runId: string
  /** Set for on-demand agents driven by the close checklist. */
  periodId?: string
  /** Who to attribute the run to in the audit log. */
  actor: string
  /** Emitted as the run progresses. Streamed to the browser over SSE. */
  progress: (event: AgentProgress) => void
}

export type AgentProgress =
  | { type: 'gathered'; count: number }
  | { type: 'considering'; index: number; total: number; label: string }
  | { type: 'proposed'; index: number; confidence: number; summary: string }
  | { type: 'declined'; index: number; reason: string }
  | { type: 'suppressed'; index: number; reason: string }
  | { type: 'auto_applied'; proposalId: string; summary: string }
  | { type: 'done'; proposed: number; considered: number }
  | { type: 'error'; message: string }

/**
 * What an agent produces. Note what is absent: an entry id, a database handle, any way
 * at all to reach the ledger. A proposal is a request, not a change.
 */
export interface ProposalDraft<TPayload> {
  /**
   * Stable identity for the thing being proposed about — usually a row id. Two runs
   * over the same subject produce the same key, so a re-run never re-proposes what a
   * human already decided.
   */
  subjectKey: string
  /** The model's self-reported confidence. NOT a calibrated probability. See `autoApplyAbove`. */
  confidence: number
  /** Plain English, addressed to the reviewer, not to the developer. */
  rationale: string
  payload: TPayload
  /** Everything the reviewer should be able to click through to. */
  sourceRefs: SourceRef[]
  /**
   * A hard veto on auto-apply, independent of confidence. The categorizer sets this
   * false for a vendor it has never seen, no matter how sure it claims to be.
   */
  autoApplyEligible?: boolean
  usage?: TokenUsage
}

export interface ApplyResult {
  /** Set when `apply` posted a journal entry. Linked to the proposal as `applied_entry_id`. */
  entryId?: string | null
  /** One line for the audit log. */
  summary: string
}

export interface AgentSpec<TInput, TPayload> {
  name: string
  title: string
  description: string
  kind: AgentKind
  proposalKind: ProposalKind
  /**
   * The role this agent needs a model for, or `null` for the agents that need none at
   * all. Not a model id: which model serves `reasoning` is the provider's business, and
   * the runner resolves it at run time so `agent_runs.model` records what actually ran.
   */
  model: ModelRole | null

  /**
   * The confidence at or above which a proposal applies without a human.
   *
   * Ships at 1.01 — auto-apply nothing — for every agent. An LLM reporting 0.95 is not
   * right 95% of the time; that number is a token, not a probability. Lower this only
   * after `npm run score` shows measured precision above 99% in the band you are
   * opening up. Earn it.
   */
  autoApplyAbove: number

  /** SQL only. Returns the units of work. */
  gather(ctx: AgentContext): Promise<TInput[]>

  /** How to name this input in the UI and progress stream. */
  label(input: TInput): string

  /** Stable identity for the input, used to suppress re-proposals. */
  subjectKey(input: TInput): string

  /** Model only. Returns `null` to decline — declining is a correct answer. */
  propose(input: TInput, ctx: AgentContext): Promise<ProposalDraft<TPayload> | null>

  /** SQL only, inside the caller's transaction. */
  apply(payload: TPayload, tx: Tx, ctx: ApplyContext): Promise<ApplyResult>
}

export interface ApplyContext {
  proposalId: string
  actor: string
  actorType: 'human' | 'agent'
  runId: string
}

/** Type-erased spec for the registry. Reconstituted by name when a proposal is decided. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyAgentSpec = AgentSpec<any, any>

export interface RunSummary {
  runId: string
  agent: string
  considered: number
  proposed: number
  declined: number
  suppressed: number
  autoApplied: number
  usage: TokenUsage
  status: 'succeeded' | 'failed'
  error?: string
}

/** Never auto-apply. The default for every agent until the numbers say otherwise. */
export const NEVER_AUTO_APPLY = 1.01

export function mergeUsage(a: TokenUsage, b: TokenUsage | undefined): TokenUsage {
  if (!b) return a
  return {
    inputTokens: (a.inputTokens ?? 0) + (b.inputTokens ?? 0),
    outputTokens: (a.outputTokens ?? 0) + (b.outputTokens ?? 0),
    cacheReadInputTokens: (a.cacheReadInputTokens ?? 0) + (b.cacheReadInputTokens ?? 0),
    cacheCreationInputTokens: (a.cacheCreationInputTokens ?? 0) + (b.cacheCreationInputTokens ?? 0),
  }
}

export type { Queryable }
