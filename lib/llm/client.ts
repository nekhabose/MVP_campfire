/**
 * The Claude client.
 *
 * Two things this module is careful about:
 *
 * 1. **The model never returns a number that matters.** Every schema here asks for a
 *    choice, a confidence, and prose. Amounts, totals, and variances are computed in
 *    SQL and passed *in*. Nothing in an agent's `payload` is arithmetic the model did.
 *
 * 2. **Offline mode is a first-class path, not a stub.** With no `ANTHROPIC_API_KEY`,
 *    `isOffline()` is true and each agent falls back to a deterministic rules-based
 *    proposer with an honestly lower confidence. The approval gate, the audit log, the
 *    UI, and the entire test suite behave identically. This is what makes the scoring
 *    harness runnable in CI, and it is why the ledger's safety properties can be
 *    tested without a single token of nondeterminism.
 *
 * API specifics, verified against the current reference — several differ from what is
 * widely written online:
 *
 *   - Adaptive thinking is `thinking: { type: 'adaptive' }`. On Opus 4.8 the
 *     `budget_tokens` form is REMOVED and returns 400. Omitting `thinking` entirely
 *     runs the model *without* thinking, so it is set explicitly.
 *   - `temperature`, `top_p`, `top_k` are removed on Opus 4.8 and return 400.
 *   - Depth is `output_config: { effort }`, default `high`.
 *   - Structured output is `output_config: { format }` via `zodOutputFormat`. The old
 *     top-level `output_format` is deprecated. Use `messages.parse()`.
 *   - Haiku 4.5 supports NEITHER adaptive thinking NOR `effort` — both 400. It gets
 *     structured output and prompt caching only.
 *   - Prompt caching is a prefix match. The minimum cacheable prefix on both Opus 4.8
 *     and Haiku 4.5 is 4096 tokens; a shorter prefix silently does not cache.
 */
import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import type { z } from 'zod'
import type { TokenUsage } from '@/db/schema'
import { structuredDeepSeek } from '@/lib/llm/deepseek'
import { activeProvider, isOffline, modelFor, supportsThinking, CLASSIFY, REASONING } from '@/lib/llm/provider'

export { isOffline, activeProvider, modelFor, providerLabel, REASONING, CLASSIFY } from '@/lib/llm/provider'
export type { ModelRole, Provider } from '@/lib/llm/provider'

/**
 * Roles, not model names. An agent asks for judgment or for volume; which model serves
 * that is the provider's business. See `lib/llm/provider.ts`.
 */
export const OPUS = REASONING
export const HAIKU = CLASSIFY

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

let cached: Anthropic | undefined
function client(): Anthropic {
  if (!cached) cached = new Anthropic()
  return cached
}

export class LlmError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'LlmError'
  }
}

export interface StructuredRequest<TSchema extends z.ZodType> {
  /** A role — `REASONING` or `CLASSIFY` — not a model id. */
  model: import('@/lib/llm/provider').ModelRole
  /**
   * The stable prefix. Chart of accounts, agent instructions, few-shot examples —
   * anything identical across every row in a run. Cached with `cache_control`.
   *
   * Must exceed 4096 tokens to cache at all. If `usage.cacheReadInputTokens` comes
   * back zero across identical runs, something in here is changing per-row.
   */
  cachedSystem: string
  /** The per-row payload. Varies every call, so it sits AFTER the cache breakpoint. */
  user: string
  schema: TSchema
  maxTokens?: number
  /** Opus only. Haiku 4.5 returns 400 for this. */
  effort?: Effort
  /** Opus only. Haiku 4.5 returns 400 for this. */
  thinking?: boolean
}

export interface StructuredResponse<T> {
  value: T
  usage: TokenUsage
}

function extractUsage(usage: Anthropic.Usage | undefined): TokenUsage {
  return {
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
    cacheReadInputTokens: usage?.cache_read_input_tokens ?? 0,
    cacheCreationInputTokens: usage?.cache_creation_input_tokens ?? 0,
  }
}

/**
 * One structured call. The response is validated against `schema` at the tool-call
 * layer, so the model retries on a mismatch rather than handing us a malformed object.
 */
export async function structured<TSchema extends z.ZodType>(
  request: StructuredRequest<TSchema>,
): Promise<StructuredResponse<z.infer<TSchema>>> {
  if (isOffline()) {
    throw new LlmError(
      'structured() called with no provider configured. Agents must check isOffline() and take their deterministic path.',
    )
  }

  const model = modelFor(request.model)

  if (activeProvider() === 'deepseek') {
    try {
      const { value, usage } = await structuredDeepSeek({
        model,
        cachedSystem: request.cachedSystem,
        user: request.user,
        schema: request.schema,
        ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
      })
      return { value, usage }
    } catch (error) {
      throw new LlmError(`DeepSeek call failed: ${(error as Error).message}`, { cause: error })
    }
  }

  const isOpus = supportsThinking(model)

  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: request.maxTokens ?? 4096,
    system: [
      {
        type: 'text',
        text: request.cachedSystem,
        // The breakpoint. Everything before it caches; the user turn after it does not.
        cache_control: { type: 'ephemeral' },
      },
    ],
    messages: [{ role: 'user', content: request.user }],
    output_config: {
      format: zodOutputFormat(request.schema),
      // `effort` is Opus-only. Haiku 4.5 rejects it.
      ...(isOpus && request.effort ? { effort: request.effort } : {}),
    },
    // Adaptive thinking is Opus-only, and must be set explicitly: omitting `thinking`
    // means the model runs without it.
    ...(isOpus && request.thinking !== false ? { thinking: { type: 'adaptive' as const } } : {}),
  }

  let response
  try {
    response = await client().messages.parse(params)
  } catch (error) {
    if (error instanceof Anthropic.APIError) {
      throw new LlmError(`Claude API error ${error.status}: ${error.message}`, { cause: error })
    }
    throw new LlmError(`Claude call failed: ${(error as Error).message}`, { cause: error })
  }

  if (response.stop_reason === 'refusal') {
    throw new LlmError('Claude declined the request')
  }
  if (response.parsed_output == null) {
    throw new LlmError(`Claude returned no parseable output (stop_reason: ${response.stop_reason})`)
  }

  return { value: response.parsed_output as z.infer<TSchema>, usage: extractUsage(response.usage) }
}

/**
 * Pad a cache prefix to clear the 4096-token minimum.
 *
 * A prefix below the minimum silently does not cache — no error, just
 * `cache_creation_input_tokens: 0` and full price on every row. Rather than pretend,
 * this appends the standing accounting policy the agents genuinely should be reasoning
 * against. It is real content that happens to also earn the cache.
 */
export const ACCOUNTING_POLICY = `
# Standing accounting policy — Lantern Data, Inc.

These policies apply to every judgment you make. They are stable across runs.

## Capitalization
Purchases of tangible property with a useful life beyond one year and a unit cost at or
above $2,500 are capitalized to a fixed-asset account, not expensed. This includes
laptops, servers, monitors, and networking hardware. Software licenses are expensed
regardless of amount unless they are perpetual licenses above the threshold. When a
single receipt covers several units, apply the threshold to the aggregate invoice, not
to the per-unit price.

## Cost of revenue versus operating expense
Cost of revenue (the 5000-block) is spend that scales with customers served: cloud
compute, storage, egress, CDN, observability of production systems, payment processing,
and outsourced customer support. Operating expense (the 6000-block) is spend that would
continue if the customer count were flat: internal tooling, salaries of non-support
staff, marketing, rent, insurance, and professional services.

The distinction is about what the spend *serves*, not who the vendor is. The same vendor
can appear in both blocks. A cloud provider hosting production workloads is cost of
revenue; the same provider hosting an internal analytics warehouse is a software
subscription. Read the description, not just the counterparty.

## Payment processing versus bank fees
Amounts charged by a payment processor for accepting customer payments — interchange,
assessment, per-transaction, and true-up adjustments — are payment processing fees, a
cost of revenue. Amounts charged by a depository bank for holding and moving the
company's own money — account maintenance, wire fees, overdraft — are bank fees, an
operating expense. The word "fee" appears in both; it distinguishes nothing.

## Vendor history is evidence, not destiny
A vendor's prior coding is the strongest single signal available, and it is not
sufficient on its own. A landlord that has been coded to rent for five consecutive
months may nonetheless invoice for event catering, which is travel and entertainment. A
cloud provider may invoice for a training course, which is professional development.
Always read the transaction description against the vendor's history. Where the two
disagree, the description governs and the confidence must fall.

## First-time vendors
The first time a counterparty appears in the ledger is exactly when a human should look
at it. There is no history to corroborate the coding, no pattern to appeal to, and the
downside of establishing a wrong pattern compounds across every future transaction from
that vendor. Confidence must reflect this regardless of how obvious the coding appears.

## Materiality
A variance is material when it exceeds both an absolute floor and a relative floor.
Small percentage swings on large accounts and large percentage swings on small accounts
are usually noise. Commentary is owed only where a reader of the financial statements
would change their understanding of the business on learning the explanation.

## Reconciliation
A bank line reconciles to a journal line when the amount matches exactly, the dates are
within a few days of each other, and the counterparty is unambiguous. Where two or more
candidate entries are equally consistent with the bank line, the correct action is to
decline and route to a human. An incorrect reconciliation is materially worse than an
unreconciled line: the unreconciled line is visible and will be worked, while the
incorrect one is invisible and will be relied upon. Declining is a correct answer.

## Anomalies
An anomaly is a transaction a competent controller would want to look at before the
period closes. That is a narrower category than "statistically unusual." A recurring
vendor at four times its trailing mean is an anomaly. A first-of-month payroll run that
is 3% larger than last month's is not, even though it is technically outside the prior
distribution. Seasonality, known one-time events, and business growth are explanations,
not anomalies. Flagging everything unusual is the same as flagging nothing.

## Duplicate invoices
Two invoices are duplicates when they represent the same underlying obligation. Identical
vendor and invoice number is conclusive. Identical vendor, identical amount, and issue
dates within a few days of each other is strong but not conclusive: recurring services
billed on a short cycle, and legitimate re-issues after a correction, both produce this
shape. A duplicate that is paid twice is a cash loss; a legitimate invoice marked
duplicate and never paid is a vendor relationship problem. Both are real costs.

## Confidence
Confidence is your honest estimate of the probability that a competent human reviewer,
given the same evidence, would agree with you. It is not a measure of how well the
evidence fits a pattern, and it is not a score you should inflate to be useful. Nothing
in this system auto-applies below a threshold that has been empirically validated, so an
accurate low confidence costs nothing and a dishonest high one costs a great deal.

## Never compute
Every amount, total, variance, percentage, mean, and standard deviation you are shown was
computed by the database from the general ledger. You must never recompute one, never
adjust one, and never state a figure that did not appear in your input. If a number seems
wrong, say so in your rationale. Do not silently correct it. Your contribution is
judgment and explanation; the ledger's contribution is truth.
`.trim()
