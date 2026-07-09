/**
 * The only way to write to the ledger.
 *
 * Everything that posts an entry — the seed script, a manual journal, an agent's
 * `apply` — comes through `postEntry`. Centralizing it means the balance check, the
 * period resolution, the audit row, and the source rules are written once.
 *
 * The database would catch an unbalanced entry anyway. We check here too, because a
 * clear error at the call site beats a deferred trigger firing at COMMIT with no
 * stack trace pointing at the code that built the bad entry.
 */
import { and, eq, gte, inArray, lte } from 'drizzle-orm'
import type { Queryable } from '@/db/client'
import { accounts, journalEntries, journalLines, periods } from '@/db/schema'
import * as Money from '@/lib/money'
import { record, AUDIT_ACTIONS } from '@/lib/audit'

export class LedgerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LedgerError'
  }
}

/** One leg. Exactly one of `debit` / `credit` may be nonzero — same rule as the column. */
export interface LineInput {
  accountId?: string
  accountCode?: string
  debit?: Money.Money
  credit?: Money.Money
  memo?: string
}

export interface PostEntryInput {
  /** `YYYY-MM-DD`. The period is resolved from this date. */
  entryDate: string
  memo: string
  source: 'manual' | 'agent' | 'import'
  postedBy: string
  reference?: string
  lines: LineInput[]
  /** Skip period lookup when the caller already has it. */
  periodId?: string
}

export interface PostedEntry {
  entryId: string
  periodId: string
  total: Money.Money
}

/** Resolve the accounting period containing `date`, or throw with a useful message. */
export async function periodForDate(tx: Queryable, date: string): Promise<{ id: string; status: string }> {
  const [period] = await tx
    .select({ id: periods.id, status: periods.status })
    .from(periods)
    .where(and(lte(periods.startsOn, date), gte(periods.endsOn, date)))
    .limit(1)

  if (!period) throw new LedgerError(`no accounting period contains ${date}`)
  if (period.status === 'closed') throw new LedgerError(`period containing ${date} is closed`)
  return period
}

/** Resolve account codes to ids in one round trip. */
async function resolveAccountIds(tx: Queryable, lines: LineInput[]): Promise<string[]> {
  const codes = [...new Set(lines.flatMap((l) => (l.accountCode ? [l.accountCode] : [])))]
  let byCode = new Map<string, string>()

  if (codes.length > 0) {
    const rows = await tx
      .select({ id: accounts.id, code: accounts.code })
      .from(accounts)
      .where(inArray(accounts.code, codes))
    byCode = new Map(rows.map((r) => [r.code, r.id]))

    const missing = codes.filter((c) => !byCode.has(c))
    if (missing.length) throw new LedgerError(`unknown account code(s): ${missing.join(', ')}`)
  }

  return lines.map((line, i) => {
    const id = line.accountId ?? (line.accountCode ? byCode.get(line.accountCode) : undefined)
    if (!id) throw new LedgerError(`line ${i} has neither accountId nor a resolvable accountCode`)
    return id
  })
}

/**
 * Post a balanced journal entry. Must run inside a transaction: `source: 'agent'`
 * entries are rejected at COMMIT unless an approved proposal points at them in the
 * same transaction.
 */
export async function postEntry(tx: Queryable, input: PostEntryInput): Promise<PostedEntry> {
  if (input.lines.length < 2) {
    throw new LedgerError(`a double-entry transaction needs at least 2 lines, got ${input.lines.length}`)
  }

  let debits = Money.ZERO
  let credits = Money.ZERO

  for (const [i, line] of input.lines.entries()) {
    const debit = line.debit ?? Money.ZERO
    const credit = line.credit ?? Money.ZERO
    if (Money.isNegative(debit) || Money.isNegative(credit)) {
      throw new LedgerError(`line ${i} has a negative amount; direction is carried by the column, not the sign`)
    }
    if (Money.isZero(debit) === Money.isZero(credit)) {
      throw new LedgerError(`line ${i} must have exactly one of debit or credit nonzero`)
    }
    debits = Money.add(debits, debit)
    credits = Money.add(credits, credit)
  }

  if (!Money.eq(debits, credits)) {
    throw new LedgerError(
      `entry is unbalanced: debits ${Money.format(debits)} <> credits ${Money.format(credits)} ` +
        `(out by ${Money.format(Money.sub(debits, credits))})`,
    )
  }

  const periodId = input.periodId ?? (await periodForDate(tx, input.entryDate)).id
  const accountIds = await resolveAccountIds(tx, input.lines)

  const [entry] = await tx
    .insert(journalEntries)
    .values({
      periodId,
      entryDate: input.entryDate,
      memo: input.memo,
      source: input.source,
      reference: input.reference ?? null,
      postedBy: input.postedBy,
    })
    .returning({ id: journalEntries.id })

  if (!entry) throw new LedgerError('failed to insert journal entry')

  await tx.insert(journalLines).values(
    input.lines.map((line, i) => ({
      entryId: entry.id,
      accountId: accountIds[i]!,
      debit: Money.toPg(line.debit ?? Money.ZERO),
      credit: Money.toPg(line.credit ?? Money.ZERO),
      memo: line.memo ?? null,
      lineNo: i + 1,
    })),
  )

  return { entryId: entry.id, periodId, total: debits }
}

/** `postEntry` plus the audit row. This is what agents and the UI call. */
export async function postEntryWithAudit(
  tx: Queryable,
  input: PostEntryInput,
  actor: { actorType: 'human' | 'agent' | 'system'; actor: string; proposalId?: string; runId?: string },
): Promise<PostedEntry> {
  const posted = await postEntry(tx, input)

  await record(tx, {
    actorType: actor.actorType,
    actor: actor.actor,
    action: AUDIT_ACTIONS.ENTRY_POSTED,
    entryId: posted.entryId,
    proposalId: actor.proposalId ?? null,
    runId: actor.runId ?? null,
    detail: {
      memo: input.memo,
      entryDate: input.entryDate,
      source: input.source,
      total: Money.toDecimal(posted.total),
      lineCount: input.lines.length,
    },
  })

  return posted
}

/** Fetch the id of a journal line by entry + account. Used to link bank transactions. */
export async function findLine(
  tx: Queryable,
  entryId: string,
  accountId: string,
): Promise<string | null> {
  const [line] = await tx
    .select({ id: journalLines.id })
    .from(journalLines)
    .where(and(eq(journalLines.entryId, entryId), eq(journalLines.accountId, accountId)))
    .limit(1)
  return line?.id ?? null
}
