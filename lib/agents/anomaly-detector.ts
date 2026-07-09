/**
 * Anomaly detector — continuous, Opus 4.8.
 *
 * Receives a transaction and the trailing-twelve-month distribution for its counterparty
 * — count, mean, median, standard deviation, min, max, 95th percentile — all computed in
 * SQL. It decides whether a competent controller would want to look at this before the
 * period closes, and says why.
 *
 * That is a narrower question than "is this statistically unusual." A recurring vendor at
 * four times its trailing mean is an anomaly. A payroll run 3% larger than last month's is
 * outside the prior distribution and is not an anomaly. Seasonality, growth, and known
 * one-time events are explanations. An agent that flags everything unusual has flagged
 * nothing.
 *
 * It never auto-applies and never posts. Its only output is a flag and a reason.
 */
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { bankTransactions } from '@/db/schema'
import type { SourceRef } from '@/db/schema'
import type { Tx } from '@/db/client'
import { trailingStats, type TrailingStats } from '@/lib/ledger/queries'
import { ACCOUNTING_POLICY, OPUS, isOffline, structured } from '@/lib/llm/client'
import * as Money from '@/lib/money'
import { formatDate } from '@/lib/dates'
import type { AgentContext, AgentSpec, ApplyContext, ApplyResult, ProposalDraft } from './types'
import { NEVER_AUTO_APPLY } from './types'

/** Transactions below this are not worth a controller's attention regardless of ratio. */
const ATTENTION_FLOOR = Money.fromDecimal('10000')
/** A first-time counterparty at or above this is worth a look on size alone. */
const NEW_VENDOR_FLOOR = Money.fromDecimal('25000')

interface AnomalyInput {
  bankTransactionId: string
  postedOn: string
  description: string
  counterparty: string
  amount: Money.Money
  stats: TrailingStats | null
}

interface AnomalyPayload {
  bankTransactionId: string
  reason: string
}

const AnomalySchema = z.object({
  isAnomaly: z
    .boolean()
    .describe('True only if a competent controller would want to review this before the period closes.'),
  confidence: z.number().min(0).max(1).describe('Probability a reviewer would agree with this judgment.'),
  rationale: z
    .string()
    .describe(
      'Two or three sentences. Cite the trailing statistics you were given. Never compute a new figure.',
    ),
})

const PREFIX = `You are the anomaly detection agent inside a double-entry general ledger. You are given one
bank transaction and the trailing-twelve-month distribution of that counterparty's prior
transactions, already computed by the database. You decide whether a competent controller
would want to look at this transaction before the accounting period closes.

${ACCOUNTING_POLICY}

# What counts

Flag a transaction when a controller reviewing the close would be glad you surfaced it:

  - A recurring vendor at a multiple of its trailing mean, well outside its prior range.
  - A large payment to a counterparty that has never appeared in the ledger before, where
    there is no distribution to compare against and therefore no basis for confidence.
  - A transaction whose description is inconsistent with the vendor's established pattern
    in a way that suggests a miscoding, a wrong payee, or a duplicate payment.

Do not flag:

  - Growth. A vendor whose spend rises steadily month over month is not an anomaly, even
    once the current month exceeds every prior month.
  - Small absolute amounts, however extreme the ratio. A $40 charge at ten times the mean
    is not worth a controller's time.
  - Recurring, contractual, or scheduled payments that land where they always land.
  - Ordinary variation. A standard deviation or two above the mean is what a distribution
    with a standard deviation looks like.

# Output

Every statistic you have was computed from the ledger. Cite them; never derive a new one.
If you flag the transaction, the rationale is what the controller reads before deciding
whether to investigate, so it must state what specifically is off and against what baseline.`

function userTurn(input: AnomalyInput): string {
  const amount = Money.format(Money.abs(input.amount))

  const distribution = input.stats
    ? `Trailing twelve months for ${input.counterparty}, ending the day before this transaction:
  transactions: ${input.stats.sampleSize}
  mean:         ${Money.format(input.stats.mean)}
  median:       ${Money.format(input.stats.median)}
  std dev:      ${Money.format(input.stats.stddev)}
  min:          ${Money.format(input.stats.min)}
  max:          ${Money.format(input.stats.max)}
  95th pct:     ${Money.format(input.stats.p95)}`
    : `Trailing twelve months for ${input.counterparty}: no prior transactions. This counterparty has never appeared in the ledger.`

  return `Transaction
  Date:         ${formatDate(input.postedOn)}
  Description:  ${input.description}
  Counterparty: ${input.counterparty}
  Amount:       ${amount}

${distribution}`
}

/**
 * The deterministic stand-in: an outlier rule with the "don't flag small things" and
 * "don't flag growth" guards written out. Less nuanced than Opus, and honest about it.
 */
function offlineDetect(input: AnomalyInput): { isAnomaly: boolean; confidence: number; rationale: string } {
  const amount = Money.abs(input.amount)

  if (Money.lt(amount, ATTENTION_FLOOR)) {
    return {
      isAnomaly: false,
      confidence: 0.9,
      rationale: `${Money.format(amount)} is below the threshold at which a controller would want to be interrupted, whatever the ratio to prior spend.`,
    }
  }

  if (!input.stats) {
    const large = Money.gte(amount, NEW_VENDOR_FLOOR)
    return {
      isAnomaly: large,
      confidence: large ? 0.8 : 0.7,
      rationale: large
        ? `${Money.format(amount)} paid to ${input.counterparty}, a counterparty that has never appeared in this ledger. There is no trailing distribution to compare against, so there is no basis on which to consider this ordinary. A controller should confirm the payee and the authorization before the period closes.`
        : `${input.counterparty} is a new counterparty, but ${Money.format(amount)} is not large enough to warrant review on size alone.`,
    }
  }

  // A multiple of both the trailing mean and the trailing maximum. Requiring both keeps
  // steady growth — where the current month simply exceeds the last — from tripping it.
  const meanRatio = Money.ratio(amount, input.stats.mean)
  const exceedsMax = Money.gt(amount, input.stats.max)
  const isOutlier = meanRatio >= 2.5 && exceedsMax

  return {
    isAnomaly: isOutlier,
    confidence: isOutlier ? 0.82 : 0.75,
    rationale: isOutlier
      ? `${input.counterparty} billed ${Money.format(amount)}, roughly ${meanRatio.toFixed(1)}× its trailing-twelve-month mean of ${Money.format(input.stats.mean)} across ${input.stats.sampleSize} transactions, and above its trailing maximum of ${Money.format(input.stats.max)}. That is outside the vendor's established range rather than the top of it.`
      : `${Money.format(amount)} sits within ${input.counterparty}'s trailing range (mean ${Money.format(input.stats.mean)}, max ${Money.format(input.stats.max)}, n=${input.stats.sampleSize}). Consistent with this vendor's established pattern.`,
  }
}

export const anomalyDetector: AgentSpec<AnomalyInput, AnomalyPayload> = {
  name: 'anomaly-detector',
  title: 'Anomaly detector',
  description:
    'Flags transactions a controller should look at before close, judged against the counterparty’s trailing-twelve-month distribution.',
  kind: 'continuous',
  proposalKind: 'anomaly',
  model: OPUS,

  // Its only output is a flag, and even a flag is a claim on someone's attention.
  autoApplyAbove: NEVER_AUTO_APPLY,

  /**
   * Exactly one period's transactions, never more.
   *
   * Run from the close checklist, that is the period being closed. Run from the cron,
   * it is the latest open period — the live month. Scanning every open period at once
   * would re-flag a prior month that is already in close and whose unusual items are
   * being explained by the flux analyst right now. An anomaly queue that refills with
   * last month's known events is a queue people stop reading.
   */
  async gather(ctx: AgentContext): Promise<AnomalyInput[]> {
    const { rows } = await ctx.db.execute<{
      id: string
      posted_on: string
      description: string
      counterparty: string
      amount: string
    }>(sql`
      WITH target AS (
        SELECT id, starts_on, ends_on FROM periods
        WHERE CASE WHEN ${ctx.periodId ?? null}::uuid IS NULL
                THEN status <> 'closed'
                ELSE id = ${ctx.periodId ?? null}::uuid
              END
        ORDER BY starts_on DESC
        LIMIT 1
      )
      SELECT bt.id, bt.posted_on, bt.description, bt.counterparty, bt.amount
      FROM bank_transactions bt
      JOIN target t ON bt.posted_on BETWEEN t.starts_on AND t.ends_on
      WHERE bt.flagged = false AND bt.amount < 0
      ORDER BY bt.posted_on DESC, bt.id
      LIMIT 500
    `)

    const inputs: AnomalyInput[] = []
    for (const row of rows) {
      inputs.push({
        bankTransactionId: row.id,
        postedOn: row.posted_on,
        description: row.description,
        counterparty: row.counterparty,
        amount: Money.fromPg(row.amount),
        stats: await trailingStats(ctx.db, row.counterparty, row.posted_on),
      })
    }
    return inputs
  },

  label: (input) => `${input.counterparty} — ${Money.format(Money.abs(input.amount))}`,
  subjectKey: (input) => `bank_txn:${input.bankTransactionId}`,

  async propose(input: AnomalyInput): Promise<ProposalDraft<AnomalyPayload> | null> {
    let result: { isAnomaly: boolean; confidence: number; rationale: string }
    let usage

    if (isOffline()) {
      result = offlineDetect(input)
    } else {
      const response = await structured({
        model: OPUS,
        cachedSystem: PREFIX,
        user: userTurn(input),
        schema: AnomalySchema,
        maxTokens: 2048,
        effort: 'medium',
      })
      result = response.value
      usage = response.usage
    }

    // Judging a transaction ordinary produces no proposal. A review queue full of
    // "this looks fine" is a review queue nobody reads.
    if (!result.isAnomaly) return null

    const sourceRefs: SourceRef[] = [
      {
        table: 'bank_transactions',
        id: input.bankTransactionId,
        label: `${formatDate(input.postedOn)} · ${input.description} · ${Money.format(Money.abs(input.amount))}`,
      },
    ]

    return {
      subjectKey: `bank_txn:${input.bankTransactionId}`,
      confidence: result.confidence,
      rationale: result.rationale,
      payload: { bankTransactionId: input.bankTransactionId, reason: result.rationale },
      sourceRefs,
      usage,
    }
  },

  /** Flagging changes no balance. It changes what a human looks at. */
  async apply(payload: AnomalyPayload, tx: Tx, _ctx: ApplyContext): Promise<ApplyResult> {
    const [updated] = await tx
      .update(bankTransactions)
      .set({ flagged: true, flagReason: payload.reason })
      .where(eq(bankTransactions.id, payload.bankTransactionId))
      .returning({ counterparty: bankTransactions.counterparty })

    if (!updated) throw new Error(`bank transaction ${payload.bankTransactionId} no longer exists`)

    return { entryId: null, summary: `Flagged ${updated.counterparty} transaction for review` }
  },
}
