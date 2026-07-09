/**
 * The chart of accounts for a mid-stage SaaS company.
 *
 * Sign conventions are the part that quietly ruins an accounting system, so they are
 * declared once here and enforced by a CHECK constraint in the database. Assets and
 * expenses are debit-normal. Liabilities, equity, and revenue are credit-normal. A
 * contra account inverts its family's normal balance and is flagged as such.
 */
import type { AccountType } from '@/db/schema'

export interface AccountDef {
  code: string
  name: string
  type: AccountType
  /** Contra accounts carry the opposite normal balance to their type. */
  isContra?: boolean
  parent?: string
  description?: string
}

export const CHART_OF_ACCOUNTS: readonly AccountDef[] = [
  // --- Assets ---------------------------------------------------------------
  { code: '1000', name: 'Cash — Operating', type: 'asset', description: 'Primary operating bank account.' },
  { code: '1010', name: 'Cash — Payroll', type: 'asset', description: 'Segregated payroll funding account.' },
  { code: '1100', name: 'Accounts Receivable', type: 'asset', description: 'Amounts billed and not yet collected.' },
  { code: '1200', name: 'Prepaid Expenses', type: 'asset', description: 'Costs paid in advance of the benefit period.' },
  { code: '1500', name: 'Computer Equipment', type: 'asset', description: 'Capitalized hardware, at cost.' },
  {
    code: '1590',
    name: 'Accumulated Depreciation',
    type: 'asset',
    isContra: true,
    parent: '1500',
    description: 'Contra asset. Credit-normal. Offsets computer equipment at cost.',
  },

  // --- Liabilities ----------------------------------------------------------
  { code: '2000', name: 'Accounts Payable', type: 'liability', description: 'Vendor invoices received and unpaid.' },
  { code: '2100', name: 'Accrued Liabilities', type: 'liability', description: 'Expenses incurred but not yet invoiced.' },
  { code: '2200', name: 'Deferred Revenue', type: 'liability', description: 'Cash collected ahead of delivery.' },
  { code: '2300', name: 'Credit Card Payable', type: 'liability', description: 'Corporate card balance.' },

  // --- Equity ---------------------------------------------------------------
  { code: '3000', name: 'Common Stock', type: 'equity' },
  { code: '3100', name: 'Additional Paid-In Capital', type: 'equity' },
  { code: '3900', name: 'Retained Earnings', type: 'equity' },

  // --- Revenue --------------------------------------------------------------
  { code: '4000', name: 'Subscription Revenue', type: 'revenue', description: 'Recurring platform subscriptions.' },
  { code: '4100', name: 'Professional Services Revenue', type: 'revenue', description: 'Implementation and onboarding.' },
  {
    code: '4900',
    name: 'Sales Discounts',
    type: 'revenue',
    isContra: true,
    parent: '4000',
    description: 'Contra revenue. Debit-normal. Reduces gross subscription revenue.',
  },

  // --- Cost of revenue ------------------------------------------------------
  { code: '5000', name: 'Hosting & Infrastructure', type: 'expense', description: 'Cloud compute, storage, egress, CDN.' },
  { code: '5100', name: 'Payment Processing Fees', type: 'expense', description: 'Card and ACH processing costs.' },
  { code: '5200', name: 'Customer Support', type: 'expense', description: 'Support tooling and outsourced tiers.' },

  // --- Operating expenses ---------------------------------------------------
  { code: '6000', name: 'Salaries & Wages', type: 'expense' },
  { code: '6010', name: 'Payroll Taxes & Benefits', type: 'expense' },
  { code: '6100', name: 'Software Subscriptions', type: 'expense', description: 'Internal SaaS tooling. Not customer-facing infrastructure.' },
  { code: '6200', name: 'Sales & Marketing', type: 'expense' },
  { code: '6210', name: 'Advertising', type: 'expense', parent: '6200' },
  { code: '6300', name: 'Professional Fees', type: 'expense', description: 'Legal, audit, tax, and outside consultants.' },
  { code: '6400', name: 'Rent & Facilities', type: 'expense' },
  { code: '6500', name: 'Travel & Entertainment', type: 'expense' },
  { code: '6600', name: 'Office Supplies', type: 'expense' },
  { code: '6700', name: 'Insurance', type: 'expense' },
  { code: '6800', name: 'Depreciation Expense', type: 'expense' },
  { code: '6900', name: 'Bank Fees', type: 'expense' },
] as const

/** Accounts an agent is allowed to code a transaction into. Never cash, equity, or AR. */
export const CATEGORIZABLE_CODES: readonly string[] = [
  '5000', '5100', '5200',
  '6000', '6010', '6100', '6200', '6210', '6300', '6400', '6500', '6600', '6700', '6900',
  '1200', '1500',
]

/** The bank account every categorized transaction settles against. */
export const OPERATING_CASH_CODE = '1000'

export function normalBalanceFor(def: AccountDef): 'debit' | 'credit' {
  const debitNormal = def.type === 'asset' || def.type === 'expense'
  const isDebit = def.isContra ? !debitNormal : debitNormal
  return isDebit ? 'debit' : 'credit'
}

const BY_CODE = new Map(CHART_OF_ACCOUNTS.map((a) => [a.code, a]))

export function accountDef(code: string): AccountDef {
  const def = BY_CODE.get(code)
  if (!def) throw new Error(`unknown account code: ${code}`)
  return def
}

/**
 * The same lookup, for callers holding a code they have not validated — a URL segment,
 * say. Internal callers should keep using `accountDef`, which throws, because for them an
 * unknown code is a bug rather than a 404.
 */
export function findAccountDef(code: string): AccountDef | undefined {
  return BY_CODE.get(code)
}

/** Statement placement. Revenue and expense roll into the P&L; the rest into the balance sheet. */
export function isIncomeStatementAccount(type: AccountType): boolean {
  return type === 'revenue' || type === 'expense'
}
