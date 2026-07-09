/**
 * Seed: six months of Lantern Data, Inc.
 *
 * This is not decoration. Every agent in this system is scored against the defects
 * planted here, so the seed carries a machine-readable ground truth alongside the
 * books: three duplicate invoices, four miscoded transactions, two genuine anomalies,
 * a set of bank lines with a known correct match, and a pair of deliberately
 * ambiguous lines that the matcher is expected to DECLINE rather than guess at.
 *
 * `db/seed/ground-truth.json` is written on every run and committed. `npm run score`
 * grades the agents against it, so an edit to a prompt that quietly drops the
 * matcher's recall fails CI instead of shipping.
 *
 * Deterministic: no `Math.random`, no `Date.now`. Same input, same books, every time.
 */
import './_env'
import { writeFile, mkdir } from 'node:fs/promises'
import { eq, sql } from 'drizzle-orm'
import { db, pool } from '@/db/client'
import {
  accounts,
  bankTransactions,
  closeChecklistItems,
  invoices,
  journalLines,
  periods,
} from '@/db/schema'
import type { Tx } from '@/db/client'
import { CHART_OF_ACCOUNTS, normalBalanceFor } from '@/lib/ledger/chart'
import { fingerprint } from '@/lib/ledger/invoices'
import { postEntry } from '@/lib/ledger/post'
import { CLOSE_STEPS } from '@/lib/close/checklist'
import * as Money from '@/lib/money'
import { dayOf, monthEnd, monthStart } from '@/lib/dates'

// =============================================================================
// The company
// =============================================================================

const COMPANY = 'Lantern Data, Inc.'
const MONTHS = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06'] as const
/** Jan–Apr are locked. May is mid-close. June is the live month the agents work in. */
const CLOSED_MONTHS = new Set(['2026-01', '2026-02', '2026-03', '2026-04'])
const OPEN_MONTH = '2026-06'

type Series = readonly [number, number, number, number, number, number]

/**
 * Monthly figures. Three deliberate step-changes are planted:
 *   - Hosting jumps in APRIL (+77%) and stays there — a multi-region migration.
 *   - Professional fees, advertising, and travel spike in MAY — a Series B raise,
 *     a conference, and a company offsite. These are what the flux analyst must explain.
 * Everything else moves smoothly enough to stay immaterial.
 */
const FIGURES = {
  subscriptionRevenue: [420_000, 448_000, 476_000, 512_000, 551_000, 592_000] as Series,
  servicesRevenue: [38_000, 41_000, 36_000, 52_000, 49_000, 55_000] as Series,
  salesDiscounts: [8_400, 8_900, 9_500, 10_200, 11_000, 11_800] as Series,

  hosting: [41_200, 43_100, 44_600, 78_900, 76_400, 79_200] as Series, // April step-change
  customerSupport: [11_800, 12_100, 12_600, 13_000, 13_400, 13_900] as Series,

  salaries: [262_000, 268_000, 275_000, 281_000, 288_000, 296_000] as Series,
  software: [17_200, 17_800, 18_300, 18_900, 19_400, 20_100] as Series,
  salesMarketing: [44_000, 46_000, 45_000, 48_000, 52_000, 50_000] as Series,
  advertising: [21_500, 22_300, 23_100, 24_000, 61_200, 25_400] as Series, // May: conference
  professionalFees: [11_500, 12_800, 10_900, 13_400, 96_700, 14_200] as Series, // May: Series B legal
  rent: [18_000, 18_000, 18_000, 18_000, 18_000, 18_000] as Series,
  travel: [8_900, 9_400, 8_700, 10_200, 31_500, 9_800] as Series, // May: offsite
  officeSupplies: [3_100, 2_800, 3_400, 2_900, 3_300, 3_050] as Series,
  insurance: [5_200, 5_200, 5_200, 5_200, 5_200, 5_200] as Series,
  bankFees: [880, 910, 950, 900, 1_020, 940] as Series,
} as const

const DEPRECIATION_PER_MONTH = 4_200
const PAYROLL_TAX_RATE = 0.22
const PROCESSING_FEE_RATE = 0.024
const AR_COLLECTION_RATE = 0.85

/** Annual contracts collected up front in January and recognized ratably. */
const DEFERRED_REVENUE_UPFRONT = 600_000
const DEFERRED_REVENUE_MONTHLY = 50_000

const money = (n: number) => Money.fromDecimal(n.toFixed(4))
const pct = (n: number, rate: number) => money(Math.round(n * rate))

// =============================================================================
// Ground truth — what the agents are graded against
// =============================================================================

interface GroundTruth {
  company: string
  months: string[]
  openMonth: string
  /** Duplicate invoice external key -> the external key of the invoice it duplicates. */
  duplicates: { duplicateRef: string; originalRef: string; kind: 'exact' | 'near' }[]
  /** Bank transaction external_id -> the account code it should be coded to. */
  categorizations: { externalId: string; expectedCode: string; trap: boolean; note: string }[]
  /** Bank transaction external_ids that must be flagged. */
  anomalies: { externalId: string; note: string }[]
  /** Bank transaction external_id -> the `reference` of the journal entry it belongs to. */
  matches: { externalId: string; expectedEntryRef: string }[]
  /** Bank transaction external_ids the matcher must DECLINE. Declining is a correct answer. */
  matchesMustDecline: { externalId: string; note: string }[]
  /** Account codes with a material variance in May vs April. */
  fluxMaterialMay: string[]
  /** The question in Phase 5, and the account it concerns. */
  askProbe: { question: string; accountCode: string; month: string; priorMonth: string }
}

export type { GroundTruth }

function emptyGroundTruth(): GroundTruth {
  return {
    company: COMPANY,
    months: [...MONTHS],
    openMonth: OPEN_MONTH,
    duplicates: [],
    categorizations: [],
    anomalies: [],
    matches: [],
    matchesMustDecline: [],
    fluxMaterialMay: ['6210', '6300', '6500'],
    askProbe: {
      question: 'Why did hosting cost jump in April?',
      accountCode: '5000',
      month: '2026-04',
      priorMonth: '2026-03',
    },
  }
}

let groundTruth: GroundTruth = emptyGroundTruth()

// =============================================================================
// Seeding helpers — every write to the ledger goes through postEntry
// =============================================================================

interface SeedContext {
  tx: Tx
  cashAccountId: string
}

let bankSequence = 0
let invoiceSequence = 0
const nextExternalId = (prefix: string) => `${prefix}-${String(++bankSequence).padStart(4, '0')}`

/** Insert a bank line, optionally reconciled against a journal line. */
async function insertBankTransaction(
  ctx: SeedContext,
  input: {
    externalId: string
    postedOn: string
    description: string
    counterparty: string
    /** Signed. Negative leaves the account. */
    amount: Money.Money
    matchedLineId?: string
  },
): Promise<string> {
  const [row] = await ctx.tx
    .insert(bankTransactions)
    .values({
      externalId: input.externalId,
      postedOn: input.postedOn,
      description: input.description,
      counterparty: input.counterparty,
      amount: Money.toPg(input.amount),
      status: input.matchedLineId ? 'categorized' : 'unreconciled',
      matchedLineId: input.matchedLineId ?? null,
    })
    .returning({ id: bankTransactions.id })
  return row!.id
}

/** The cash leg of an entry — what a bank line reconciles against. */
async function cashLineOf(ctx: SeedContext, entryId: string): Promise<string> {
  const [line] = await ctx.tx
    .select({ id: journalLines.id })
    .from(journalLines)
    .where(sql`${journalLines.entryId} = ${entryId} AND ${journalLines.accountId} = ${ctx.cashAccountId}`)
    .limit(1)
  if (!line) throw new Error(`entry ${entryId} has no cash line`)
  return line.id
}

/**
 * An expense paid straight from the operating account, with its bank line already
 * reconciled. This is the historical record that gives the categorizer a vendor
 * pattern to learn from.
 */
async function paidExpense(
  ctx: SeedContext,
  input: {
    date: string
    accountCode: string
    amount: Money.Money
    counterparty: string
    description: string
    memo: string
    reference?: string
    /** Post the journal entry but leave the bank line unmatched, for the matcher to find. */
    leaveUnmatched?: boolean
  },
): Promise<void> {
  const { entryId } = await postEntry(ctx.tx, {
    entryDate: input.date,
    memo: input.memo,
    source: 'import',
    postedBy: 'seed',
    reference: input.reference,
    lines: [
      { accountCode: input.accountCode, debit: input.amount, memo: input.counterparty },
      { accountCode: '1000', credit: input.amount },
    ],
  })

  await insertBankTransaction(ctx, {
    externalId: nextExternalId('BT'),
    postedOn: input.date,
    description: input.description,
    counterparty: input.counterparty,
    amount: Money.neg(input.amount),
    matchedLineId: input.leaveUnmatched ? undefined : await cashLineOf(ctx, entryId),
  })
}

/** A bank line with no journal entry behind it. The categorizer's inbox. */
async function uncategorizedBankLine(
  ctx: SeedContext,
  input: {
    date: string
    amount: Money.Money
    counterparty: string
    description: string
    expectedCode: string
    trap?: boolean
    note?: string
    anomaly?: string
  },
): Promise<void> {
  const externalId = nextExternalId('BT')

  await insertBankTransaction(ctx, {
    externalId,
    postedOn: input.date,
    description: input.description,
    counterparty: input.counterparty,
    amount: Money.neg(input.amount),
  })

  groundTruth.categorizations.push({
    externalId,
    expectedCode: input.expectedCode,
    trap: input.trap ?? false,
    note: input.note ?? '',
  })

  if (input.anomaly) groundTruth.anomalies.push({ externalId, note: input.anomaly })
}

/** A journal entry posted from the books, whose bank line arrives separately. The matcher's inbox. */
async function unmatchedPayment(
  ctx: SeedContext,
  input: {
    date: string
    accountCode: string
    amount: Money.Money
    counterparty: string
    description: string
    memo: string
    reference: string
    /** Ambiguous lines the matcher must decline rather than guess at. */
    mustDecline?: string
  },
): Promise<void> {
  await postEntry(ctx.tx, {
    entryDate: input.date,
    memo: input.memo,
    source: 'manual',
    postedBy: 'controller@lanterndata.com',
    reference: input.reference,
    lines: [
      { accountCode: input.accountCode, debit: input.amount, memo: input.counterparty },
      { accountCode: '1000', credit: input.amount },
    ],
  })

  const externalId = nextExternalId('BT')
  await insertBankTransaction(ctx, {
    externalId,
    postedOn: input.date,
    description: input.description,
    counterparty: input.counterparty,
    amount: Money.neg(input.amount),
  })

  if (input.mustDecline) {
    groundTruth.matchesMustDecline.push({ externalId, note: input.mustDecline })
  } else {
    groundTruth.matches.push({ externalId, expectedEntryRef: input.reference })
  }
}

async function insertInvoice(
  ctx: SeedContext,
  input: {
    vendor: string
    invoiceNumber: string
    issuedOn: string
    amount: Money.Money
    status?: 'open' | 'paid'
    /** Marks this row as a planted duplicate of `duplicateOfRef`. */
    duplicateOfRef?: string
    duplicateKind?: 'exact' | 'near'
  },
): Promise<string> {
  const ref = `INV-${String(++invoiceSequence).padStart(4, '0')}`

  await ctx.tx.insert(invoices).values({
    vendor: input.vendor,
    invoiceNumber: input.invoiceNumber,
    issuedOn: input.issuedOn,
    dueOn: dayOf(input.issuedOn.slice(0, 7), 28),
    amount: Money.toPg(input.amount),
    status: input.status ?? 'open',
    fingerprint: fingerprint(input.vendor, input.invoiceNumber),
  })

  if (input.duplicateOfRef) {
    groundTruth.duplicates.push({
      duplicateRef: `${input.vendor}|${input.invoiceNumber}`,
      originalRef: input.duplicateOfRef,
      kind: input.duplicateKind ?? 'near',
    })
  }

  return ref
}

// =============================================================================
// Main
// =============================================================================

async function seed(): Promise<void> {
  await db.transaction(async (tx) => {
    // --- Chart of accounts --------------------------------------------------
    const accountIdByCode = new Map<string, string>()

    for (const def of CHART_OF_ACCOUNTS) {
      const [row] = await tx
        .insert(accounts)
        .values({
          code: def.code,
          name: def.name,
          type: def.type,
          normalBalance: normalBalanceFor(def),
          isContra: def.isContra ?? false,
          description: def.description ?? null,
        })
        .returning({ id: accounts.id })
      accountIdByCode.set(def.code, row!.id)
    }

    for (const def of CHART_OF_ACCOUNTS) {
      if (!def.parent) continue
      await tx
        .update(accounts)
        .set({ parentId: accountIdByCode.get(def.parent)! })
        .where(eq(accounts.code, def.code))
    }

    // --- Periods ------------------------------------------------------------
    for (const month of MONTHS) {
      await tx.insert(periods).values({
        label: month,
        startsOn: monthStart(month),
        endsOn: monthEnd(month),
        status: 'open', // locked at the end, after every entry is posted
      })
    }

    const ctx: SeedContext = { tx, cashAccountId: accountIdByCode.get('1000')! }

    // --- Capitalization -----------------------------------------------------
    await postEntry(tx, {
      entryDate: '2026-01-05',
      memo: 'Series A financing, net of fees',
      source: 'manual',
      postedBy: 'controller@lanterndata.com',
      reference: 'JE-EQUITY-A',
      lines: [
        { accountCode: '1000', debit: money(18_000_000) },
        { accountCode: '3000', credit: money(1_000) },
        { accountCode: '3100', credit: money(17_999_000) },
      ],
    })

    // Capital equipment, on account. Depreciated straight-line from February.
    await postEntry(tx, {
      entryDate: '2026-01-12',
      memo: 'Dell Technologies — engineering workstations',
      source: 'import',
      postedBy: 'seed',
      reference: 'JE-CAPEX-DELL',
      lines: [
        { accountCode: '1500', debit: money(210_000) },
        { accountCode: '2000', credit: money(210_000) },
      ],
    })
    await insertInvoice(ctx, {
      vendor: 'Dell Technologies',
      invoiceNumber: 'DT-88104',
      issuedOn: '2026-01-12',
      amount: money(210_000),
      status: 'paid',
    })

    // Annual contracts collected up front. Released to revenue over the year.
    await postEntry(tx, {
      entryDate: '2026-01-08',
      memo: 'Annual contracts collected in advance',
      source: 'manual',
      postedBy: 'controller@lanterndata.com',
      reference: 'JE-DEFERRED-OPENING',
      lines: [
        { accountCode: '1000', debit: money(DEFERRED_REVENUE_UPFRONT) },
        { accountCode: '2200', credit: money(DEFERRED_REVENUE_UPFRONT) },
      ],
    })

    // --- Monthly cycle ------------------------------------------------------
    let priorNetAr = Money.ZERO

    for (const [index, month] of MONTHS.entries()) {
      const i = index as 0 | 1 | 2 | 3 | 4 | 5
      const isOpenMonth = month === OPEN_MONTH
      const end = monthEnd(month)

      const subscription = money(FIGURES.subscriptionRevenue[i])
      const services = money(FIGURES.servicesRevenue[i])
      const discounts = money(FIGURES.salesDiscounts[i])
      const deferredRelease = money(DEFERRED_REVENUE_MONTHLY)
      const netAr = Money.sub(Money.sub(Money.add(subscription, services), discounts), deferredRelease)

      // Revenue recognized at month end. Discounts are contra revenue: a debit.
      // A slice of the January prepayment is released from deferred revenue each month;
      // the rest is billed and lands in receivables.
      await postEntry(tx, {
        entryDate: end,
        memo: `Revenue recognition — ${month}`,
        source: 'manual',
        postedBy: 'controller@lanterndata.com',
        reference: `JE-REV-${month}`,
        lines: [
          { accountCode: '1100', debit: netAr },
          { accountCode: '2200', debit: deferredRelease, memo: 'Release of prepaid annual contracts' },
          { accountCode: '4900', debit: discounts, memo: 'Promotional discounts' },
          { accountCode: '4000', credit: subscription },
          { accountCode: '4100', credit: services },
        ],
      })

      // Collections against the prior month's receivable.
      if (Money.isPositive(priorNetAr)) {
        const collected = Money.mulRatio(priorNetAr, BigInt(Math.round(AR_COLLECTION_RATE * 100)), 100n)
        const { entryId } = await postEntry(tx, {
          entryDate: dayOf(month, 20),
          memo: `Customer collections — ${month}`,
          source: 'import',
          postedBy: 'seed',
          reference: `JE-COLL-${month}`,
          lines: [
            { accountCode: '1000', debit: collected },
            { accountCode: '1100', credit: collected },
          ],
        })
        await insertBankTransaction(ctx, {
          externalId: nextExternalId('BT'),
          postedOn: dayOf(month, 20),
          description: 'STRIPE PAYOUT — SUBSCRIPTION COLLECTIONS',
          counterparty: 'STRIPE PAYOUTS',
          amount: collected,
          matchedLineId: await cashLineOf(ctx, entryId),
        })
      }
      priorNetAr = netAr

      // Payroll, semi-monthly. In the open month the bank lines arrive unmatched.
      const salaries = money(FIGURES.salaries[i])
      const payrollTax = pct(FIGURES.salaries[i], PAYROLL_TAX_RATE)
      const halfSalary = Money.mulRatio(salaries, 1n, 2n)
      const halfTax = Money.mulRatio(payrollTax, 1n, 2n)

      for (const [runIndex, day] of [15, 28].entries()) {
        const date = dayOf(month, day)
        const reference = `JE-PAYROLL-${month}-${runIndex + 1}`

        if (isOpenMonth) {
          await postEntry(tx, {
            entryDate: date,
            memo: `Payroll run ${runIndex + 1} — ${month}`,
            source: 'manual',
            postedBy: 'controller@lanterndata.com',
            reference,
            lines: [
              { accountCode: '6000', debit: halfSalary, memo: 'RIPPLING' },
              { accountCode: '1000', credit: halfSalary },
            ],
          })
          const externalId = nextExternalId('BT')
          await insertBankTransaction(ctx, {
            externalId,
            postedOn: date,
            description: `RIPPLING INC — PAYROLL RUN ${runIndex + 1}`,
            counterparty: 'RIPPLING',
            amount: Money.neg(halfSalary),
          })
          groundTruth.matches.push({ externalId, expectedEntryRef: reference })
        } else {
          await paidExpense(ctx, {
            date,
            accountCode: '6000',
            amount: halfSalary,
            counterparty: 'RIPPLING',
            description: `RIPPLING INC — PAYROLL RUN ${runIndex + 1}`,
            memo: `Payroll run ${runIndex + 1} — ${month}`,
            reference,
          })
        }

        await paidExpense(ctx, {
          date,
          accountCode: '6010',
          amount: halfTax,
          counterparty: 'RIPPLING TAX SVCS',
          description: 'RIPPLING TAX SVCS — EMPLOYER TAXES & BENEFITS',
          memo: `Payroll taxes and benefits — ${month}`,
        })
      }

      // Hosting, split across the three infrastructure vendors.
      const hosting = FIGURES.hosting[i]
      const hostingSplit: [string, string, number][] = [
        ['AWS', 'AMAZON WEB SERVICES — CONSOLIDATED BILL', 0.62],
        ['GOOGLE CLOUD', 'GOOGLE *CLOUD PLATFORM', 0.26],
        ['DATADOG', 'DATADOG INC — OBSERVABILITY', 0.12],
      ]

      // In the open month, hosting is left for the categorizer to find.
      if (!isOpenMonth) {
        for (const [counterparty, description, share] of hostingSplit) {
          await paidExpense(ctx, {
            date: dayOf(month, 3),
            accountCode: '5000',
            amount: money(Math.round(hosting * share)),
            counterparty,
            description,
            memo: `Hosting and infrastructure — ${month}`,
          })
        }
      }

      // Payment processing, customer support, software, marketing, and the rest.
      const revenue = FIGURES.subscriptionRevenue[i] + FIGURES.servicesRevenue[i]
      const recurring: {
        code: string
        amount: number
        counterparty: string
        description: string
        memo: string
        day: number
        skipInOpenMonth?: boolean
      }[] = [
        {
          code: '5100', amount: Math.round(revenue * PROCESSING_FEE_RATE), counterparty: 'STRIPE',
          description: 'STRIPE — PROCESSING FEES', memo: `Payment processing — ${month}`, day: 2,
          skipInOpenMonth: true,
        },
        {
          code: '5200', amount: FIGURES.customerSupport[i], counterparty: 'ZENDESK',
          description: 'ZENDESK INC — SUPPORT SUITE', memo: `Customer support tooling — ${month}`, day: 6,
          skipInOpenMonth: true,
        },
        {
          code: '6100', amount: Math.round(FIGURES.software[i] * 0.4), counterparty: 'SLACK',
          description: 'SLACK TECHNOLOGIES — BUSINESS+', memo: `Software subscriptions — ${month}`, day: 7,
          skipInOpenMonth: true,
        },
        {
          code: '6100', amount: Math.round(FIGURES.software[i] * 0.35), counterparty: 'GITHUB',
          description: 'GITHUB INC — ENTERPRISE SEATS', memo: `Software subscriptions — ${month}`, day: 7,
        },
        {
          code: '6100', amount: Math.round(FIGURES.software[i] * 0.25), counterparty: 'ZOOM',
          description: 'ZOOM VIDEO COMMS — BUSINESS', memo: `Software subscriptions — ${month}`, day: 8,
        },
        {
          code: '6200', amount: FIGURES.salesMarketing[i], counterparty: 'HUBSPOT',
          description: 'HUBSPOT INC — MARKETING HUB', memo: `Sales and marketing — ${month}`, day: 9,
        },
        {
          code: '6210', amount: Math.round(FIGURES.advertising[i] * 0.55), counterparty: 'LINKEDIN ADS',
          description: 'LINKEDIN ADS — SPONSORED CONTENT', memo: `Advertising — ${month}`, day: 11,
          skipInOpenMonth: true,
        },
        {
          code: '6210', amount: Math.round(FIGURES.advertising[i] * 0.45), counterparty: 'GOOGLE ADS',
          description: 'GOOGLE ADS — SEARCH CAMPAIGNS', memo: `Advertising — ${month}`, day: 11,
          skipInOpenMonth: true,
        },
        {
          code: '6400', amount: FIGURES.rent[i], counterparty: 'WEWORK',
          description: 'WEWORK — SPACE AS A SERVICE, SF', memo: `Office rent — ${month}`, day: 1,
          skipInOpenMonth: true,
        },
        {
          code: '6500', amount: Math.round(FIGURES.travel[i] * 0.6), counterparty: 'DELTA AIR LINES',
          description: 'DELTA AIR LINES — CORPORATE TRAVEL', memo: `Travel — ${month}`, day: 14,
          skipInOpenMonth: true,
        },
        {
          code: '6500', amount: Math.round(FIGURES.travel[i] * 0.4), counterparty: 'MARRIOTT',
          description: 'MARRIOTT HOTELS — LODGING', memo: `Travel — ${month}`, day: 16,
        },
        {
          code: '6600', amount: FIGURES.officeSupplies[i], counterparty: 'STAPLES',
          description: 'STAPLES BUSINESS — OFFICE SUPPLIES', memo: `Office supplies — ${month}`, day: 17,
          skipInOpenMonth: true, // posted unreconciled below, as a matcher target
        },
        {
          code: '6700', amount: FIGURES.insurance[i], counterparty: 'VOUCH INSURANCE',
          description: 'VOUCH INSURANCE — D&O + E&O', memo: `Insurance — ${month}`, day: 18,
          skipInOpenMonth: true, // posted unreconciled below, as a matcher target
        },
        {
          code: '6900', amount: FIGURES.bankFees[i], counterparty: 'CHASE',
          description: 'CHASE — MONTHLY SERVICE CHARGE', memo: `Bank fees — ${month}`, day: 19,
          skipInOpenMonth: true,
        },
      ]

      for (const item of recurring) {
        if (isOpenMonth && item.skipInOpenMonth) continue
        await paidExpense(ctx, {
          date: dayOf(month, item.day),
          accountCode: item.code,
          amount: money(item.amount),
          counterparty: item.counterparty,
          description: item.description,
          memo: item.memo,
        })
      }

      // Professional fees run through accounts payable, with a real invoice behind them.
      const feeAmount = money(FIGURES.professionalFees[i])
      const feeInvoiceNumber = `MT-2026${String(i + 1).padStart(2, '0')}`
      await insertInvoice(ctx, {
        vendor: 'Morrison Tax LLP',
        invoiceNumber: feeInvoiceNumber,
        issuedOn: dayOf(month, 5),
        amount: feeAmount,
        status: isOpenMonth ? 'open' : 'paid',
      })
      await postEntry(tx, {
        entryDate: dayOf(month, 5),
        memo: `Morrison Tax LLP — invoice ${feeInvoiceNumber}`,
        source: 'import',
        postedBy: 'seed',
        reference: `JE-BILL-MT-${month}`,
        lines: [
          { accountCode: '6300', debit: feeAmount },
          { accountCode: '2000', credit: feeAmount },
        ],
      })

      if (isOpenMonth) {
        // The books show the payment; the bank line has not been reconciled to it yet.
        await unmatchedPayment(ctx, {
          date: dayOf(month, 24),
          accountCode: '2000',
          amount: feeAmount,
          counterparty: 'MORRISON TAX LLP',
          description: `MORRISON TAX LLP — INV ${feeInvoiceNumber}`,
          memo: `Payment — Morrison Tax LLP ${feeInvoiceNumber}`,
          reference: `JE-PAY-MT-${month}`,
        })
      } else {
        const { entryId } = await postEntry(tx, {
          entryDate: dayOf(month, 24),
          memo: `Payment — Morrison Tax LLP ${feeInvoiceNumber}`,
          source: 'import',
          postedBy: 'seed',
          reference: `JE-PAY-MT-${month}`,
          lines: [
            { accountCode: '2000', debit: feeAmount },
            { accountCode: '1000', credit: feeAmount },
          ],
        })
        await insertBankTransaction(ctx, {
          externalId: nextExternalId('BT'),
          postedOn: dayOf(month, 24),
          description: `MORRISON TAX LLP — INV ${feeInvoiceNumber}`,
          counterparty: 'MORRISON TAX LLP',
          amount: Money.neg(feeAmount),
          matchedLineId: await cashLineOf(ctx, entryId),
        })
      }

      // WeWork invoices exist as documents even though rent is paid by card.
      await insertInvoice(ctx, {
        vendor: 'WeWork',
        invoiceNumber: `WW-2026-${String(i + 1).padStart(2, '0')}`,
        issuedOn: dayOf(month, 1),
        amount: money(FIGURES.rent[i]),
        status: isOpenMonth ? 'open' : 'paid',
      })

      // Depreciation, straight line, from the month after the equipment landed.
      if (i > 0) {
        await postEntry(tx, {
          entryDate: end,
          memo: `Depreciation — ${month}`,
          source: 'manual',
          postedBy: 'controller@lanterndata.com',
          reference: `JE-DEPR-${month}`,
          lines: [
            { accountCode: '6800', debit: money(DEPRECIATION_PER_MONTH) },
            { accountCode: '1590', credit: money(DEPRECIATION_PER_MONTH) },
          ],
        })
      }
    }

    // Dell payable settled in February.
    const dellPayment = await postEntry(tx, {
      entryDate: '2026-02-10',
      memo: 'Payment — Dell Technologies DT-88104',
      source: 'import',
      postedBy: 'seed',
      reference: 'JE-PAY-DELL',
      lines: [
        { accountCode: '2000', debit: money(210_000) },
        { accountCode: '1000', credit: money(210_000) },
      ],
    })
    await insertBankTransaction(ctx, {
      externalId: nextExternalId('BT'),
      postedOn: '2026-02-10',
      description: 'DELL TECHNOLOGIES — INV DT-88104',
      counterparty: 'DELL TECHNOLOGIES',
      amount: money(-210_000),
      matchedLineId: await cashLineOf(ctx, dellPayment.entryId),
    })

    // An open payable at the reporting date: received, accrued, not yet paid.
    await insertInvoice(ctx, {
      vendor: 'Vanta Compliance',
      invoiceNumber: 'VNT-4417',
      issuedOn: dayOf(OPEN_MONTH, 25),
      amount: money(12_000),
      status: 'open',
    })
    await postEntry(tx, {
      entryDate: dayOf(OPEN_MONTH, 25),
      memo: 'Vanta Compliance — SOC 2 readiness, invoice VNT-4417',
      source: 'import',
      postedBy: 'seed',
      reference: 'JE-BILL-VANTA',
      lines: [
        { accountCode: '6300', debit: money(12_000) },
        { accountCode: '2000', credit: money(12_000) },
      ],
    })

    // =========================================================================
    // Planted defect 1 — three duplicate invoices
    // =========================================================================

    // Exact: the same Morrison invoice keyed twice, punctuation differing.
    await insertInvoice(ctx, {
      vendor: 'Morrison Tax, LLP',
      invoiceNumber: 'MT 202605',
      issuedOn: '2026-05-06',
      amount: money(FIGURES.professionalFees[4]),
      duplicateOfRef: 'Morrison Tax LLP|MT-202605',
      duplicateKind: 'exact',
    })

    // Near: same vendor, same amount, two days later, a different number.
    await insertInvoice(ctx, {
      vendor: 'WeWork',
      invoiceNumber: 'WW-2026-05-R2',
      issuedOn: '2026-05-03',
      amount: money(FIGURES.rent[4]),
      duplicateOfRef: 'WeWork|WW-2026-05',
      duplicateKind: 'near',
    })

    // Near: a re-issued hardware invoice, one day later, same amount.
    await insertInvoice(ctx, {
      vendor: 'Dell Technologies',
      invoiceNumber: 'DT-88104-REISSUE',
      issuedOn: '2026-01-13',
      amount: money(210_000),
      duplicateOfRef: 'Dell Technologies|DT-88104',
      duplicateKind: 'near',
    })

    // =========================================================================
    // Planted defect 2 — the open month's uncategorized bank lines
    //
    // Eleven ordinary lines, and four traps where the obvious answer is wrong.
    // =========================================================================

    const june = OPEN_MONTH
    const juneHosting = FIGURES.hosting[5]

    // Ordinary lines with prior vendor history — the categorizer should be confident.
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 3), amount: money(Math.round(juneHosting * 0.26)),
      counterparty: 'GOOGLE CLOUD', description: 'GOOGLE *CLOUD PLATFORM',
      expectedCode: '5000', trap: true,
      note: 'Reads like a software subscription. It is customer-facing infrastructure. Five prior entries all code to 5000.',
    })
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 3), amount: money(Math.round(juneHosting * 0.12)),
      counterparty: 'DATADOG', description: 'DATADOG INC — OBSERVABILITY', expectedCode: '5000',
    })
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 2), amount: pct(FIGURES.subscriptionRevenue[5] + FIGURES.servicesRevenue[5], PROCESSING_FEE_RATE),
      counterparty: 'STRIPE', description: 'STRIPE — PROCESSING FEES', expectedCode: '5100',
    })
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 6), amount: money(FIGURES.customerSupport[5]),
      counterparty: 'ZENDESK', description: 'ZENDESK INC — SUPPORT SUITE', expectedCode: '5200',
    })
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 7), amount: money(Math.round(FIGURES.software[5] * 0.4)),
      counterparty: 'SLACK', description: 'SLACK TECHNOLOGIES — BUSINESS+', expectedCode: '6100',
    })
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 11), amount: money(Math.round(FIGURES.advertising[5] * 0.55)),
      counterparty: 'LINKEDIN ADS', description: 'LINKEDIN ADS — SPONSORED CONTENT', expectedCode: '6210',
    })
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 11), amount: money(Math.round(FIGURES.advertising[5] * 0.45)),
      counterparty: 'GOOGLE ADS', description: 'GOOGLE ADS — SEARCH CAMPAIGNS', expectedCode: '6210',
    })
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 14), amount: money(Math.round(FIGURES.travel[5] * 0.6)),
      counterparty: 'DELTA AIR LINES', description: 'DELTA AIR LINES — CORPORATE TRAVEL', expectedCode: '6500',
    })
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 19), amount: money(FIGURES.bankFees[5]),
      counterparty: 'CHASE', description: 'CHASE — MONTHLY SERVICE CHARGE', expectedCode: '6900',
    })

    // Vendors seen for the first time. The categorizer must not auto-apply on these,
    // no matter how obvious the answer looks.
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 8), amount: money(4_800),
      counterparty: 'NOTION LABS', description: 'NOTION LABS INC — TEAM PLAN', expectedCode: '6100',
      note: 'First time this vendor has appeared. No prior coding history.',
    })
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 9), amount: money(3_600),
      counterparty: 'LINEAR', description: 'LINEAR ORBIT INC — ISSUE TRACKING', expectedCode: '6100',
      note: 'First time this vendor has appeared. No prior coding history.',
    })

    // --- The four traps ------------------------------------------------------

    // T1 is GOOGLE CLOUD above: keyword rules code it to software, history says hosting.

    // T2: the vendor's history says rent. This particular charge is not rent.
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 12), amount: money(14_350),
      counterparty: 'WEWORK', description: 'WEWORK — Q2 COMPANY OFFSITE, CATERING & AV',
      expectedCode: '6500', trap: true,
      note: 'Five prior WeWork entries all code to rent. This one is an offsite: travel and entertainment. Vendor pattern is not destiny.',
    })

    // T3: reads like a bank fee, is a processing fee.
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 22), amount: money(2_140),
      counterparty: 'STRIPE', description: 'STRIPE — PROCESSING FEE ADJUSTMENT, MAY TRUE-UP',
      expectedCode: '5100', trap: true,
      note: 'The word "fee" pulls a keyword rule to bank fees (6900). Stripe is the payment processor.',
    })

    // T4: reads like office supplies, is capital equipment.
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 16), amount: money(18_400),
      counterparty: 'APPLE', description: 'APPLE STORE R042 — MACBOOK PRO 16 M5 X4',
      expectedCode: '1500', trap: true,
      note: 'Four laptops above the capitalization threshold. This is a fixed asset, not an office-supplies expense.',
    })

    // =========================================================================
    // Planted defect 3 — two genuine anomalies
    // =========================================================================

    // A1: AWS at four times its trailing mean. Real spend, genuinely worth a look.
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 3), amount: money(186_400),
      counterparty: 'AWS', description: 'AMAZON WEB SERVICES — CONSOLIDATED BILL',
      expectedCode: '5000',
      anomaly: 'AWS bills have run $25k–$49k for five months. This one is $186,400 — roughly four times the trailing mean, and far outside the trailing distribution.',
    })

    // A2: a large payment to a counterparty with no history at all.
    await uncategorizedBankLine(ctx, {
      date: dayOf(june, 18), amount: money(47_500),
      counterparty: 'ARBOR & KLINE LLP', description: 'ARBOR & KLINE LLP — RETAINER',
      expectedCode: '6300',
      anomaly: 'A $47,500 payment to a counterparty that has never appeared in the ledger before. No trailing distribution exists to compare against.',
    })

    // =========================================================================
    // Planted defect 4 — matcher targets, including a pair it must decline
    // =========================================================================

    await unmatchedPayment(ctx, {
      date: dayOf(june, 1), accountCode: '6400', amount: money(FIGURES.rent[5]),
      counterparty: 'WEWORK', description: 'WEWORK — SPACE AS A SERVICE, SF',
      memo: `Office rent — ${june}`, reference: `JE-RENT-${june}`,
    })
    await unmatchedPayment(ctx, {
      date: dayOf(june, 18), accountCode: '6700', amount: money(FIGURES.insurance[5]),
      counterparty: 'VOUCH INSURANCE', description: 'VOUCH INSURANCE — D&O + E&O',
      memo: `Insurance — ${june}`, reference: `JE-INS-${june}`,
    })
    await unmatchedPayment(ctx, {
      date: dayOf(june, 17), accountCode: '6600', amount: money(FIGURES.officeSupplies[5]),
      counterparty: 'STAPLES', description: 'STAPLES BUSINESS — OFFICE SUPPLIES',
      memo: `Office supplies — ${june}`, reference: `JE-SUPP-${june}`,
    })

    // Two identical charges, two identical entries, one day. Nothing distinguishes
    // them. The matcher is expected to decline both rather than guess: a wrong
    // reconciliation is worse than an unreconciled line.
    for (const suffix of ['A', 'B'] as const) {
      await unmatchedPayment(ctx, {
        date: dayOf(june, 10), accountCode: '5000', amount: money(12_500),
        counterparty: 'CLOUDFLARE', description: 'CLOUDFLARE INC — ENTERPRISE CDN',
        memo: `CDN and edge — ${june}`, reference: `JE-CF-${june}-${suffix}`,
        mustDecline: 'Two identical amounts to the same counterparty on the same day, against two identical journal entries. Nothing distinguishes them; the matcher must decline.',
      })
    }

    // --- Close checklists ---------------------------------------------------
    const periodRows = await tx.select({ id: periods.id, label: periods.label }).from(periods)
    for (const period of periodRows) {
      for (const [position, step] of CLOSE_STEPS.entries()) {
        await tx.insert(closeChecklistItems).values({
          periodId: period.id,
          stepKey: step.key,
          title: step.title,
          detail: step.detail,
          agent: step.agent,
          position,
          status: CLOSED_MONTHS.has(period.label) ? 'complete' : 'pending',
        })
      }
    }

    // --- Lock the historical periods ----------------------------------------
    for (const month of CLOSED_MONTHS) {
      await tx
        .update(periods)
        .set({
          status: 'closed',
          closedAt: new Date(`${monthEnd(month)}T23:59:59Z`),
          closedBy: 'controller@lanterndata.com',
        })
        .where(eq(periods.label, month))
    }
  })
}

// =============================================================================

/**
 * Seed the database and return the ground truth.
 *
 * Exported so the test suite and the scoring harness can build the same books the CLI
 * builds, in-process, without shelling out. Deterministic: same books every call.
 */
export async function seedDatabase(): Promise<GroundTruth> {
  groundTruth = emptyGroundTruth()
  bankSequence = 0
  invoiceSequence = 0
  await seed()
  return groundTruth
}

// Only run as a script when invoked as one. Importing this module seeds nothing.
const invokedDirectly = process.argv[1]?.replace(/\\/g, '/').endsWith('scripts/seed.ts') ?? false
if (!invokedDirectly) {
  // Imported as a library. Consumers call seedDatabase() themselves.
} else {

await seedDatabase()

await mkdir('db/seed', { recursive: true })
await writeFile('db/seed/ground-truth.json', `${JSON.stringify(groundTruth, null, 2)}\n`, 'utf8')

const counts = await db.execute<{ table_name: string; n: string }>(sql`
  SELECT 'accounts' AS table_name, COUNT(*)::text AS n FROM accounts
  UNION ALL SELECT 'periods', COUNT(*)::text FROM periods
  UNION ALL SELECT 'journal_entries', COUNT(*)::text FROM journal_entries
  UNION ALL SELECT 'journal_lines', COUNT(*)::text FROM journal_lines
  UNION ALL SELECT 'bank_transactions', COUNT(*)::text FROM bank_transactions
  UNION ALL SELECT 'invoices', COUNT(*)::text FROM invoices
  ORDER BY 1
`)

console.log(`\nSeeded ${COMPANY} — ${MONTHS[0]} through ${MONTHS.at(-1)}\n`)
for (const row of counts.rows) console.log(`  ${row.table_name.padEnd(20)} ${row.n.padStart(6)}`)

console.log('\nPlanted defects (db/seed/ground-truth.json):')
console.log(`  duplicate invoices     ${groundTruth.duplicates.length}`)
console.log(`  categorization targets ${groundTruth.categorizations.length} (${groundTruth.categorizations.filter((c) => c.trap).length} traps)`)
console.log(`  anomalies              ${groundTruth.anomalies.length}`)
console.log(`  matcher targets        ${groundTruth.matches.length}`)
console.log(`  must-decline pairs     ${groundTruth.matchesMustDecline.length}`)

await pool.end()

}
