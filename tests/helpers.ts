import { sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { seedDatabase, type GroundTruth } from '@/scripts/seed'
import '@/lib/agents' // registers the six agents

/**
 * Empty every table.
 *
 * `audit_log` refuses TRUNCATE by trigger — that is the point of it — so the trigger is
 * suspended for exactly this statement and restored immediately. Doing it here, once,
 * and nowhere in application code, keeps "the audit log is append-only" true of the
 * running system while still letting tests start from nothing.
 */
export async function truncateAll(): Promise<void> {
  await db.execute(sql`ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_truncate`)
  await db.execute(sql`
    TRUNCATE TABLE
      audit_log, proposals, agent_runs, close_checklist_items,
      bank_transactions, invoices, journal_lines, journal_entries,
      periods, accounts
    RESTART IDENTITY CASCADE
  `)
  await db.execute(sql`ALTER TABLE audit_log ENABLE TRIGGER audit_log_no_truncate`)
}

/** A fresh set of books with the planted defects, and the ground truth that describes them. */
export async function freshBooks(): Promise<GroundTruth> {
  await truncateAll()
  return seedDatabase()
}

export async function accountId(code: string): Promise<string> {
  const { rows } = await db.execute<{ id: string }>(sql`SELECT id FROM accounts WHERE code = ${code}`)
  const id = rows[0]?.id
  if (!id) throw new Error(`no account ${code}`)
  return id
}

export async function periodId(label: string): Promise<string> {
  const { rows } = await db.execute<{ id: string }>(sql`SELECT id FROM periods WHERE label = ${label}`)
  const id = rows[0]?.id
  if (!id) throw new Error(`no period ${label}`)
  return id
}

export async function bankTransactionIdByExternalId(externalId: string): Promise<string> {
  const { rows } = await db.execute<{ id: string }>(
    sql`SELECT id FROM bank_transactions WHERE external_id = ${externalId}`,
  )
  const id = rows[0]?.id
  if (!id) throw new Error(`no bank transaction ${externalId}`)
  return id
}

export async function countRows(table: string): Promise<number> {
  const { rows } = await db.execute<{ n: string }>(sql`SELECT COUNT(*) AS n FROM ${sql.raw(table)}`)
  return Number(rows[0]?.n ?? 0)
}

/**
 * Drizzle wraps a driver error as `Failed query: ...` and hangs the real Postgres error
 * off `.cause`. `expect(...).rejects.toThrow(/trigger message/)` therefore never sees the
 * message that actually matters. This walks the chain.
 */
function messageChain(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; current instanceof Error && depth < 8; depth++) {
    parts.push(current.message)
    current = (current as { cause?: unknown }).cause
  }
  return parts.join(' | ')
}

/** Assert a promise rejects, and that somewhere in the error chain the pattern appears. */
export async function expectRejection(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  let thrown: unknown
  try {
    await promise
  } catch (error) {
    thrown = error
  }

  if (thrown === undefined) {
    throw new Error(`expected a rejection matching ${pattern}, but the promise resolved`)
  }

  const chain = messageChain(thrown)
  if (!pattern.test(chain)) {
    throw new Error(`expected a rejection matching ${pattern}, but got: ${chain}`)
  }
}

export interface Score {
  truePositives: number
  falsePositives: number
  falseNegatives: number
  precision: number
  recall: number
  f1: number
}

/** Precision, recall, and F1 of a predicted set against an expected set. */
export function score(predicted: Set<string>, expected: Set<string>): Score {
  const truePositives = [...predicted].filter((p) => expected.has(p)).length
  const falsePositives = predicted.size - truePositives
  const falseNegatives = expected.size - truePositives

  const precision = predicted.size === 0 ? 1 : truePositives / predicted.size
  const recall = expected.size === 0 ? 1 : truePositives / expected.size
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall)

  return { truePositives, falsePositives, falseNegatives, precision, recall, f1 }
}

export function formatScore(label: string, s: Score): string {
  return (
    `${label.padEnd(24)} precision ${(s.precision * 100).toFixed(1).padStart(5)}%   ` +
    `recall ${(s.recall * 100).toFixed(1).padStart(5)}%   ` +
    `F1 ${(s.f1 * 100).toFixed(1).padStart(5)}%   ` +
    `(tp ${s.truePositives}, fp ${s.falsePositives}, fn ${s.falseNegatives})`
  )
}
