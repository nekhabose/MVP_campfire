import Link from 'next/link'
import { ChevronRight, ShieldCheck } from 'lucide-react'
import { db } from '@/db/client'
import { balanceSheet, incomeStatement, trialBalance, type StatementLine } from '@/lib/ledger/queries'
import { listPeriods } from '@/lib/close/service'
import { formatMonth, monthRange } from '@/lib/dates'
import { Amount, Badge, Card, CardHeader, EmptyState, PageHeader, Table, Td, Th } from '@/components/ui'
import * as Money from '@/lib/money'

export const dynamic = 'force-dynamic'

/** A statement section: rows, then a rule, then the subtotal. Read top to bottom. */
function Section({ title, lines, total }: { title: string; lines: StatementLine[]; total: Money.Money }) {
  return (
    <>
      <tr>
        <td colSpan={2} className="border-b border-line px-4 pb-1.5 pt-4 text-[11.5px] font-medium uppercase tracking-[0.06em] text-ink-faint">
          {title}
        </td>
      </tr>
      {lines.map((line) => (
        <tr key={line.code}>
          <Td>
            <span className="tnum mr-2.5 text-ink-faint">{line.code}</span>
            {line.name}
          </Td>
          <Td align="right">
            <Amount value={line.amount} parens />
          </Td>
        </tr>
      ))}
      <tr>
        <Td className="font-medium">Total {title.toLowerCase()}</Td>
        <Td align="right" className="font-medium">
          <Amount value={total} parens />
        </Td>
      </tr>
    </>
  )
}

export default async function LedgerPage(props: { searchParams: Promise<{ period?: string }> }) {
  const { period: requested } = await props.searchParams
  const periods = await listPeriods()

  if (periods.length === 0) {
    return (
      <>
        <PageHeader title="Ledger" />
        <Card>
          <EmptyState title="No books yet">
            Run <code className="font-mono text-[12.5px]">npm run db:setup</code> to create the chart of accounts and
            seed six months of transactions.
          </EmptyState>
        </Card>
      </>
    )
  }

  const period = periods.find((p) => p.label === requested) ?? periods[0]!
  const range = monthRange(period.label)

  const [tb, is, bs] = await Promise.all([
    trialBalance(db, period.endsOn),
    incomeStatement(db, range.from, range.to),
    balanceSheet(db, period.endsOn),
  ])

  return (
    <>
      <PageHeader
        title="Ledger"
        description={`Trial balance and statements as of ${formatMonth(period.label)}. Debits and credits are columns, never a sign; every figure below is a sum of them.`}
        action={
          <nav className="flex flex-wrap gap-1.5">
            {periods.map((p) => (
              <Link
                key={p.id}
                href={{ pathname: "/ledger", query: { period: p.label } }}
                className={
                  p.label === period.label
                    ? 'rounded-md bg-moss px-2.5 py-1 text-[12.5px] font-medium text-cream'
                    : 'rounded-md border border-line bg-surface px-2.5 py-1 text-[12.5px] font-medium text-ink-muted hover:bg-surface-muted'
                }
              >
                {p.label}
              </Link>
            ))}
          </nav>
        }
      />

      <Card className="mb-6">
        <CardHeader
          title="Trial balance"
          subtitle={`Cumulative through ${period.endsOn}. Every account with a non-zero balance.`}
          action={
            tb.balanced ? (
              <Badge tone="positive">
                <ShieldCheck className="size-3" /> Balanced
              </Badge>
            ) : (
              <Badge tone="critical">Out by {Money.format(tb.outOfBalanceBy)}</Badge>
            )
          }
        />
        <Table>
          <thead>
            <tr>
              <Th>Account</Th>
              <Th align="right">Debit</Th>
              <Th align="right">Credit</Th>
            </tr>
          </thead>
          <tbody>
            {tb.rows.map((row) => (
              <tr key={row.code} className="group hover:bg-surface-sunken/50">
                <Td>
                  {/* The row is a drill-down. Every figure here decomposes into lines. */}
                  <Link
                    href={{ pathname: `/ledger/${row.code}`, query: { period: period.label } }}
                    className="flex items-center gap-2.5 hover:text-ember"
                  >
                    <span className="tnum text-ink-faint">{row.code}</span>
                    <span className="group-hover:underline">{row.name}</span>
                    {row.isContra ? <Badge>contra</Badge> : null}
                    <ChevronRight className="size-3.5 shrink-0 text-ink-faint opacity-0 transition-opacity group-hover:opacity-100" />
                  </Link>
                </Td>
                <Td align="right">{row.debit === Money.ZERO ? <span className="text-ink-faint">—</span> : <Amount value={row.debit} />}</Td>
                <Td align="right">{row.credit === Money.ZERO ? <span className="text-ink-faint">—</span> : <Amount value={row.credit} />}</Td>
              </tr>
            ))}
            <tr className="bg-surface-sunken">
              <Td className="font-semibold">Total</Td>
              <Td align="right" className="font-semibold">
                <Amount value={tb.totalDebits} />
              </Td>
              <Td align="right" className="font-semibold">
                <Amount value={tb.totalCredits} />
              </Td>
            </tr>
          </tbody>
        </Table>
      </Card>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader title="Income statement" subtitle={formatMonth(period.label)} />
          <Table>
            <tbody>
              <Section title="Revenue" lines={is.revenue} total={is.totalRevenue} />
              <Section title="Cost of revenue" lines={is.costOfRevenue} total={is.totalCostOfRevenue} />
              <tr className="bg-surface-sunken">
                <Td className="font-semibold">Gross profit</Td>
                <Td align="right" className="font-semibold">
                  <Amount value={is.grossProfit} parens />
                </Td>
              </tr>
              <Section title="Operating expenses" lines={is.operatingExpenses} total={is.totalOperatingExpenses} />
              <tr className="bg-lime-wash">
                <Td className="font-semibold">Net income</Td>
                <Td align="right" className="font-semibold">
                  <Amount value={is.netIncome} parens />
                </Td>
              </tr>
            </tbody>
          </Table>
        </Card>

        <Card>
          <CardHeader
            title="Balance sheet"
            subtitle={`As of ${period.endsOn}`}
            action={bs.balanced ? <Badge tone="positive">A = L + E</Badge> : <Badge tone="critical">Unbalanced</Badge>}
          />
          <Table>
            <tbody>
              <Section title="Assets" lines={bs.assets} total={bs.totalAssets} />
              <Section title="Liabilities" lines={bs.liabilities} total={bs.totalLiabilities} />
              <Section title="Equity" lines={bs.equity} total={bs.totalContributedEquity} />
              <tr>
                <Td>Current-year earnings</Td>
                <Td align="right">
                  <Amount value={bs.currentYearEarnings} parens />
                </Td>
              </tr>
              <tr className="bg-lime-wash">
                <Td className="font-semibold">Liabilities + equity</Td>
                <Td align="right" className="font-semibold">
                  <Amount value={Money.add(bs.totalLiabilities, bs.totalEquity)} parens />
                </Td>
              </tr>
            </tbody>
          </Table>
          <p className="border-t border-line px-4 py-2.5 text-[12px] text-ink-faint">
            Current-year earnings are computed from revenue less expense since January 1 — nothing has been closed into
            retained earnings, and the equation only holds once they are carried into equity.
          </p>
        </Card>
      </div>
    </>
  )
}
