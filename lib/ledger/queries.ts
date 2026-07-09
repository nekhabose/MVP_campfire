/**
 * Every number in this product is produced here.
 *
 * The model never does arithmetic and never invents a figure. It receives totals that
 * Postgres already computed and supplies judgment and prose about them. These
 * functions are the sole source of truth — the ledger views, the flux analyst's
 * inputs, and the Ask agent's read-only tools all call into this file.
 *
 * Sign convention: an account's *signed balance* is taken from its TYPE, not from its
 * `normal_balance` column. Assets and expenses are debit-minus-credit; liabilities,
 * equity, and revenue are credit-minus-debit. Contra accounts then net correctly with
 * no special-casing at all — accumulated depreciation naturally carries a negative
 * asset balance, sales discounts a negative revenue balance.
 */
import { sql } from 'drizzle-orm'
import type { Queryable } from '@/db/client'
import * as Money from '@/lib/money'
import type { AccountType } from '@/db/schema'

// The signed-balance expression, written once and reused by every aggregate below.
const SIGNED_BALANCE = sql<string>`
  SUM(
    CASE WHEN a.type IN ('asset', 'expense')
      THEN l.debit - l.credit
      ELSE l.credit - l.debit
    END
  )
`

export interface TrialBalanceRow {
  accountId: string
  code: string
  name: string
  type: AccountType
  isContra: boolean
  debit: Money.Money
  credit: Money.Money
  /** Positive means the account sits on its natural side. */
  balance: Money.Money
}

export interface TrialBalance {
  asOf: string
  rows: TrialBalanceRow[]
  totalDebits: Money.Money
  totalCredits: Money.Money
  /** `totalDebits - totalCredits`. Anything but zero is a bug in the ledger. */
  outOfBalanceBy: Money.Money
  balanced: boolean
}

/**
 * Trial balance as of a date, inclusive. Cumulative from the beginning of the ledger:
 * a trial balance is a snapshot of every account's standing balance, not a period flow.
 */
export async function trialBalance(tx: Queryable, asOf: string): Promise<TrialBalance> {
  const { rows } = await tx.execute<{
    account_id: string
    code: string
    name: string
    type: AccountType
    is_contra: boolean
    debit: string
    credit: string
    balance: string
  }>(sql`
    SELECT
      a.id AS account_id, a.code, a.name, a.type, a.is_contra,
      COALESCE(SUM(l.debit), 0)  AS debit,
      COALESCE(SUM(l.credit), 0) AS credit,
      COALESCE(${SIGNED_BALANCE}, 0) AS balance
    FROM accounts a
    LEFT JOIN journal_lines l ON l.account_id = a.id
    LEFT JOIN journal_entries e ON e.id = l.entry_id AND e.entry_date <= ${asOf}
    WHERE l.id IS NULL OR e.id IS NOT NULL
    GROUP BY a.id, a.code, a.name, a.type, a.is_contra
    ORDER BY a.code
  `)

  const mapped: TrialBalanceRow[] = rows.map((r) => ({
    accountId: r.account_id,
    code: r.code,
    name: r.name,
    type: r.type,
    isContra: r.is_contra,
    debit: Money.fromPg(r.debit),
    credit: Money.fromPg(r.credit),
    balance: Money.fromPg(r.balance),
  }))

  const totalDebits = Money.sum(mapped.map((r) => r.debit))
  const totalCredits = Money.sum(mapped.map((r) => r.credit))
  const outOfBalanceBy = Money.sub(totalDebits, totalCredits)

  return {
    asOf,
    rows: mapped,
    totalDebits,
    totalCredits,
    outOfBalanceBy,
    balanced: Money.isZero(outOfBalanceBy),
  }
}

// --- Income statement --------------------------------------------------------

export interface StatementLine {
  code: string
  name: string
  type: AccountType
  amount: Money.Money
}

export interface IncomeStatement {
  from: string
  to: string
  revenue: StatementLine[]
  costOfRevenue: StatementLine[]
  operatingExpenses: StatementLine[]
  totalRevenue: Money.Money
  totalCostOfRevenue: Money.Money
  grossProfit: Money.Money
  totalOperatingExpenses: Money.Money
  operatingIncome: Money.Money
  netIncome: Money.Money
}

/** Cost of revenue is the 5xxx block. Operating expense is 6xxx. */
const isCostOfRevenue = (code: string) => code.startsWith('5')

/** Period flows for revenue and expense accounts, inclusive of both endpoints. */
export async function incomeStatement(tx: Queryable, from: string, to: string): Promise<IncomeStatement> {
  const { rows } = await tx.execute<{ code: string; name: string; type: AccountType; amount: string }>(sql`
    SELECT a.code, a.name, a.type, COALESCE(${SIGNED_BALANCE}, 0) AS amount
    FROM accounts a
    JOIN journal_lines l ON l.account_id = a.id
    JOIN journal_entries e ON e.id = l.entry_id
    WHERE a.type IN ('revenue', 'expense')
      AND e.entry_date BETWEEN ${from} AND ${to}
    GROUP BY a.code, a.name, a.type
    HAVING COALESCE(${SIGNED_BALANCE}, 0) <> 0
    ORDER BY a.code
  `)

  const lines = rows.map((r) => ({
    code: r.code,
    name: r.name,
    type: r.type,
    amount: Money.fromPg(r.amount),
  }))

  const revenue = lines.filter((l) => l.type === 'revenue')
  const expenses = lines.filter((l) => l.type === 'expense')
  const costOfRevenue = expenses.filter((l) => isCostOfRevenue(l.code))
  const operatingExpenses = expenses.filter((l) => !isCostOfRevenue(l.code))

  const totalRevenue = Money.sum(revenue.map((l) => l.amount))
  const totalCostOfRevenue = Money.sum(costOfRevenue.map((l) => l.amount))
  const totalOperatingExpenses = Money.sum(operatingExpenses.map((l) => l.amount))
  const grossProfit = Money.sub(totalRevenue, totalCostOfRevenue)
  const operatingIncome = Money.sub(grossProfit, totalOperatingExpenses)

  return {
    from,
    to,
    revenue,
    costOfRevenue,
    operatingExpenses,
    totalRevenue,
    totalCostOfRevenue,
    grossProfit,
    totalOperatingExpenses,
    operatingIncome,
    netIncome: operatingIncome,
  }
}

// --- Balance sheet -----------------------------------------------------------

export interface BalanceSheet {
  asOf: string
  assets: StatementLine[]
  liabilities: StatementLine[]
  equity: StatementLine[]
  totalAssets: Money.Money
  totalLiabilities: Money.Money
  /** Equity accounts only, before current-year earnings. */
  totalContributedEquity: Money.Money
  /** Revenue less expenses since the start of the fiscal year containing `asOf`. */
  currentYearEarnings: Money.Money
  totalEquity: Money.Money
  /** `totalAssets - (totalLiabilities + totalEquity)`. Must be zero. */
  outOfBalanceBy: Money.Money
  balanced: boolean
}

/**
 * Balance sheet as of a date.
 *
 * Current-year earnings are computed rather than stored: nothing has been closed into
 * retained earnings, so the accounting equation only holds once revenue less expense
 * for the fiscal year is carried into equity. Fiscal year is the calendar year.
 */
export async function balanceSheet(tx: Queryable, asOf: string): Promise<BalanceSheet> {
  const fiscalYearStart = `${asOf.slice(0, 4)}-01-01`

  const { rows } = await tx.execute<{ code: string; name: string; type: AccountType; amount: string }>(sql`
    SELECT a.code, a.name, a.type, COALESCE(${SIGNED_BALANCE}, 0) AS amount
    FROM accounts a
    JOIN journal_lines l ON l.account_id = a.id
    JOIN journal_entries e ON e.id = l.entry_id
    WHERE a.type IN ('asset', 'liability', 'equity')
      AND e.entry_date <= ${asOf}
    GROUP BY a.code, a.name, a.type
    HAVING COALESCE(${SIGNED_BALANCE}, 0) <> 0
    ORDER BY a.code
  `)

  const lines = rows.map((r) => ({
    code: r.code,
    name: r.name,
    type: r.type,
    amount: Money.fromPg(r.amount),
  }))

  const assets = lines.filter((l) => l.type === 'asset')
  const liabilities = lines.filter((l) => l.type === 'liability')
  const equity = lines.filter((l) => l.type === 'equity')

  const pnl = await incomeStatement(tx, fiscalYearStart, asOf)

  const totalAssets = Money.sum(assets.map((l) => l.amount))
  const totalLiabilities = Money.sum(liabilities.map((l) => l.amount))
  const totalContributedEquity = Money.sum(equity.map((l) => l.amount))
  const currentYearEarnings = pnl.netIncome
  const totalEquity = Money.add(totalContributedEquity, currentYearEarnings)
  const outOfBalanceBy = Money.sub(totalAssets, Money.add(totalLiabilities, totalEquity))

  return {
    asOf,
    assets,
    liabilities,
    equity,
    totalAssets,
    totalLiabilities,
    totalContributedEquity,
    currentYearEarnings,
    totalEquity,
    outOfBalanceBy,
    balanced: Money.isZero(outOfBalanceBy),
  }
}

// --- Period-over-period variance (the flux analyst's input) ------------------

export interface Variance {
  code: string
  name: string
  type: AccountType
  current: Money.Money
  prior: Money.Money
  delta: Money.Money
  /** `null` when the prior period was zero — an infinite percentage is not information. */
  pctChange: number | null
  /** Passed the materiality threshold and therefore warrants commentary. */
  material: boolean
}

export interface MaterialityThreshold {
  /** Absolute dollar floor. Below this, nobody cares. */
  absolute: Money.Money
  /** Relative floor, e.g. 0.10 for 10%. */
  relative: number
}

export const DEFAULT_MATERIALITY: MaterialityThreshold = {
  absolute: Money.fromDecimal('5000'),
  relative: 0.1,
}

/**
 * Variance per P&L account between two date ranges.
 *
 * This is the whole point of the "SQL computes, the model explains" split: the flux
 * analyst never sees a raw transaction list and a request to compute a variance. It
 * sees a variance that already exists and is asked why.
 */
export async function periodVariances(
  tx: Queryable,
  current: { from: string; to: string },
  prior: { from: string; to: string },
  materiality: MaterialityThreshold = DEFAULT_MATERIALITY,
): Promise<Variance[]> {
  const { rows } = await tx.execute<{
    code: string
    name: string
    type: AccountType
    current_amount: string
    prior_amount: string
  }>(sql`
    WITH flows AS (
      SELECT
        a.id, a.code, a.name, a.type,
        CASE WHEN a.type IN ('asset', 'expense') THEN l.debit - l.credit ELSE l.credit - l.debit END AS signed,
        e.entry_date
      FROM accounts a
      JOIN journal_lines l ON l.account_id = a.id
      JOIN journal_entries e ON e.id = l.entry_id
      WHERE a.type IN ('revenue', 'expense')
    )
    SELECT
      code, name, type,
      COALESCE(SUM(signed) FILTER (WHERE entry_date BETWEEN ${current.from} AND ${current.to}), 0) AS current_amount,
      COALESCE(SUM(signed) FILTER (WHERE entry_date BETWEEN ${prior.from}   AND ${prior.to}),   0) AS prior_amount
    FROM flows
    GROUP BY code, name, type
    HAVING
      COALESCE(SUM(signed) FILTER (WHERE entry_date BETWEEN ${current.from} AND ${current.to}), 0) <> 0
      OR COALESCE(SUM(signed) FILTER (WHERE entry_date BETWEEN ${prior.from} AND ${prior.to}), 0) <> 0
    ORDER BY code
  `)

  return rows.map((r) => {
    const currentAmount = Money.fromPg(r.current_amount)
    const priorAmount = Money.fromPg(r.prior_amount)
    const delta = Money.sub(currentAmount, priorAmount)
    const pct = Money.pctChange(priorAmount, currentAmount)

    const meetsAbsolute = Money.gte(Money.abs(delta), materiality.absolute)
    const meetsRelative = pct !== null && Math.abs(pct) >= materiality.relative
    // A new account with no prior activity is material if the absolute floor is met.
    const material = meetsAbsolute && (meetsRelative || pct === null)

    return {
      code: r.code,
      name: r.name,
      type: r.type,
      current: currentAmount,
      prior: priorAmount,
      delta,
      pctChange: pct,
      material,
    }
  })
}

/** The transactions driving a variance. Handed to the flux analyst as evidence. */
export interface DriverLine {
  entryId: string
  entryDate: string
  memo: string
  counterparty: string | null
  amount: Money.Money
  source: string
}

export async function varianceDrivers(
  tx: Queryable,
  accountCode: string,
  range: { from: string; to: string },
  limit = 12,
): Promise<DriverLine[]> {
  const { rows } = await tx.execute<{
    entry_id: string
    entry_date: string
    memo: string
    counterparty: string | null
    amount: string
    source: string
  }>(sql`
    SELECT
      e.id AS entry_id, e.entry_date, e.memo, e.source,
      bt.counterparty,
      CASE WHEN a.type IN ('asset', 'expense') THEN l.debit - l.credit ELSE l.credit - l.debit END AS amount
    FROM journal_lines l
    JOIN accounts a ON a.id = l.account_id
    JOIN journal_entries e ON e.id = l.entry_id
    LEFT JOIN bank_transactions bt ON bt.matched_line_id IN (
      SELECT id FROM journal_lines WHERE entry_id = e.id
    )
    WHERE a.code = ${accountCode}
      AND e.entry_date BETWEEN ${range.from} AND ${range.to}
    ORDER BY ABS(l.debit - l.credit) DESC
    LIMIT ${limit}
  `)

  return rows.map((r) => ({
    entryId: r.entry_id,
    entryDate: r.entry_date,
    memo: r.memo,
    counterparty: r.counterparty,
    amount: Money.fromPg(r.amount),
    source: r.source,
  }))
}

// --- Account activity --------------------------------------------------------

export interface ActivityLine {
  lineId: string
  entryId: string
  entryDate: string
  memo: string
  lineMemo: string | null
  debit: Money.Money
  credit: Money.Money
  source: string
  runningBalance: Money.Money
}

export async function accountActivity(
  tx: Queryable,
  accountCode: string,
  range: { from: string; to: string },
  limit = 500,
): Promise<{ code: string; name: string; lines: ActivityLine[]; total: Money.Money }> {
  const { rows } = await tx.execute<{
    line_id: string
    entry_id: string
    entry_date: string
    memo: string
    line_memo: string | null
    debit: string
    credit: string
    source: string
    account_name: string
    running: string
  }>(sql`
    SELECT
      l.id AS line_id, e.id AS entry_id, e.entry_date, e.memo, l.memo AS line_memo,
      l.debit, l.credit, e.source, a.name AS account_name,
      SUM(CASE WHEN a.type IN ('asset', 'expense') THEN l.debit - l.credit ELSE l.credit - l.debit END)
        OVER (ORDER BY e.entry_date, l.id ROWS UNBOUNDED PRECEDING) AS running
    FROM journal_lines l
    JOIN accounts a ON a.id = l.account_id
    JOIN journal_entries e ON e.id = l.entry_id
    WHERE a.code = ${accountCode} AND e.entry_date BETWEEN ${range.from} AND ${range.to}
    ORDER BY e.entry_date, l.id
    LIMIT ${limit}
  `)

  const lines = rows.map((r) => ({
    lineId: r.line_id,
    entryId: r.entry_id,
    entryDate: r.entry_date,
    memo: r.memo,
    lineMemo: r.line_memo,
    debit: Money.fromPg(r.debit),
    credit: Money.fromPg(r.credit),
    source: r.source,
    runningBalance: Money.fromPg(r.running),
  }))

  const [nameRow] = (
    await tx.execute<{ name: string }>(sql`SELECT name FROM accounts WHERE code = ${accountCode}`)
  ).rows

  return {
    code: accountCode,
    name: nameRow?.name ?? accountCode,
    lines,
    total: lines.length ? lines[lines.length - 1]!.runningBalance : Money.ZERO,
  }
}

// --- Vendor spend ------------------------------------------------------------

export interface VendorSpendMonth {
  month: string
  amount: Money.Money
  transactionCount: number
}

export async function vendorSpend(
  tx: Queryable,
  vendor: string,
  range: { from: string; to: string },
): Promise<{ vendor: string; total: Money.Money; byMonth: VendorSpendMonth[] }> {
  const { rows } = await tx.execute<{ month: string; amount: string; txn_count: string }>(sql`
    SELECT
      to_char(date_trunc('month', posted_on), 'YYYY-MM') AS month,
      SUM(ABS(amount)) AS amount,
      COUNT(*) AS txn_count
    FROM bank_transactions
    WHERE counterparty ILIKE ${`%${vendor}%`}
      AND amount < 0
      AND posted_on BETWEEN ${range.from} AND ${range.to}
    GROUP BY 1
    ORDER BY 1
  `)

  const byMonth = rows.map((r) => ({
    month: r.month,
    amount: Money.fromPg(r.amount),
    transactionCount: Number(r.txn_count),
  }))

  return { vendor, total: Money.sum(byMonth.map((m) => m.amount)), byMonth }
}

// --- Trailing distribution (the anomaly detector's input) --------------------

export interface TrailingStats {
  counterparty: string
  sampleSize: number
  mean: Money.Money
  median: Money.Money
  stddev: Money.Money
  min: Money.Money
  max: Money.Money
  p95: Money.Money
}

/**
 * Trailing-twelve-month distribution of outflows to a counterparty, ending the day
 * before `before`. The anomaly detector gets these numbers already computed and is
 * asked only whether the transaction in front of it deserves a human's attention.
 */
export async function trailingStats(
  tx: Queryable,
  counterparty: string,
  before: string,
): Promise<TrailingStats | null> {
  const { rows } = await tx.execute<{
    n: string
    mean: string | null
    median: string | null
    stddev: string | null
    min: string | null
    max: string | null
    p95: string | null
  }>(sql`
    -- Statistical aggregates carry more precision than numeric(20,4). These are
    -- descriptive statistics, not ledger money, so rounding them to the money scale
    -- is safe — and it keeps Money.fromPg from rejecting them, as it should.
    SELECT
      COUNT(*) AS n,
      ROUND(AVG(ABS(amount)), 4)                                             AS mean,
      ROUND(PERCENTILE_CONT(0.5)  WITHIN GROUP (ORDER BY ABS(amount))::numeric, 4) AS median,
      ROUND(COALESCE(STDDEV_SAMP(ABS(amount)), 0), 4)                        AS stddev,
      MIN(ABS(amount))                                                       AS min,
      MAX(ABS(amount))                                                       AS max,
      ROUND(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY ABS(amount))::numeric, 4) AS p95
    FROM bank_transactions
    WHERE counterparty = ${counterparty}
      AND amount < 0
      AND posted_on < ${before}
      AND posted_on >= (${before}::date - INTERVAL '12 months')
  `)

  const row = rows[0]
  if (!row || Number(row.n) === 0) return null

  return {
    counterparty,
    sampleSize: Number(row.n),
    mean: Money.fromPg(row.mean),
    median: Money.fromPg(row.median),
    stddev: Money.fromPg(row.stddev),
    min: Money.fromPg(row.min),
    max: Money.fromPg(row.max),
    p95: Money.fromPg(row.p95),
  }
}

/** How a counterparty's prior transactions were coded. Drives the categorizer's confidence. */
export interface VendorCodingHistory {
  counterparty: string
  /** Sorted by frequency, descending. */
  codings: { code: string; name: string; count: number }[]
  totalCoded: number
}

export async function vendorCodingHistory(
  tx: Queryable,
  counterparty: string,
): Promise<VendorCodingHistory> {
  const { rows } = await tx.execute<{ code: string; name: string; n: string }>(sql`
    SELECT a.code, a.name, COUNT(*) AS n
    FROM bank_transactions bt
    JOIN journal_lines cash_line ON cash_line.id = bt.matched_line_id
    JOIN journal_lines other_line
      ON other_line.entry_id = cash_line.entry_id AND other_line.id <> cash_line.id
    JOIN accounts a ON a.id = other_line.account_id
    WHERE bt.counterparty = ${counterparty}
      AND bt.status IN ('matched', 'categorized')
      AND a.code <> ${'1000'}
    GROUP BY a.code, a.name
    ORDER BY COUNT(*) DESC, a.code
  `)

  const codings = rows.map((r) => ({ code: r.code, name: r.name, count: Number(r.n) }))
  return {
    counterparty,
    codings,
    totalCoded: codings.reduce((sum, c) => sum + c.count, 0),
  }
}

// --- Small helpers used across the UI ---------------------------------------

export interface MonthlyPoint {
  month: string
  revenue: Money.Money
  expenses: Money.Money
  netIncome: Money.Money
}

/** Monthly revenue / expense / net income series. Powers the dashboard chart. */
export async function monthlySeries(tx: Queryable, from: string, to: string): Promise<MonthlyPoint[]> {
  const { rows } = await tx.execute<{ month: string; revenue: string; expenses: string }>(sql`
    SELECT
      to_char(date_trunc('month', e.entry_date), 'YYYY-MM') AS month,
      COALESCE(SUM(l.credit - l.debit) FILTER (WHERE a.type = 'revenue'), 0) AS revenue,
      COALESCE(SUM(l.debit - l.credit) FILTER (WHERE a.type = 'expense'), 0) AS expenses
    FROM journal_lines l
    JOIN accounts a ON a.id = l.account_id
    JOIN journal_entries e ON e.id = l.entry_id
    WHERE a.type IN ('revenue', 'expense') AND e.entry_date BETWEEN ${from} AND ${to}
    GROUP BY 1
    ORDER BY 1
  `)

  return rows.map((r) => {
    const revenue = Money.fromPg(r.revenue)
    const expenses = Money.fromPg(r.expenses)
    return { month: r.month, revenue, expenses, netIncome: Money.sub(revenue, expenses) }
  })
}
