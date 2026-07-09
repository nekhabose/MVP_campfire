/**
 * Flux analyst — on-demand, Opus 4.8, effort `high`.
 *
 * This agent is the clearest statement of the design rule in the whole system.
 *
 * It does NOT receive "here are the transactions, compute the variance." It receives a
 * variance that Postgres already computed — current, prior, delta, percentage — together
 * with the transactions that drive it, also selected by Postgres. It is asked one thing:
 * why.
 *
 * That split eliminates the single most dangerous failure mode of a language model in
 * accounting, which is a confidently wrong total. The model cannot state a wrong total
 * because it is not permitted to produce a total at all. It supplies prose and judgment;
 * the database supplies truth. Commentary is reviewed before it lands in the close package.
 */
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { closeChecklistItems } from '@/db/schema'
import type { SourceRef } from '@/db/schema'
import type { Tx } from '@/db/client'
import {
  DEFAULT_MATERIALITY,
  periodVariances,
  varianceDrivers,
  type DriverLine,
  type Variance,
} from '@/lib/ledger/queries'
import { ACCOUNTING_POLICY, OPUS, isOffline, structured } from '@/lib/llm/client'
import * as Money from '@/lib/money'
import { formatDate, formatMonth, monthRange, priorMonth } from '@/lib/dates'
import type { AgentContext, AgentSpec, ApplyContext, ApplyResult, ProposalDraft } from './types'
import { NEVER_AUTO_APPLY } from './types'

interface FluxInput {
  periodId: string
  periodLabel: string
  priorLabel: string
  variance: Variance
  drivers: DriverLine[]
}

export interface FluxPayload {
  periodId: string
  periodLabel: string
  priorLabel: string
  accountCode: string
  accountName: string
  /** Decimal strings. Never re-derived — carried straight from the SQL that computed them. */
  current: string
  prior: string
  delta: string
  pctChange: number | null
  commentary: string
}

const FluxSchema = z.object({
  commentary: z
    .string()
    .describe(
      'Two to four sentences explaining why this account moved, naming the specific transactions that drive it. ' +
        'Do not restate the variance amount — the reader already sees it. Explain the cause.',
    ),
  confidence: z
    .number()
    .min(0)
    .max(1)
    .describe('How well the driving transactions actually explain the variance. Low if they do not.'),
})

const PREFIX = `You are the flux analysis agent inside a double-entry general ledger. For one account, you
are given the current period's balance, the prior period's balance, the change between them,
and the largest transactions driving the current period — all computed by the database from
the general ledger.

You write the commentary that explains the change. That is your entire job.

${ACCOUNTING_POLICY}

# What good commentary is

It answers "why" for a reader who can already see "how much". A CFO reading the close
package knows professional fees rose $83,300. They want to know it was Series B legal
diligence, that it is non-recurring, and that they should expect the account to return to
its run rate next month.

  - Name the specific transactions and counterparties that account for the movement. If
    two vendors explain most of it, say which two.
  - Say whether the change looks non-recurring, a step-change to a new run rate, or ordinary
    variation. This is the single most useful sentence you can write.
  - Where the driving transactions do not add up to the variance, say so plainly. Partial
    explanation honestly labelled beats complete explanation invented. Lower your confidence.
  - Do not restate the numbers. They are printed directly above your commentary. Repeating
    them wastes the reader's attention and risks introducing a figure that differs from the
    ledger by a transcription error.

# What you must never do

Never compute, adjust, restate, or invent a figure. Every amount you were given came from
the ledger. If the driving transactions appear inconsistent with the variance, say that in
your commentary and lower your confidence. Do not silently reconcile it.

# Output

Commentary, and an honest confidence that the drivers you were shown actually explain the
movement.`

function userTurn(input: FluxInput): string {
  const { variance: v } = input

  const drivers = input.drivers.length
    ? input.drivers
        .map(
          (d) =>
            `  ${formatDate(d.entryDate)}  ${Money.format(d.amount).padStart(14)}  ${d.memo}` +
            (d.counterparty ? ` (${d.counterparty})` : ''),
        )
        .join('\n')
    : '  (no individual transactions above the reporting threshold)'

  return `Account ${v.code} — ${v.name}

  ${formatMonth(input.periodLabel)}:  ${Money.format(v.current)}
  ${formatMonth(input.priorLabel)}:  ${Money.format(v.prior)}
  Change:          ${Money.format(v.delta, { signed: true })}  (${Money.formatPct(v.pctChange)})

Largest transactions in ${formatMonth(input.periodLabel)} for this account:
${drivers}`
}

/**
 * The deterministic stand-in. It genuinely does the analysis SQL can do — which vendors
 * account for what share of the movement — and stops exactly where judgment begins,
 * saying so. It does not pretend to know whether the change is non-recurring.
 */
function offlineCommentary(input: FluxInput): { commentary: string; confidence: number } {
  const { variance: v } = input
  const direction = Money.isPositive(v.delta) ? 'increased' : 'decreased'

  if (input.drivers.length === 0) {
    return {
      commentary:
        `${v.name} ${direction} against ${formatMonth(input.priorLabel)}, but no individual transaction in ` +
        `${formatMonth(input.periodLabel)} is large enough to explain the movement. The change is diffuse across ` +
        `many small entries, or it originates in a prior-period accrual. A human should look at the account activity directly.`,
      confidence: 0.35,
    }
  }

  const total = Money.sum(input.drivers.map((d) => Money.abs(d.amount)))
  const top = input.drivers.slice(0, 3)
  const covered = Money.sum(top.map((d) => Money.abs(d.amount)))
  const share = Money.isZero(total) ? 0 : Money.ratio(covered, Money.abs(v.delta))

  const named = top
    .map((d) => `${d.counterparty ?? d.memo} (${Money.format(Money.abs(d.amount))})`)
    .join(', ')

  const explains =
    share >= 0.8
      ? `These account for most of the movement.`
      : share >= 0.4
        ? `These account for roughly ${(share * 100).toFixed(0)}% of the movement; the remainder is spread across smaller entries.`
        : `Together these explain less than half the movement, so the change is not attributable to a small number of transactions. A human should review the full account activity.`

  return {
    commentary:
      `${v.name} ${direction} against ${formatMonth(input.priorLabel)}. The largest entries in ` +
      `${formatMonth(input.periodLabel)} are ${named}. ${explains} ` +
      `Whether this movement is non-recurring or a new run rate is a judgment the offline rules engine cannot make; ` +
      `a reviewer should confirm before this commentary enters the close package.`,
    confidence: share >= 0.8 ? 0.6 : 0.4,
  }
}

export const fluxAnalyst: AgentSpec<FluxInput, FluxPayload> = {
  name: 'flux-analyst',
  title: 'Flux analyst',
  description:
    'Writes commentary explaining each material period-over-period variance, sourced to the transactions that drive it.',
  kind: 'on_demand',
  proposalKind: 'flux_commentary',
  model: OPUS,

  // Commentary is reviewed before it lands in the close package. Nothing about a
  // narrative is verifiable enough to auto-apply.
  autoApplyAbove: NEVER_AUTO_APPLY,

  async gather(ctx: AgentContext): Promise<FluxInput[]> {
    if (!ctx.periodId) throw new Error('flux-analyst requires a period')

    const { rows } = await ctx.db.execute<{ label: string }>(
      sql`SELECT label FROM periods WHERE id = ${ctx.periodId}`,
    )
    const label = rows[0]?.label
    if (!label) throw new Error(`period ${ctx.periodId} does not exist`)

    const prior = priorMonth(label)
    const variances = await periodVariances(ctx.db, monthRange(label), monthRange(prior), DEFAULT_MATERIALITY)
    const material = variances.filter((v) => v.material)

    const inputs: FluxInput[] = []
    for (const variance of material) {
      inputs.push({
        periodId: ctx.periodId,
        periodLabel: label,
        priorLabel: prior,
        variance,
        drivers: await varianceDrivers(ctx.db, variance.code, monthRange(label)),
      })
    }
    return inputs
  },

  label: (input) => `${input.variance.code} ${input.variance.name}`,
  subjectKey: (input) => `flux:${input.periodId}:${input.variance.code}`,

  async propose(input: FluxInput): Promise<ProposalDraft<FluxPayload> | null> {
    let result: { commentary: string; confidence: number }
    let usage

    if (isOffline()) {
      result = offlineCommentary(input)
    } else {
      const response = await structured({
        model: OPUS,
        cachedSystem: PREFIX,
        user: userTurn(input),
        schema: FluxSchema,
        maxTokens: 4096,
        effort: 'high',
      })
      result = response.value
      usage = response.usage
    }

    const { variance: v } = input

    const sourceRefs: SourceRef[] = input.drivers.slice(0, 6).map((d) => ({
      table: 'journal_entries' as const,
      id: d.entryId,
      label: `${formatDate(d.entryDate)} · ${d.memo} · ${Money.format(d.amount)}`,
    }))

    return {
      subjectKey: `flux:${input.periodId}:${v.code}`,
      confidence: result.confidence,
      rationale: result.commentary,
      payload: {
        periodId: input.periodId,
        periodLabel: input.periodLabel,
        priorLabel: input.priorLabel,
        accountCode: v.code,
        accountName: v.name,
        // Carried through verbatim. Not re-derived anywhere downstream.
        current: Money.toDecimal(v.current),
        prior: Money.toDecimal(v.prior),
        delta: Money.toDecimal(v.delta),
        pctChange: v.pctChange,
        commentary: result.commentary,
      },
      sourceRefs,
      usage,
    }
  },

  /**
   * Approving commentary posts no journal entry. The approved proposal *is* the close
   * package: `app/close` reads flux_commentary proposals with status approved. That is
   * why there is no separate commentary table — the proposal already carries the text,
   * the confidence, the source refs, and who approved it.
   */
  async apply(payload: FluxPayload, tx: Tx, _ctx: ApplyContext): Promise<ApplyResult> {
    const { rows } = await tx.execute<{ remaining: string }>(sql`
      SELECT COUNT(*) AS remaining
      FROM proposals
      WHERE kind = 'flux_commentary'
        AND status = 'pending'
        AND payload->>'periodId' = ${payload.periodId}
    `)

    // This proposal is being approved inside this transaction, so it still counts as pending.
    if (Number(rows[0]?.remaining ?? 0) <= 1) {
      await tx
        .update(closeChecklistItems)
        .set({ status: 'complete', updatedAt: new Date() })
        .where(
          sql`${closeChecklistItems.periodId} = ${payload.periodId} AND ${closeChecklistItems.stepKey} = 'flux_analysis'`,
        )
    }

    return {
      entryId: null,
      summary: `Accepted flux commentary for ${payload.accountCode} ${payload.accountName} (${payload.periodLabel})`,
    }
  },
}
