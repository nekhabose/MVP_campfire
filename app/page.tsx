import Link from 'next/link'
import { ArrowRight, Inbox, Lock, ShieldCheck } from 'lucide-react'
import { db } from '@/db/client'
import { balanceSheet, incomeStatement, trialBalance } from '@/lib/ledger/queries'
import { pendingCounts, pendingQueue } from '@/lib/review/queue'
import { currentClosePeriod, listPeriods } from '@/lib/close/service'
import { monthRange } from '@/lib/dates'
import { Amount, Badge, Card, CardHeader, EmptyState, PageHeader, Stat, StatusBadge } from '@/components/ui'
import { ProposalCard } from '@/components/proposal-card'
import { RunAgent } from '@/components/run-agent'
import * as Money from '@/lib/money'

export const dynamic = 'force-dynamic'

const AGENT_BLURB: Record<string, string> = {
  'duplicate-detector': 'Same vendor, same invoice — paid twice',
  matcher: 'Bank lines against journal entries',
  categorizer: 'Uncoded spend into the chart of accounts',
  'anomaly-detector': 'Transactions outside their own history',
}

export default async function OverviewPage() {
  const [periods, closePeriod, counts, queue] = await Promise.all([
    listPeriods(),
    currentClosePeriod(),
    pendingCounts(),
    pendingQueue(),
  ])

  const latest = periods[0]
  const asOf = latest?.endsOn ?? new Date().toISOString().slice(0, 10)
  const range = latest ? monthRange(latest.label) : null

  const [tb, bs, is] = await Promise.all([
    trialBalance(db, asOf),
    balanceSheet(db, asOf),
    range ? incomeStatement(db, range.from, range.to) : null,
  ])

  const topOfQueue = queue.slice(0, 3)

  return (
    <>
      <PageHeader
        title="Overview"
        description={
          latest
            ? `The books through ${latest.label}. Agents have proposed ${counts.total} change${counts.total === 1 ? '' : 's'}; none of them are in the ledger until you say so.`
            : 'No periods yet. Run `npm run db:setup` to seed the books.'
        }
      />

      {/* The two numbers that decide whether anything else on this page can be trusted. */}
      <Card className="mb-6">
        <div className="grid grid-cols-1 divide-y divide-line sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          <Stat
            label="Trial balance"
            value={tb.balanced ? 'In balance' : 'Out of balance'}
            tone={tb.balanced ? 'default' : 'attention'}
            hint={
              <span className="inline-flex items-center gap-1.5">
                {tb.balanced ? <ShieldCheck className="size-3.5 text-positive" /> : null}
                <Amount value={tb.totalDebits} compact /> debits ={' '}
                <Amount value={tb.totalCredits} compact /> credits
              </span>
            }
          />
          <Stat
            label="Balance sheet"
            value={bs.balanced ? 'A = L + E' : 'Does not balance'}
            tone={bs.balanced ? 'default' : 'attention'}
            hint={
              <>
                Assets <Amount value={bs.totalAssets} compact /> · Liabilities{' '}
                <Amount value={bs.totalLiabilities} compact /> · Equity <Amount value={bs.totalEquity} compact />
              </>
            }
          />
          <Stat
            label={is ? `Net income · ${latest?.label}` : 'Net income'}
            value={is ? <Amount value={is.netIncome} compact parens /> : '—'}
            hint={
              is ? (
                <>
                  Revenue <Amount value={is.totalRevenue} compact /> · Expenses{' '}
                  <Amount value={Money.add(is.totalCostOfRevenue, is.totalOperatingExpenses)} compact />
                </>
              ) : null
            }
          />
        </div>
      </Card>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_320px]">
        <Card>
          <CardHeader
            title="Waiting on you"
            subtitle={
              counts.total === 0
                ? 'The queue is empty.'
                : `${counts.total} proposal${counts.total === 1 ? '' : 's'} pending review`
            }
            action={
              counts.total > 0 ? (
                <Link
                  href="/review"
                  className="inline-flex items-center gap-1 text-[13px] font-medium text-ember hover:underline"
                >
                  Review all <ArrowRight className="size-3.5" />
                </Link>
              ) : null
            }
          />

          {topOfQueue.length === 0 ? (
            <EmptyState title="Nothing to review" icon={<Inbox className="size-7" />}>
              Run the continuous agents below and they will bring you what they find. They cannot post to the ledger
              themselves — the database refuses it.
            </EmptyState>
          ) : (
            <ul className="space-y-3 p-3">
              {topOfQueue.map((item) => (
                <ProposalCard key={item.id} item={item} />
              ))}
            </ul>
          )}
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader title="Close" subtitle="The earliest period still open" />
            <div className="px-5 py-4">
              {closePeriod ? (
                <>
                  <div className="flex items-center justify-between">
                    <span className="font-display text-[20px] font-semibold tracking-[-0.02em] text-ink">
                      {closePeriod.label}
                    </span>
                    <StatusBadge status={closePeriod.status} />
                  </div>
                  <Link
                    href="/close"
                    className="mt-3 inline-flex items-center gap-1 text-[13px] font-medium text-ember hover:underline"
                  >
                    Open the checklist <ArrowRight className="size-3.5" />
                  </Link>
                </>
              ) : (
                <p className="flex items-center gap-2 text-[13.5px] text-ink-muted">
                  <Lock className="size-3.5" /> Every period is closed.
                </p>
              )}
            </div>
          </Card>

          <Card>
            <CardHeader title="Continuous agents" subtitle="They watch. They propose. They never post." />
            <div className="space-y-4 px-5 py-4">
              {Object.entries(AGENT_BLURB).map(([name, blurb]) => (
                <div key={name}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13.5px] font-medium text-ink">{name}</span>
                    {counts.byAgent[name] ? <Badge tone="ember">{counts.byAgent[name]} pending</Badge> : null}
                  </div>
                  <p className="mt-0.5 text-[12.5px] leading-snug text-ink-faint">{blurb}</p>
                  <div className="mt-2">
                    <RunAgent agent={name} label="Run" variant="secondary" />
                  </div>
                </div>
              ))}
            </div>
          </Card>

          <Card>
            <CardHeader title="Periods" />
            <ul className="divide-hair">
              {periods.map((period) => (
                <li key={period.id}>
                  <Link
                    href={{ pathname: '/ledger', query: { period: period.label } }}
                    className="flex items-center justify-between px-5 py-2.5 text-[13.5px] hover:bg-surface-sunken/60"
                  >
                    <span className="tnum text-ink">{period.label}</span>
                    <StatusBadge status={period.status} />
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      </div>

      <p className="mt-8 text-center text-[12px] text-ink-faint">
        Out of balance by <Amount value={tb.outOfBalanceBy} /> · every figure on this page came from SQL, not from a model.
      </p>
    </>
  )
}
