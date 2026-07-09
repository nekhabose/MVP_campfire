import Link from 'next/link'
import { notFound } from 'next/navigation'
import { ArrowLeft } from 'lucide-react'
import { db } from '@/db/client'
import { accountActivity } from '@/lib/ledger/queries'
import { findAccountDef } from '@/lib/ledger/chart'
import { listPeriods } from '@/lib/close/service'
import { formatDate, formatMonth, monthRange } from '@/lib/dates'
import { Amount, Badge, Card, CardHeader, EmptyState, PageHeader, Table, Td, Th } from '@/components/ui'
import * as Money from '@/lib/money'

export const dynamic = 'force-dynamic'

/** Where an entry came from. The reviewer should never have to ask. */
function SourceBadge({ source }: { source: string }) {
  if (source === 'agent') return <Badge tone="agent">agent</Badge>
  if (source === 'import') return <Badge tone="neutral">import</Badge>
  return <Badge tone="neutral">manual</Badge>
}

export default async function AccountPage(props: {
  params: Promise<{ code: string }>
  searchParams: Promise<{ period?: string }>
}) {
  const { code } = await props.params
  const { period: requested } = await props.searchParams

  if (!findAccountDef(code)) notFound()

  const periods = await listPeriods()
  const period = periods.find((p) => p.label === requested) ?? periods[0]
  if (!period) notFound()

  const range = monthRange(period.label)
  const activity = await accountActivity(db, code, range)

  return (
    <>
      <Link
        href={{ pathname: '/ledger', query: { period: period.label } }}
        className="mb-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-muted hover:text-ink"
      >
        <ArrowLeft className="size-3.5" /> Back to the trial balance
      </Link>

      <PageHeader
        title={`${activity.code} · ${activity.name}`}
        description={`Every line posted to this account in ${formatMonth(period.label)}, oldest first. The running balance is the account's own, cumulative through the period.`}
        action={
          <nav className="flex flex-wrap gap-1.5">
            {periods.map((p) => (
              <Link
                key={p.id}
                href={{ pathname: `/ledger/${code}`, query: { period: p.label } }}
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

      <Card>
        <CardHeader
          title="Activity"
          subtitle={`${activity.lines.length} line${activity.lines.length === 1 ? '' : 's'} in ${period.label}`}
          action={
            <span className="text-[13px] text-ink-muted">
              Period total <Amount value={activity.total} className="ml-1 font-medium text-ink" parens />
            </span>
          }
        />

        {activity.lines.length === 0 ? (
          <EmptyState title="No activity in this period">
            Nothing was posted to {activity.code} between {range.from} and {range.to}.
          </EmptyState>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Date</Th>
                <Th>Memo</Th>
                <Th>Source</Th>
                <Th align="right">Debit</Th>
                <Th align="right">Credit</Th>
                <Th align="right">Balance</Th>
              </tr>
            </thead>
            <tbody>
              {activity.lines.map((line) => (
                <tr key={line.lineId} className="hover:bg-surface-sunken/50">
                  <Td className="whitespace-nowrap text-ink-muted">{formatDate(line.entryDate)}</Td>
                  <Td>
                    {line.memo}
                    {line.lineMemo && line.lineMemo !== line.memo ? (
                      <span className="ml-2 text-[12.5px] text-ink-faint">{line.lineMemo}</span>
                    ) : null}
                  </Td>
                  <Td>
                    <SourceBadge source={line.source} />
                  </Td>
                  <Td align="right">
                    {line.debit === Money.ZERO ? <span className="text-ink-faint">—</span> : <Amount value={line.debit} />}
                  </Td>
                  <Td align="right">
                    {line.credit === Money.ZERO ? <span className="text-ink-faint">—</span> : <Amount value={line.credit} />}
                  </Td>
                  <Td align="right" className="font-medium">
                    <Amount value={line.runningBalance} parens />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      <p className="mt-6 text-[12px] text-ink-faint">
        A line marked <span className="text-agent">agent</span> reached the ledger only because a person approved the
        proposal behind it. The database refuses any other kind.
      </p>
    </>
  )
}
