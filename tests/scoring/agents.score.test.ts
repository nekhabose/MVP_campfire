/**
 * The scoring harness.
 *
 * Not unit tests. The seed plants known defects, so every agent has a ground truth to be
 * measured against, and the metric is precision and recall on the planted set. This file
 * is the acceptance criterion for Phase 3 of the build plan and the regression gate for
 * every prompt change afterwards.
 *
 * If a prompt edit drops the matcher's recall, this fails, and CI fails with it. That is
 * the entire reason the agent layer can be trusted enough to have an auto-apply threshold
 * at all.
 *
 * By default it grades the deterministic offline proposers, so CI is hermetic. Set
 * `SCORE_LIVE=1` with an `ANTHROPIC_API_KEY` to grade the real models instead — same
 * assertions, same thresholds.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { getAgent, runAgent } from '@/lib/agents'
import { freshBooks, formatScore, score } from '../helpers'
import type { GroundTruth } from '@/scripts/seed'

let truth: GroundTruth
const live = Boolean(process.env.SCORE_LIVE)

/** Proposals an agent produced, keyed by the subject they concern. */
async function proposalsBy(agent: string) {
  const { rows } = await db.execute<{
    id: string
    subject_key: string
    confidence: string
    payload: Record<string, unknown>
    status: string
  }>(sql`SELECT id, subject_key, confidence, payload, status FROM proposals WHERE agent = ${agent}`)
  return rows
}

/** `bank_txn:<uuid>` -> the seed's stable external id, so scores can be read by a human. */
async function externalIdBySubject(): Promise<Map<string, string>> {
  const { rows } = await db.execute<{ id: string; external_id: string }>(
    sql`SELECT id, external_id FROM bank_transactions WHERE external_id IS NOT NULL`,
  )
  return new Map(rows.map((r) => [`bank_txn:${r.id}`, r.external_id]))
}

beforeAll(async () => {
  truth = await freshBooks()

  // Same order the cron uses. The matcher must precede the categorizer.
  for (const name of ['duplicate-detector', 'matcher', 'categorizer', 'anomaly-detector']) {
    const summary = await runAgent(getAgent(name))
    expect(summary.status, `${name} run failed: ${summary.error}`).toBe('succeeded')
  }

  console.log(`\n  Scoring against ${live ? 'the Claude API' : 'the deterministic offline proposers'}\n`)
}, 600_000)

describe('duplicate detector', () => {
  it('finds all three planted duplicates and invents none', async () => {
    const proposals = await proposalsBy('duplicate-detector')

    const { rows } = await db.execute<{ id: string; vendor: string; invoice_number: string }>(
      sql`SELECT id, vendor, invoice_number FROM invoices`,
    )
    const refById = new Map(rows.map((r) => [r.id, `${r.vendor}|${r.invoice_number}`]))

    const predicted = new Set(
      proposals.map((p) => refById.get(String(p.payload.invoiceId))!).filter(Boolean),
    )
    const expected = new Set(truth.duplicates.map((d) => d.duplicateRef))

    const s = score(predicted, expected)
    console.log(`  ${formatScore('duplicate-detector', s)}`)

    // Deterministic agent. Anything short of perfect is a bug, not a model regression.
    expect(s.recall).toBe(1)
    expect(s.precision).toBe(1)
  })

  it('points each duplicate at the correct original', async () => {
    const proposals = await proposalsBy('duplicate-detector')
    const { rows } = await db.execute<{ id: string; vendor: string; invoice_number: string }>(
      sql`SELECT id, vendor, invoice_number FROM invoices`,
    )
    const refById = new Map(rows.map((r) => [r.id, `${r.vendor}|${r.invoice_number}`]))

    for (const proposal of proposals) {
      const duplicateRef = refById.get(String(proposal.payload.invoiceId))!
      const originalRef = refById.get(String(proposal.payload.duplicateOfInvoiceId))!
      const expected = truth.duplicates.find((d) => d.duplicateRef === duplicateRef)
      expect(expected, `unexpected duplicate proposal for ${duplicateRef}`).toBeDefined()
      expect(originalRef).toBe(expected!.originalRef)
    }
  })
})

describe('matcher', () => {
  it('reconciles every matchable bank line to the right journal entry', async () => {
    const proposals = await proposalsBy('matcher')
    const byExternalId = await externalIdBySubject()

    // Resolve each proposed journal line back to its entry's reference.
    const lineIds = proposals.map((p) => String(p.payload.journalLineId))
    const { rows } = await db.execute<{ line_id: string; reference: string | null }>(sql`
      SELECT l.id AS line_id, e.reference
      FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
      WHERE l.id = ANY(${sql.raw(`ARRAY[${lineIds.map((id) => `'${id}'`).join(',')}]::uuid[]`)})
    `)
    const refByLine = new Map(rows.map((r) => [r.line_id, r.reference]))

    let correct = 0
    for (const proposal of proposals) {
      const externalId = byExternalId.get(proposal.subject_key)!
      const expected = truth.matches.find((m) => m.externalId === externalId)
      const actualRef = refByLine.get(String(proposal.payload.journalLineId))
      if (expected && actualRef === expected.expectedEntryRef) correct++
    }

    const predicted = new Set(proposals.map((p) => byExternalId.get(p.subject_key)!))
    const expected = new Set(truth.matches.map((m) => m.externalId))
    const s = score(predicted, expected)
    console.log(`  ${formatScore('matcher', s)}`)

    expect(s.recall).toBeGreaterThanOrEqual(live ? 0.8 : 1)
    // A false positive here is a silently wrong reconciliation. It is the single most
    // dangerous output in this system, and the bar is zero.
    expect(s.falsePositives).toBe(0)
    expect(correct).toBe(proposals.length)
  })

  it('declines the ambiguous pair rather than guessing', async () => {
    const proposals = await proposalsBy('matcher')
    const byExternalId = await externalIdBySubject()
    const proposed = new Set(proposals.map((p) => byExternalId.get(p.subject_key)))

    for (const { externalId, note } of truth.matchesMustDecline) {
      expect(proposed.has(externalId), `matcher should have declined ${externalId}: ${note}`).toBe(false)
    }

    // And the bank lines are still visible for a human to work.
    const { rows } = await db.execute<{ n: string }>(sql`
      SELECT COUNT(*) AS n FROM bank_transactions
      WHERE external_id = ANY(${sql.raw(`ARRAY[${truth.matchesMustDecline.map((m) => `'${m.externalId}'`).join(',')}]`)})
        AND status = 'unreconciled'
    `)
    expect(Number(rows[0]!.n)).toBe(truth.matchesMustDecline.length)
  })
})

describe('categorizer', () => {
  it('codes at least three of the four planted miscodings correctly', async () => {
    const proposals = await proposalsBy('categorizer')
    const byExternalId = await externalIdBySubject()

    const proposedCode = new Map<string, string>()
    for (const proposal of proposals) {
      proposedCode.set(byExternalId.get(proposal.subject_key)!, String(proposal.payload.accountCode))
    }

    const traps = truth.categorizations.filter((c) => c.trap)
    const caught = traps.filter((t) => proposedCode.get(t.externalId) === t.expectedCode)

    for (const trap of traps) {
      const got = proposedCode.get(trap.externalId) ?? '(none)'
      const mark = got === trap.expectedCode ? '✓' : '✗'
      console.log(`  ${mark} trap ${trap.externalId}  expected ${trap.expectedCode}, got ${got}`)
    }

    // The build plan's Phase 3 bar: at least three of the four.
    expect(caught.length).toBeGreaterThanOrEqual(3)
  })

  it('codes the whole open month accurately', async () => {
    const proposals = await proposalsBy('categorizer')
    const byExternalId = await externalIdBySubject()

    const proposedCode = new Map<string, string>()
    for (const proposal of proposals) {
      proposedCode.set(byExternalId.get(proposal.subject_key)!, String(proposal.payload.accountCode))
    }

    const correct = truth.categorizations.filter(
      (c) => proposedCode.get(c.externalId) === c.expectedCode,
    ).length
    const accuracy = correct / truth.categorizations.length

    console.log(
      `  categorizer accuracy     ${(accuracy * 100).toFixed(1)}%  (${correct}/${truth.categorizations.length} transactions)`,
    )

    // Every target must at least receive a proposal; a silently skipped bank line is a
    // worse failure than a wrong code, because nobody will ever look at it.
    expect(proposals.length).toBe(truth.categorizations.length)
    expect(accuracy).toBeGreaterThanOrEqual(0.85)
  })

  it('never auto-applies a first-time vendor, however confident', async () => {
    const proposals = await proposalsBy('categorizer')
    const byExternalId = await externalIdBySubject()

    // APPLE, NOTION LABS, LINEAR, and ARBOR & KLINE have no prior coding history.
    const { rows } = await db.execute<{ id: string; counterparty: string }>(sql`
      SELECT id, counterparty FROM bank_transactions
      WHERE counterparty IN ('APPLE', 'NOTION LABS', 'LINEAR', 'ARBOR & KLINE LLP')
    `)
    const firstTimeSubjects = new Set(rows.map((r) => `bank_txn:${r.id}`))

    for (const proposal of proposals) {
      if (!firstTimeSubjects.has(proposal.subject_key)) continue
      expect(
        proposal.status,
        `${byExternalId.get(proposal.subject_key)} auto-applied despite a first-time vendor`,
      ).toBe('pending')
    }
  })
})

describe('anomaly detector', () => {
  it('flags both planted anomalies and nothing else in the live month', async () => {
    const proposals = await proposalsBy('anomaly-detector')
    const byExternalId = await externalIdBySubject()

    const predicted = new Set(proposals.map((p) => byExternalId.get(p.subject_key)!))
    const expected = new Set(truth.anomalies.map((a) => a.externalId))

    const s = score(predicted, expected)
    console.log(`  ${formatScore('anomaly-detector', s)}`)

    expect(s.recall).toBe(1)
    // A noisy anomaly queue is an ignored anomaly queue. One false positive is tolerated
    // in live mode; the offline rules engine must produce none.
    expect(s.falsePositives).toBeLessThanOrEqual(live ? 1 : 0)
  })
})

describe('the ledger after a full agent pass', () => {
  it('has not moved, because nothing was approved', async () => {
    const { rows } = await db.execute<{ n: string }>(
      sql`SELECT COUNT(*) AS n FROM journal_entries WHERE source = 'agent'`,
    )
    expect(Number(rows[0]!.n)).toBe(0)
  })

  it('left every proposal pending, because every agent ships with auto-apply off', async () => {
    const { rows } = await db.execute<{ status: string; n: string }>(
      sql`SELECT status, COUNT(*) AS n FROM proposals GROUP BY status`,
    )
    expect(rows).toEqual([{ status: 'pending', n: expect.any(String) }])
  })
})
