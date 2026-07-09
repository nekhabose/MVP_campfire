/**
 * Duplicate detector — continuous, no model.
 *
 * Deterministic on purpose. Two invoices with the same vendor and invoice number are
 * the same invoice; two invoices with the same vendor, the same amount, and issue dates
 * within three days of each other are probably the same invoice. Both of those are
 * exact statements about data, and a language model would be slower, more expensive,
 * and *worse* at evaluating them.
 *
 * Not every agent needs an LLM. Pretending otherwise is how AI products get slow.
 *
 * The vendor key comes from the fingerprint's normalized vendor half, so `Morrison Tax,
 * LLP` and `Morrison Tax LLP` collide as they should.
 */
import { eq, sql } from 'drizzle-orm'
import { invoices } from '@/db/schema'
import type { SourceRef } from '@/db/schema'
import type { AgentSpec, AgentContext, ApplyContext, ApplyResult, ProposalDraft } from './types'
import { NEVER_AUTO_APPLY } from './types'
import type { Tx } from '@/db/client'
import * as Money from '@/lib/money'
import { formatDate } from '@/lib/dates'

/** Invoices issued this many days apart can still be the same bill re-keyed. */
const NEAR_MATCH_WINDOW_DAYS = 3

interface DuplicateCandidate {
  duplicateId: string
  duplicateVendor: string
  duplicateNumber: string
  duplicateIssuedOn: string
  duplicateAmount: Money.Money
  originalId: string
  originalVendor: string
  originalNumber: string
  originalIssuedOn: string
  originalAmount: Money.Money
  kind: 'exact' | 'near'
  daysApart: number
}

interface DuplicatePayload {
  invoiceId: string
  duplicateOfInvoiceId: string
  kind: 'exact' | 'near'
}

/**
 * Exact matches are conclusive: the same vendor billed the same invoice number twice.
 * Near matches are strong but not conclusive — a short-cycle recurring service and a
 * corrected re-issue both produce this shape — so they carry a materially lower
 * confidence and are worded as a question rather than a finding.
 */
const CONFIDENCE = { exact: 0.99, near: 0.72 } as const

export const duplicateDetector: AgentSpec<DuplicateCandidate, DuplicatePayload> = {
  name: 'duplicate-detector',
  title: 'Duplicate detector',
  description:
    'Finds invoices billed twice — the same vendor and number, or the same vendor and amount within a few days. Deterministic; uses no model.',
  kind: 'continuous',
  proposalKind: 'duplicate',
  model: null,

  // Even a deterministic agent ships with auto-apply off. A duplicate that is not a
  // duplicate is an unpaid vendor, and that is not a mistake to make silently.
  autoApplyAbove: NEVER_AUTO_APPLY,

  async gather(ctx: AgentContext): Promise<DuplicateCandidate[]> {
    // The later-issued invoice is the duplicate; the earlier one is the original. Ties
    // on date break on id so the pairing is stable across runs.
    const { rows } = await ctx.db.execute<{
      duplicate_id: string
      duplicate_vendor: string
      duplicate_number: string
      duplicate_issued_on: string
      duplicate_amount: string
      original_id: string
      original_vendor: string
      original_number: string
      original_issued_on: string
      original_amount: string
      kind: 'exact' | 'near'
      days_apart: number
    }>(sql`
      WITH candidates AS (
        SELECT
          later.id            AS duplicate_id,
          later.vendor        AS duplicate_vendor,
          later.invoice_number AS duplicate_number,
          later.issued_on     AS duplicate_issued_on,
          later.amount        AS duplicate_amount,
          earlier.id          AS original_id,
          earlier.vendor      AS original_vendor,
          earlier.invoice_number AS original_number,
          earlier.issued_on   AS original_issued_on,
          earlier.amount      AS original_amount,
          CASE
            WHEN later.fingerprint = earlier.fingerprint THEN 'exact'
            ELSE 'near'
          END AS kind,
          (later.issued_on - earlier.issued_on) AS days_apart,
          ROW_NUMBER() OVER (
            PARTITION BY later.id
            ORDER BY (later.fingerprint = earlier.fingerprint) DESC, earlier.issued_on, earlier.id
          ) AS rn
        FROM invoices later
        JOIN invoices earlier
          ON earlier.id <> later.id
         AND earlier.status <> 'duplicate'
         AND split_part(earlier.fingerprint, '|', 1) = split_part(later.fingerprint, '|', 1)
         AND (
              -- Same vendor, same invoice number, however it was punctuated.
              earlier.fingerprint = later.fingerprint
              -- Or: same vendor, same amount, issued within the window.
              OR (
                earlier.amount = later.amount
                AND ABS(later.issued_on - earlier.issued_on) <= ${NEAR_MATCH_WINDOW_DAYS}
              )
             )
         -- Order the pair deterministically so each duplicate is proposed once.
         AND (earlier.issued_on, earlier.id) < (later.issued_on, later.id)
        WHERE later.status <> 'duplicate'
      )
      SELECT * FROM candidates WHERE rn = 1 ORDER BY duplicate_issued_on, duplicate_id
    `)

    return rows.map((r) => ({
      duplicateId: r.duplicate_id,
      duplicateVendor: r.duplicate_vendor,
      duplicateNumber: r.duplicate_number,
      duplicateIssuedOn: r.duplicate_issued_on,
      duplicateAmount: Money.fromPg(r.duplicate_amount),
      originalId: r.original_id,
      originalVendor: r.original_vendor,
      originalNumber: r.original_number,
      originalIssuedOn: r.original_issued_on,
      originalAmount: Money.fromPg(r.original_amount),
      kind: r.kind,
      daysApart: Math.abs(Number(r.days_apart)),
    }))
  },

  label: (input) => `${input.duplicateVendor} ${input.duplicateNumber}`,
  subjectKey: (input) => `invoice:${input.duplicateId}`,

  async propose(input: DuplicateCandidate): Promise<ProposalDraft<DuplicatePayload> | null> {
    const amount = Money.format(input.duplicateAmount)

    const rationale =
      input.kind === 'exact'
        ? `${input.duplicateVendor} invoice ${input.duplicateNumber} (${formatDate(input.duplicateIssuedOn)}, ${amount}) ` +
          `carries the same vendor and invoice number as ${input.originalVendor} ${input.originalNumber} ` +
          `(${formatDate(input.originalIssuedOn)}), after normalizing punctuation and legal suffixes. ` +
          `These are the same obligation entered twice. Paying both would be a cash loss of ${amount}.`
        : `${input.duplicateVendor} invoice ${input.duplicateNumber} (${formatDate(input.duplicateIssuedOn)}) is for ${amount}, ` +
          `the same amount as ${input.originalNumber} (${formatDate(input.originalIssuedOn)}) from the same vendor, ` +
          `issued ${input.daysApart} day${input.daysApart === 1 ? '' : 's'} apart. ` +
          `That pattern is consistent with a re-keyed duplicate, but also with a corrected re-issue or a short billing cycle. ` +
          `A human should confirm before this is written off.`

    const sourceRefs: SourceRef[] = [
      {
        table: 'invoices',
        id: input.duplicateId,
        label: `${input.duplicateVendor} ${input.duplicateNumber} — ${amount}`,
      },
      {
        table: 'invoices',
        id: input.originalId,
        label: `${input.originalVendor} ${input.originalNumber} — ${Money.format(input.originalAmount)} (original)`,
      },
    ]

    return {
      subjectKey: `invoice:${input.duplicateId}`,
      confidence: CONFIDENCE[input.kind],
      rationale,
      payload: {
        invoiceId: input.duplicateId,
        duplicateOfInvoiceId: input.originalId,
        kind: input.kind,
      },
      sourceRefs,
    }
  },

  async apply(payload: DuplicatePayload, tx: Tx, _ctx: ApplyContext): Promise<ApplyResult> {
    const [updated] = await tx
      .update(invoices)
      .set({ status: 'duplicate', duplicateOfId: payload.duplicateOfInvoiceId })
      .where(eq(invoices.id, payload.invoiceId))
      .returning({ vendor: invoices.vendor, number: invoices.invoiceNumber })

    if (!updated) throw new Error(`invoice ${payload.invoiceId} no longer exists`)

    return {
      entryId: null, // Marking an invoice as a duplicate touches no journal entry.
      summary: `Marked ${updated.vendor} ${updated.number} as a ${payload.kind} duplicate`,
    }
  },
}
