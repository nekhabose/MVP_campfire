/**
 * Categorizer — continuous, Haiku 4.5.
 *
 * The only agent that sees every row, which makes it the only agent where cost per row
 * is the design constraint. The chart of accounts, the standing accounting policy, and
 * the few-shot examples sit in a stable prefix marked `cache_control`; only the
 * transaction varies. Verify with `usage.cacheReadInputTokens` — if it is zero across
 * identical runs, something in the prefix is changing.
 *
 * Haiku 4.5 supports neither adaptive thinking nor `output_config.effort` — both return
 * a 400. It gets structured output and prompt caching, which is all this task needs.
 *
 * Auto-apply, once earned, is gated twice: on confidence, and on the vendor having
 * three or more prior transactions all coded to the same account. The first time you
 * see a vendor is exactly when you should ask a human — a wrong coding established on
 * the first sighting compounds across every future transaction from that vendor.
 */
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { bankTransactions } from '@/db/schema'
import type { SourceRef } from '@/db/schema'
import type { Tx } from '@/db/client'
import { CATEGORIZABLE_CODES, CHART_OF_ACCOUNTS, OPERATING_CASH_CODE, accountDef } from '@/lib/ledger/chart'
import { vendorCodingHistory, type VendorCodingHistory } from '@/lib/ledger/queries'
import { postEntry } from '@/lib/ledger/post'
import { ACCOUNTING_POLICY, HAIKU, isOffline, structured } from '@/lib/llm/client'
import { candidateCounts } from './matching'
import * as Money from '@/lib/money'
import { formatDate } from '@/lib/dates'
import type { AgentContext, AgentSpec, ApplyContext, ApplyResult, ProposalDraft } from './types'
import { NEVER_AUTO_APPLY } from './types'

/** Prior transactions from the same vendor, all coded alike, before auto-apply is even considered. */
const AUTO_APPLY_MIN_VENDOR_HISTORY = 3

interface CategorizationInput {
  bankTransactionId: string
  externalId: string | null
  postedOn: string
  description: string
  counterparty: string
  /** Signed. Negative means money left the account. */
  amount: Money.Money
  history: VendorCodingHistory
}

interface CategorizationPayload {
  bankTransactionId: string
  accountCode: string
  entryDate: string
  /** Absolute value. Direction is carried by `isOutflow`. */
  amount: string
  isOutflow: boolean
  memo: string
}

const CategorizationSchema = z.object({
  accountCode: z
    .enum(CATEGORIZABLE_CODES as [string, ...string[]])
    .describe('The account code this transaction belongs in.'),
  confidence: z
    .number()
    .min(0)
    .max(1)
    .describe(
      'Probability a competent reviewer given the same evidence would agree. Not a measure of pattern fit.',
    ),
  rationale: z
    .string()
    .describe(
      'Two or three sentences for the reviewer. Name the evidence that decided it, and any evidence that cut the other way.',
    ),
})

/** Built once, byte-identical across every row. This is what earns the cache. */
function cachedPrefix(): string {
  const chart = CHART_OF_ACCOUNTS.filter((a) => CATEGORIZABLE_CODES.includes(a.code))
    .map((a) => `  ${a.code}  ${a.name}${a.description ? ` — ${a.description}` : ''}`)
    .join('\n')

  return `You are the categorization agent inside a double-entry general ledger. You are given one
bank transaction and you choose the account it belongs in. You choose an account and you
report an honest confidence. You never compute an amount and you never post to the ledger:
your output becomes a proposal that a human reviews.

# Accounts you may choose from

${chart}

${ACCOUNTING_POLICY}

# Worked examples

Transaction: "AMAZON WEB SERVICES — CONSOLIDATED BILL", counterparty AWS, $27,652.00 outflow.
Vendor history: 5 prior transactions, all coded 5000.
→ 5000, confidence 0.97. Production cloud infrastructure. Unbroken vendor history agrees.

Transaction: "GOOGLE *CLOUD PLATFORM", counterparty GOOGLE CLOUD, $11,596.00 outflow.
Vendor history: 5 prior transactions, all coded 5000.
→ 5000, confidence 0.95. The vendor name reads like a software subscription and a keyword
rule would code it 6100, but this is production infrastructure. Five prior entries agree.

Transaction: "WEWORK — Q2 COMPANY OFFSITE, CATERING & AV", counterparty WEWORK, $14,350.00 outflow.
Vendor history: 5 prior transactions, all coded 6400.
→ 6500, confidence 0.78. Every prior WeWork charge is rent, and the vendor history points
hard at 6400. The description does not: catering and audio-visual for a company offsite is
travel and entertainment. The description governs. Confidence falls because history dissents.

Transaction: "APPLE STORE R042 — MACBOOK PRO 16 M5 X4", counterparty APPLE, $18,400.00 outflow.
Vendor history: none. First appearance.
→ 1500, confidence 0.60. Four laptops at roughly $4,600 each, and an aggregate far above the
$2,500 capitalization threshold. This is a fixed asset, not an office-supplies expense. But
this vendor has never appeared before, so a human must confirm it regardless.

Transaction: "STRIPE — PROCESSING FEE ADJUSTMENT, MAY TRUE-UP", counterparty STRIPE, $2,140.00 outflow.
Vendor history: 5 prior transactions, all coded 5100.
→ 5100, confidence 0.93. The word "fee" pulls toward bank fees (6900). Stripe is the payment
processor, not the depository bank; a true-up of processing fees is cost of revenue.

# Output

Return the account code, your confidence, and your rationale. The rationale is read by an
accountant deciding whether to approve your proposal, so name the evidence.`
}

/** The stable prefix, computed once per process. */
const PREFIX = cachedPrefix()

/** Renders the varying half. Everything here sits after the cache breakpoint. */
function userTurn(input: CategorizationInput): string {
  const direction = Money.isNegative(input.amount) ? 'outflow' : 'inflow'
  const history =
    input.history.totalCoded === 0
      ? 'none. This counterparty has never appeared in the ledger before.'
      : input.history.codings
          .map((c) => `${c.count} prior transaction${c.count === 1 ? '' : 's'} coded ${c.code} (${c.name})`)
          .join('; ')

  return `Transaction: "${input.description}"
Counterparty: ${input.counterparty}
Date: ${formatDate(input.postedOn)}
Amount: ${Money.format(Money.abs(input.amount))} ${direction}

Vendor history: ${history}`
}

// --- Offline path -----------------------------------------------------------

/**
 * The deterministic stand-in used when no API key is configured.
 *
 * It is a genuine rules engine, not a stub: vendor history first, then a description
 * keyword pass with the trap cases encoded as the exceptions they are. It is
 * deliberately less confident than the model, because it is less capable. The scoring
 * harness grades it exactly as it grades Haiku, and a regression in either fails CI.
 */
function offlineCategorize(input: CategorizationInput): { accountCode: string; confidence: number; rationale: string } {
  const description = input.description.toUpperCase()
  const dominant = input.history.codings[0]

  // Exceptions that override vendor history. Each is a case where the description says
  // something the vendor's past does not.
  const overrides: { test: RegExp; code: string; why: string }[] = [
    {
      test: /OFFSITE|CATERING|BANQUET|CONFERENCE TRAVEL/,
      code: '6500',
      why: 'catering and offsite costs are travel and entertainment, whatever the venue vendor normally bills for',
    },
    {
      test: /MACBOOK|LAPTOP|WORKSTATION|MONITOR|SERVER RACK/,
      code: '1500',
      why: 'hardware above the capitalization threshold is a fixed asset, not an expense',
    },
    {
      test: /PROCESSING FEE|INTERCHANGE|PAYOUT FEE/,
      code: '5100',
      why: 'a processor charging for accepting customer payments is cost of revenue, not a bank fee',
    },
  ]

  for (const override of overrides) {
    if (override.test.test(description)) {
      return {
        accountCode: override.code,
        confidence: 0.62,
        rationale:
          `Coded ${override.code} (${accountDef(override.code).name}) because ${override.why}. ` +
          (dominant
            ? `This overrides the vendor's history of ${dominant.count} transaction(s) coded ${dominant.code}. `
            : 'This counterparty has no prior history. ') +
          'Determined by the offline rules engine; a human must confirm.',
      }
    }
  }

  if (dominant && dominant.count >= 2 && input.history.codings.length === 1) {
    return {
      accountCode: dominant.code,
      confidence: 0.85,
      rationale:
        `Every one of ${dominant.count} prior transactions from ${input.counterparty} was coded ` +
        `${dominant.code} (${dominant.name}), and nothing in the description dissents. ` +
        'Determined by the offline rules engine.',
    }
  }

  const keywords: [RegExp, string][] = [
    [/CLOUD|AWS|AMAZON WEB|DATADOG|CDN|CLOUDFLARE|OBSERVABILITY/, '5000'],
    [/STRIPE|PROCESSING/, '5100'],
    [/ZENDESK|SUPPORT SUITE/, '5200'],
    [/PAYROLL RUN|SALAR/, '6000'],
    [/TAX SVCS|EMPLOYER TAXES|BENEFITS/, '6010'],
    [/SLACK|NOTION|LINEAR|GITHUB|ZOOM|FIGMA|SEATS|TEAM PLAN|ISSUE TRACKING/, '6100'],
    [/HUBSPOT|MARKETING HUB/, '6200'],
    [/ADS|SPONSORED|CAMPAIGN/, '6210'],
    [/LLP|LEGAL|AUDIT|TAX LLP|RETAINER|COMPLIANCE/, '6300'],
    [/WEWORK|RENT|SPACE AS A SERVICE/, '6400'],
    [/AIR LINES|HOTEL|LODGING|TRAVEL/, '6500'],
    [/STAPLES|OFFICE SUPPLIES/, '6600'],
    [/INSURANCE/, '6700'],
    [/SERVICE CHARGE|MONTHLY SERVICE|OVERDRAFT|WIRE FEE/, '6900'],
  ]

  for (const [pattern, code] of keywords) {
    if (pattern.test(description)) {
      return {
        accountCode: code,
        confidence: input.history.totalCoded > 0 ? 0.7 : 0.5,
        rationale:
          `Coded ${code} (${accountDef(code).name}) from the transaction description. ` +
          (input.history.totalCoded === 0
            ? 'This counterparty has never appeared before, so there is no history to corroborate it. '
            : '') +
          'Determined by the offline rules engine; a human must confirm.',
      }
    }
  }

  return {
    accountCode: '6600',
    confidence: 0.2,
    rationale:
      'Nothing in the description or the vendor history identifies this transaction. ' +
      'Coded to office supplies as a placeholder with very low confidence. A human must categorize this.',
  }
}

// --- Spec -------------------------------------------------------------------

export const categorizer: AgentSpec<CategorizationInput, CategorizationPayload> = {
  name: 'categorizer',
  title: 'Categorizer',
  description:
    'Chooses the account for an uncategorized bank transaction, weighing the description against the vendor’s coding history.',
  kind: 'continuous',
  proposalKind: 'categorize',
  model: HAIKU,

  // Ships auto-applying nothing. Even at 1.0 the vendor-history veto below still applies.
  autoApplyAbove: NEVER_AUTO_APPLY,

  async gather(ctx: AgentContext): Promise<CategorizationInput[]> {
    const { rows: all } = await ctx.db.execute<{
      id: string
      external_id: string | null
      posted_on: string
      description: string
      counterparty: string
      amount: string
    }>(sql`
      SELECT id, external_id, posted_on, description, counterparty, amount
      FROM bank_transactions
      WHERE status = 'unreconciled'
      ORDER BY posted_on, id
    `)

    // A bank line that could reconcile to an existing journal entry is the matcher's
    // work, not ours. Categorizing it would post the transaction to the ledger a second
    // time. See lib/agents/matching.ts for the partition.
    const candidates = await candidateCounts(ctx.db)
    const rows = all.filter((r) => (candidates.get(r.id) ?? 0) === 0)

    // One history lookup per distinct counterparty, not one per row.
    const counterparties = [...new Set(rows.map((r) => r.counterparty))]
    const histories = new Map<string, VendorCodingHistory>()
    for (const counterparty of counterparties) {
      histories.set(counterparty, await vendorCodingHistory(ctx.db, counterparty))
    }

    return rows.map((r) => ({
      bankTransactionId: r.id,
      externalId: r.external_id,
      postedOn: r.posted_on,
      description: r.description,
      counterparty: r.counterparty,
      amount: Money.fromPg(r.amount),
      history: histories.get(r.counterparty)!,
    }))
  },

  label: (input) => `${input.counterparty} — ${Money.format(Money.abs(input.amount))}`,
  subjectKey: (input) => `bank_txn:${input.bankTransactionId}`,

  async propose(input: CategorizationInput): Promise<ProposalDraft<CategorizationPayload> | null> {
    let result: { accountCode: string; confidence: number; rationale: string }
    let usage

    if (isOffline()) {
      result = offlineCategorize(input)
    } else {
      const response = await structured({
        model: HAIKU,
        cachedSystem: PREFIX,
        user: userTurn(input),
        schema: CategorizationSchema,
        maxTokens: 1024,
      })
      result = response.value
      usage = response.usage
    }

    const isOutflow = Money.isNegative(input.amount)

    // The vendor-history veto. Independent of what the model claimed, and stated in the
    // rationale so a reviewer can see why a high-confidence proposal still stopped here.
    const dominant = input.history.codings[0]
    const historySupports =
      dominant !== undefined &&
      input.history.codings.length === 1 &&
      dominant.count >= AUTO_APPLY_MIN_VENDOR_HISTORY &&
      dominant.code === result.accountCode

    const sourceRefs: SourceRef[] = [
      {
        table: 'bank_transactions',
        id: input.bankTransactionId,
        label: `${formatDate(input.postedOn)} · ${input.description} · ${Money.format(Money.abs(input.amount))}`,
      },
    ]

    const rationale = historySupports
      ? result.rationale
      : `${result.rationale}\n\nAuto-apply is withheld: ${
          input.history.totalCoded === 0
            ? `${input.counterparty} has never appeared in this ledger before.`
            : `${input.counterparty} does not have ${AUTO_APPLY_MIN_VENDOR_HISTORY} or more prior transactions coded consistently to ${result.accountCode}.`
        }`

    return {
      subjectKey: `bank_txn:${input.bankTransactionId}`,
      confidence: result.confidence,
      rationale,
      autoApplyEligible: historySupports,
      payload: {
        bankTransactionId: input.bankTransactionId,
        accountCode: result.accountCode,
        entryDate: input.postedOn,
        amount: Money.toDecimal(Money.abs(input.amount)),
        isOutflow,
        memo: `${input.counterparty} — ${input.description}`,
      },
      sourceRefs,
      usage,
    }
  },

  /**
   * Posts the journal entry and reconciles the bank line against its cash leg.
   *
   * An outflow debits the expense (or asset) and credits cash. An inflow does the
   * reverse. No model involved, and the amount comes from the payload the reviewer saw.
   */
  async apply(payload: CategorizationPayload, tx: Tx, ctx: ApplyContext): Promise<ApplyResult> {
    const amount = Money.fromDecimal(payload.amount)

    const { entryId } = await postEntry(tx, {
      entryDate: payload.entryDate,
      memo: payload.memo,
      source: 'agent',
      postedBy: ctx.actor,
      reference: `PROPOSAL-${ctx.proposalId}`,
      lines: payload.isOutflow
        ? [
            { accountCode: payload.accountCode, debit: amount },
            { accountCode: OPERATING_CASH_CODE, credit: amount },
          ]
        : [
            { accountCode: OPERATING_CASH_CODE, debit: amount },
            { accountCode: payload.accountCode, credit: amount },
          ],
    })

    // Link the bank line to the cash leg of the entry we just posted.
    const { rows } = await tx.execute<{ id: string }>(sql`
      SELECT l.id FROM journal_lines l
      JOIN accounts a ON a.id = l.account_id
      WHERE l.entry_id = ${entryId} AND a.code = ${OPERATING_CASH_CODE}
      LIMIT 1
    `)
    const cashLineId = rows[0]?.id
    if (!cashLineId) throw new Error(`posted entry ${entryId} has no cash line`)

    await tx
      .update(bankTransactions)
      .set({ status: 'categorized', matchedLineId: cashLineId })
      .where(eq(bankTransactions.id, payload.bankTransactionId))

    return {
      entryId,
      summary: `Coded ${payload.memo} to ${payload.accountCode} (${accountDef(payload.accountCode).name}) for ${Money.format(amount)}`,
    }
  },
}
