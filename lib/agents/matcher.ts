/**
 * Matcher — continuous, Opus 4.8.
 *
 * Given an unmatched bank transaction and the candidate journal lines that SQL already
 * pre-filtered by exact amount, correct side of cash, and a three-day date window,
 * choose the match or decline.
 *
 * Two rules make this agent trustworthy rather than merely useful:
 *
 * 1. **The MVP handles one-to-one.** Many-to-one — one deposit covering five invoices —
 *    is the real world and is combinatorial. It is out of scope, and the agent declines
 *    rather than guessing at it.
 *
 * 2. **Declining is a correct answer.** When two candidates are equally consistent with
 *    the bank line, there is no evidence favoring either. An unreconciled line is
 *    visible and will be worked. An incorrectly reconciled line is invisible and will be
 *    relied upon. The second failure is strictly worse, and the agent is scored on
 *    declining correctly, not just on matching correctly.
 */
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { bankTransactions } from '@/db/schema'
import type { SourceRef } from '@/db/schema'
import type { Tx } from '@/db/client'
import { ACCOUNTING_POLICY, OPUS, isOffline, structured } from '@/lib/llm/client'
import * as Money from '@/lib/money'
import { formatDate } from '@/lib/dates'
import { candidateLines, type CandidateLine } from './matching'
import type { AgentContext, AgentSpec, ApplyContext, ApplyResult, ProposalDraft } from './types'
import { NEVER_AUTO_APPLY } from './types'

interface MatchInput {
  bankTransactionId: string
  postedOn: string
  description: string
  counterparty: string
  amount: Money.Money
  candidates: CandidateLine[]
}

interface MatchPayload {
  bankTransactionId: string
  journalLineId: string
}

const MatchSchema = z.object({
  /**
   * The 1-based index into the candidate list, or 0 to decline. An index rather than an
   * id, so the model cannot invent an identifier that was never offered to it.
   */
  choice: z
    .number()
    .int()
    .min(0)
    .describe('The 1-based number of the candidate that matches, or 0 to decline.'),
  confidence: z.number().min(0).max(1).describe('Probability a reviewer would agree with this choice.'),
  rationale: z
    .string()
    .describe('Two or three sentences naming the evidence. If declining, say precisely what is ambiguous.'),
})

const PREFIX = `You are the reconciliation agent inside a double-entry general ledger. You are given one
bank transaction and a short list of candidate journal lines that the database has already
filtered to exactly matching amounts on the correct side of cash, within three days of the
bank line's date. You choose one candidate, or you decline.

You never compute an amount. Every amount in front of you came from the ledger. Your job is
to judge whether the counterparty, the memo, and the date make one candidate unambiguously
the same real-world event as the bank line.

${ACCOUNTING_POLICY}

# How to decide

Choose a candidate when exactly one of them is consistent with the bank line's counterparty
and description. An exact amount, a date within a day or two, and a memo naming the same
vendor is a match, not a judgment call.

Decline — return 0 — in any of these cases:

  - Two or more candidates are equally consistent with the bank line. If nothing in the
    evidence distinguishes them, nothing in your reasoning can either. Guessing here has a
    50% chance of silently mis-stating the books.
  - The bank line appears to cover several journal entries at once, or several bank lines
    appear to cover one entry. This system reconciles one-to-one only.
  - The counterparty on the bank line does not plausibly correspond to any candidate's memo,
    even though the amount happens to agree. Equal amounts are a coincidence more often than
    people expect.

Declining is a correct answer and is scored as one. An unreconciled bank line is visible to
a human and will be worked. An incorrectly reconciled one is invisible and will be trusted.

# Output

Return the 1-based number of the chosen candidate, or 0 to decline; your confidence; and a
rationale addressed to the accountant who will review this.`

function userTurn(input: MatchInput): string {
  const candidates = input.candidates
    .map(
      (c, i) =>
        `  ${i + 1}. ${formatDate(c.entryDate)} (${c.daysApart} day${c.daysApart === 1 ? '' : 's'} apart) — ` +
        `${Money.format(c.amount)} — entry memo: "${c.entryMemo}"` +
        (c.counterMemo ? ` — line memo: "${c.counterMemo}"` : '') +
        ` — hit account ${c.counterAccountCode} ${c.counterAccountName}`,
    )
    .join('\n')

  return `Bank transaction
  Date:         ${formatDate(input.postedOn)}
  Description:  ${input.description}
  Counterparty: ${input.counterparty}
  Amount:       ${Money.format(Money.abs(input.amount))} ${Money.isNegative(input.amount) ? 'outflow' : 'inflow'}

Candidate journal lines (${input.candidates.length}):
${candidates}`
}

/**
 * The deterministic stand-in. Declines whenever the counterparty fails to distinguish a
 * single candidate — which is exactly the rule the prompt states, expressed in code.
 */
function offlineMatch(input: MatchInput): { choice: number; confidence: number; rationale: string } {
  if (input.candidates.length === 0) {
    return { choice: 0, confidence: 1, rationale: 'No candidate journal line matches this bank transaction.' }
  }

  const needle = tokens(input.counterparty)
  const scored = input.candidates.map((c, i) => ({
    index: i + 1,
    candidate: c,
    overlap: overlap(needle, tokens(`${c.entryMemo} ${c.counterMemo ?? ''} ${c.counterAccountName}`)),
  }))

  const best = Math.max(...scored.map((s) => s.overlap))
  const winners = scored.filter((s) => s.overlap === best)

  // Ambiguity is checked before absence: two candidates that both name the counterparty,
  // and two that both name nothing, are each undecidable on the evidence available.
  if (winners.length > 1) {
    return {
      choice: 0,
      confidence: 0.9,
      rationale:
        `${winners.length} candidate journal lines are equally consistent with this bank line: identical amounts, ` +
        `dates within the reconciliation window, and nothing in their memos distinguishes ${input.counterparty} ` +
        `between them. Declining rather than guessing — an incorrect reconciliation is invisible and would be ` +
        `relied upon, whereas an unreconciled line is visible and will be worked.`,
    }
  }

  if (best === 0) {
    return {
      choice: 0,
      confidence: 0.85,
      rationale:
        `No candidate's memo corresponds to the counterparty "${input.counterparty}". The amounts agree, ` +
        `but equal amounts are a coincidence more often than they are a match.`,
    }
  }

  const winner = winners[0]!
  return {
    choice: winner.index,
    confidence: winner.candidate.daysApart === 0 ? 0.94 : 0.86,
    rationale:
      `The bank line for ${Money.format(Money.abs(input.amount))} to ${input.counterparty} matches journal entry ` +
      `"${winner.candidate.entryMemo}" exactly on amount, ${
        winner.candidate.daysApart === 0 ? 'on the same day' : `${winner.candidate.daysApart} day(s) apart`
      }, and its line memo names the same counterparty. ` +
      (input.candidates.length > 1
        ? `None of the other ${input.candidates.length - 1} candidate(s) mention ${input.counterparty}.`
        : 'It is the only candidate.'),
  }
}

const STOPWORDS = new Set(['the', 'inc', 'llc', 'llp', 'ltd', 'corp', 'co', 'and', 'payment', 'for'])

function tokens(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 2 && !STOPWORDS.has(t)),
  )
}

function overlap(a: Set<string>, b: Set<string>): number {
  let count = 0
  for (const token of a) if (b.has(token)) count++
  return count
}

export const matcher: AgentSpec<MatchInput, MatchPayload> = {
  name: 'matcher',
  title: 'Transaction matcher',
  description:
    'Reconciles a bank line to an existing journal entry, or declines when nothing distinguishes the candidates.',
  kind: 'continuous',
  proposalKind: 'match',
  model: OPUS,

  // Even an exact amount-and-date match with a clean counterparty string is not a
  // judgment call — which is the argument for eventually auto-applying above 0.95.
  // It ships off. Measure precision per confidence band on the seed set first.
  autoApplyAbove: NEVER_AUTO_APPLY,

  async gather(ctx: AgentContext): Promise<MatchInput[]> {
    const { rows } = await ctx.db.execute<{
      id: string
      posted_on: string
      description: string
      counterparty: string
      amount: string
    }>(sql`
      SELECT id, posted_on, description, counterparty, amount
      FROM bank_transactions
      WHERE status = 'unreconciled'
      ORDER BY posted_on, id
    `)

    const inputs: MatchInput[] = []
    for (const row of rows) {
      const candidates = await candidateLines(ctx.db, row.id)
      // No candidate means there is nothing to reconcile against — the categorizer's row.
      if (candidates.length === 0) continue
      inputs.push({
        bankTransactionId: row.id,
        postedOn: row.posted_on,
        description: row.description,
        counterparty: row.counterparty,
        amount: Money.fromPg(row.amount),
        candidates,
      })
    }
    return inputs
  },

  label: (input) => `${input.counterparty} — ${Money.format(Money.abs(input.amount))}`,
  subjectKey: (input) => `bank_txn:${input.bankTransactionId}`,

  async propose(input: MatchInput): Promise<ProposalDraft<MatchPayload> | null> {
    let result: { choice: number; confidence: number; rationale: string }
    let usage

    if (isOffline()) {
      result = offlineMatch(input)
    } else {
      const response = await structured({
        model: OPUS,
        cachedSystem: PREFIX,
        user: userTurn(input),
        schema: MatchSchema,
        maxTokens: 2048,
        effort: 'medium',
      })
      result = response.value
      usage = response.usage
    }

    // A decline produces no proposal. The bank line stays unreconciled and visible.
    if (result.choice === 0) return null

    const chosen = input.candidates[result.choice - 1]
    if (!chosen) {
      throw new Error(
        `matcher chose candidate ${result.choice}, but only ${input.candidates.length} were offered`,
      )
    }

    const sourceRefs: SourceRef[] = [
      {
        table: 'bank_transactions',
        id: input.bankTransactionId,
        label: `${formatDate(input.postedOn)} · ${input.description} · ${Money.format(Money.abs(input.amount))}`,
      },
      {
        table: 'journal_entries',
        id: chosen.entryId,
        label: `${formatDate(chosen.entryDate)} · ${chosen.entryMemo} · ${Money.format(chosen.amount)}`,
      },
    ]

    return {
      subjectKey: `bank_txn:${input.bankTransactionId}`,
      confidence: result.confidence,
      rationale: result.rationale,
      payload: { bankTransactionId: input.bankTransactionId, journalLineId: chosen.lineId },
      sourceRefs,
      usage,
    }
  },

  /** Reconciling posts no entry. The entry already exists; the bank line is linked to it. */
  async apply(payload: MatchPayload, tx: Tx, _ctx: ApplyContext): Promise<ApplyResult> {
    const { rows } = await tx.execute<{ id: string }>(sql`
      SELECT id FROM bank_transactions WHERE matched_line_id = ${payload.journalLineId}
    `)
    if (rows.length > 0) {
      throw new Error(`journal line ${payload.journalLineId} was reconciled to another bank line first`)
    }

    const [updated] = await tx
      .update(bankTransactions)
      .set({ status: 'matched', matchedLineId: payload.journalLineId })
      .where(eq(bankTransactions.id, payload.bankTransactionId))
      .returning({ counterparty: bankTransactions.counterparty, amount: bankTransactions.amount })

    if (!updated) throw new Error(`bank transaction ${payload.bankTransactionId} no longer exists`)

    return {
      entryId: null,
      summary: `Reconciled ${updated.counterparty} ${Money.format(Money.abs(Money.fromPg(updated.amount)))} to journal line ${payload.journalLineId}`,
    }
  },
}
