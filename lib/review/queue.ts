/**
 * The review queue, hydrated for display.
 *
 * A proposal's payload holds identifiers, not prose — that is deliberate, because the
 * payload is what `apply` executes and identifiers are what it needs. The queue is where
 * those identifiers become something a controller can read without opening five tabs.
 *
 * One query. The subject of a proposal is always a bank transaction, an invoice, or an
 * account, so all three are joined at once and the kind decides which columns matter.
 */
import { sql } from 'drizzle-orm'
import { db, type Queryable } from '@/db/client'
import type { ProposalKind, ProposalStatus, SourceRef } from '@/db/schema'

export interface QueueItem {
  id: string
  agent: string
  kind: ProposalKind
  status: ProposalStatus
  confidence: string
  rationale: string
  sourceRefs: SourceRef[]
  createdAt: Date
  decidedBy: string | null
  decidedAt: Date | null
  appliedEntryId: string | null

  /** The thing being proposed about, named the way it appears on a statement. */
  headline: string
  /** The proposal in one line: what would change. */
  effect: string
  /** Signed decimal string, or null when the proposal moves no money (flux commentary). */
  amount: string | null
  occurredOn: string | null
  /** Long-form model output, when the proposal carries any. */
  commentary: string | null
  /** Present on flux commentary only. */
  variance: { current: string; prior: string; delta: string; pctChange: number | null } | null
}

interface Row extends Record<string, unknown> {
  id: string
  agent: string
  kind: ProposalKind
  status: ProposalStatus
  confidence: string
  rationale: string
  source_refs: SourceRef[]
  created_at: Date
  decided_by: string | null
  decided_at: Date | null
  applied_entry_id: string | null
  payload: Record<string, unknown>
  bank_description: string | null
  bank_counterparty: string | null
  bank_amount: string | null
  bank_posted_on: string | null
  invoice_vendor: string | null
  invoice_number: string | null
  invoice_amount: string | null
  invoice_issued_on: string | null
  duplicate_of_vendor: string | null
  duplicate_of_number: string | null
  duplicate_of_issued_on: string | null
  account_code: string | null
  account_name: string | null
  matched_entry_memo: string | null
  matched_entry_date: string | null
}

/**
 * `payload->>'x'` is text; casting a missing key yields NULL rather than an error, which
 * is what lets one join serve five proposal kinds.
 */
const SELECT_QUEUE = sql`
  SELECT
    p.id, p.agent, p.kind, p.status, p.confidence, p.rationale,
    p.source_refs, p.created_at, p.decided_by, p.decided_at, p.applied_entry_id, p.payload,
    bt.description   AS bank_description,
    bt.counterparty  AS bank_counterparty,
    bt.amount        AS bank_amount,
    bt.posted_on     AS bank_posted_on,
    i.vendor         AS invoice_vendor,
    i.invoice_number AS invoice_number,
    i.amount         AS invoice_amount,
    i.issued_on      AS invoice_issued_on,
    orig.vendor         AS duplicate_of_vendor,
    orig.invoice_number AS duplicate_of_number,
    orig.issued_on      AS duplicate_of_issued_on,
    a.code           AS account_code,
    a.name           AS account_name,
    je.memo          AS matched_entry_memo,
    je.entry_date    AS matched_entry_date
  FROM proposals p
  LEFT JOIN bank_transactions bt ON bt.id = (p.payload->>'bankTransactionId')::uuid
  LEFT JOIN invoices i           ON i.id  = (p.payload->>'invoiceId')::uuid
  LEFT JOIN invoices orig        ON orig.id = (p.payload->>'duplicateOfInvoiceId')::uuid
  LEFT JOIN accounts a           ON a.code = p.payload->>'accountCode'
  LEFT JOIN journal_lines jl     ON jl.id  = (p.payload->>'journalLineId')::uuid
  LEFT JOIN journal_entries je   ON je.id  = jl.entry_id
`

function present(row: Row): QueueItem {
  const payload = row.payload
  let headline = row.agent
  let effect = ''
  let amount: string | null = null
  let occurredOn: string | null = null
  let commentary: string | null = null
  let variance: QueueItem['variance'] = null

  switch (row.kind) {
    case 'categorize': {
      headline = row.bank_counterparty ?? row.bank_description ?? 'Bank transaction'
      effect = `Code to ${row.account_code ?? '—'} · ${row.account_name ?? 'unknown account'}`
      amount = row.bank_amount
      occurredOn = row.bank_posted_on
      break
    }
    case 'match': {
      headline = row.bank_counterparty ?? row.bank_description ?? 'Bank transaction'
      effect = row.matched_entry_memo
        ? `Match to “${row.matched_entry_memo}” (${row.matched_entry_date ?? ''})`
        : 'Match to an existing journal entry'
      amount = row.bank_amount
      occurredOn = row.bank_posted_on
      break
    }
    case 'duplicate': {
      headline = `${row.invoice_vendor ?? 'Vendor'} · ${row.invoice_number ?? ''}`
      effect = row.duplicate_of_number
        ? `Mark as a duplicate of ${row.duplicate_of_number} (${row.duplicate_of_issued_on ?? ''})`
        : 'Mark as a duplicate'
      amount = row.invoice_amount
      occurredOn = row.invoice_issued_on
      break
    }
    case 'anomaly': {
      headline = row.bank_counterparty ?? row.bank_description ?? 'Bank transaction'
      effect = 'Flag for review before the period closes'
      amount = row.bank_amount
      occurredOn = row.bank_posted_on
      break
    }
    case 'flux_commentary': {
      headline = `${String(payload.accountCode ?? '')} · ${String(payload.accountName ?? '')}`
      effect = `Explain the ${String(payload.periodLabel ?? '')} variance against ${String(payload.priorLabel ?? '')}`
      amount = typeof payload.delta === 'string' ? payload.delta : null
      commentary = typeof payload.commentary === 'string' ? payload.commentary : null
      variance = {
        current: String(payload.current ?? '0'),
        prior: String(payload.prior ?? '0'),
        delta: String(payload.delta ?? '0'),
        pctChange: typeof payload.pctChange === 'number' ? payload.pctChange : null,
      }
      break
    }
  }

  return {
    id: row.id,
    agent: row.agent,
    kind: row.kind,
    status: row.status,
    confidence: row.confidence,
    rationale: row.rationale,
    sourceRefs: row.source_refs ?? [],
    createdAt: row.created_at,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    appliedEntryId: row.applied_entry_id,
    headline,
    effect,
    amount,
    occurredOn,
    commentary,
    variance,
  }
}

/** Everything still waiting on a person, oldest first — a queue, not a feed. */
export async function pendingQueue(tx: Queryable = db): Promise<QueueItem[]> {
  const { rows } = await tx.execute<Row>(sql`${SELECT_QUEUE} WHERE p.status = 'pending' ORDER BY p.created_at ASC`)
  return rows.map(present)
}

/** Recently decided, newest first. The record of what a human actually did. */
export async function decidedQueue(limit = 50, tx: Queryable = db): Promise<QueueItem[]> {
  const { rows } = await tx.execute<Row>(
    sql`${SELECT_QUEUE} WHERE p.status <> 'pending' ORDER BY p.decided_at DESC NULLS LAST LIMIT ${limit}`,
  )
  return rows.map(present)
}

/** Flux commentary for one period, in account order. This is the close package. */
export async function fluxPackage(periodId: string, tx: Queryable = db): Promise<QueueItem[]> {
  const { rows } = await tx.execute<Row>(sql`
    ${SELECT_QUEUE}
    WHERE p.kind = 'flux_commentary' AND p.payload->>'periodId' = ${periodId}
    ORDER BY p.payload->>'accountCode' ASC
  `)
  return rows.map(present)
}

export interface QueueCounts {
  total: number
  byAgent: Record<string, number>
  byKind: Record<string, number>
}

export async function pendingCounts(tx: Queryable = db): Promise<QueueCounts> {
  const { rows } = await tx.execute<{ agent: string; kind: string; n: string }>(sql`
    SELECT agent, kind, COUNT(*) AS n FROM proposals WHERE status = 'pending' GROUP BY agent, kind
  `)

  const byAgent: Record<string, number> = {}
  const byKind: Record<string, number> = {}
  let total = 0
  for (const row of rows) {
    const n = Number(row.n)
    total += n
    byAgent[row.agent] = (byAgent[row.agent] ?? 0) + n
    byKind[row.kind] = (byKind[row.kind] ?? 0) + n
  }
  return { total, byAgent, byKind }
}
