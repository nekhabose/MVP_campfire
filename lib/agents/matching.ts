/**
 * The reconciliation window, shared by the matcher and the categorizer.
 *
 * These two agents partition the unreconciled bank lines between them, and the
 * partition has to be exact or a transaction gets booked twice:
 *
 *   - A bank line with at least one candidate journal line belongs to the MATCHER.
 *     The books already contain this transaction; the bank feed is catching up.
 *   - A bank line with no candidate belongs to the CATEGORIZER. Nothing has been
 *     booked; an entry must be created.
 *
 * Both agents derive that split from `candidateLines` below, so it cannot drift.
 */
import { sql } from 'drizzle-orm'
import type { Queryable } from '@/db/client'
import * as Money from '@/lib/money'
import { OPERATING_CASH_CODE } from '@/lib/ledger/chart'

/** A bank line and a journal entry posted this many days apart can still be the same event. */
export const MATCH_WINDOW_DAYS = 3

export interface CandidateLine {
  lineId: string
  entryId: string
  entryDate: string
  entryMemo: string
  entryReference: string | null
  /** The non-cash side, for display: what account this entry hit. */
  counterAccountCode: string
  counterAccountName: string
  /** The counter line's own memo. In practice this is where the vendor name lives. */
  counterMemo: string | null
  amount: Money.Money
  daysApart: number
}

/**
 * Cash lines that could reconcile against a bank transaction.
 *
 * Exact amount on the correct side of cash (an outflow settles against a credit to
 * cash), within the date window, and not already claimed by another bank line. SQL does
 * the entire prefilter; the model only ever chooses among what comes back.
 */
export async function candidateLines(
  db: Queryable,
  bankTransactionId: string,
): Promise<CandidateLine[]> {
  const { rows } = await db.execute<{
    line_id: string
    entry_id: string
    entry_date: string
    entry_memo: string
    entry_reference: string | null
    counter_account_code: string
    counter_account_name: string
    counter_memo: string | null
    amount: string
    days_apart: number
  }>(sql`
    WITH bt AS (SELECT * FROM bank_transactions WHERE id = ${bankTransactionId})
    -- DISTINCT ON: an entry with more than two lines would otherwise yield one candidate
    -- row per counter line, offering the model the same cash line several times over.
    SELECT DISTINCT ON (l.id)
      l.id AS line_id, e.id AS entry_id, e.entry_date, e.memo AS entry_memo, e.reference AS entry_reference,
      other_account.code AS counter_account_code, other_account.name AS counter_account_name,
      other_line.memo AS counter_memo,
      (l.debit + l.credit) AS amount,
      ABS(e.entry_date - bt.posted_on) AS days_apart
    FROM bt
    JOIN journal_lines l ON true
    JOIN accounts cash ON cash.id = l.account_id AND cash.code = ${OPERATING_CASH_CODE}
    JOIN journal_entries e ON e.id = l.entry_id
    LEFT JOIN journal_lines other_line ON other_line.entry_id = e.id AND other_line.id <> l.id
    LEFT JOIN accounts other_account ON other_account.id = other_line.account_id
    WHERE
      -- Not already claimed by this or any other bank line.
      NOT EXISTS (SELECT 1 FROM bank_transactions b2 WHERE b2.matched_line_id = l.id)
      -- Money out of the bank settles against a credit to cash; money in, a debit.
      AND CASE WHEN bt.amount < 0 THEN l.credit ELSE l.debit END = ABS(bt.amount)
      AND CASE WHEN bt.amount < 0 THEN l.debit ELSE l.credit END = 0
      AND ABS(e.entry_date - bt.posted_on) <= ${MATCH_WINDOW_DAYS}
    ORDER BY l.id, other_line.line_no
  `)

  return rows
    .map((r) => ({
      lineId: r.line_id,
      entryId: r.entry_id,
      entryDate: r.entry_date,
      entryMemo: r.entry_memo,
      entryReference: r.entry_reference,
      counterAccountCode: r.counter_account_code,
      counterAccountName: r.counter_account_name,
      counterMemo: r.counter_memo,
      amount: Money.fromPg(r.amount),
      daysApart: Math.abs(Number(r.days_apart)),
    }))
    // Nearest date first — the ordering the model sees, and a stable one across runs.
    .sort((a, b) => a.daysApart - b.daysApart || a.entryId.localeCompare(b.entryId))
}

/**
 * How many candidates each unreconciled bank line has.
 *
 * The matcher takes the lines with one or more; the categorizer takes the rest. One
 * query, so the two agents can never disagree about which rows are theirs.
 */
export async function candidateCounts(db: Queryable): Promise<Map<string, number>> {
  const { rows } = await db.execute<{ bank_transaction_id: string; n: string }>(sql`
    SELECT bt.id AS bank_transaction_id, COUNT(DISTINCT l.id) AS n
    FROM bank_transactions bt
    JOIN journal_lines l ON true
    JOIN accounts cash ON cash.id = l.account_id AND cash.code = ${OPERATING_CASH_CODE}
    JOIN journal_entries e ON e.id = l.entry_id
    WHERE bt.status = 'unreconciled'
      AND NOT EXISTS (SELECT 1 FROM bank_transactions b2 WHERE b2.matched_line_id = l.id)
      AND CASE WHEN bt.amount < 0 THEN l.credit ELSE l.debit END = ABS(bt.amount)
      AND CASE WHEN bt.amount < 0 THEN l.debit ELSE l.credit END = 0
      AND ABS(e.entry_date - bt.posted_on) <= ${MATCH_WINDOW_DAYS}
    GROUP BY bt.id
  `)

  return new Map(rows.map((r) => [r.bank_transaction_id, Number(r.n)]))
}
