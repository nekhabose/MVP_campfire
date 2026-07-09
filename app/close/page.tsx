import Link from "next/link"
import { FileText } from "lucide-react"
import { closeState, currentClosePeriod, listPeriods } from '@/lib/close/service'
import { fluxPackage, pendingQueue } from '@/lib/review/queue'
import { Amount, Card, CardHeader, EmptyState, PageHeader, Percent, StatusBadge } from '@/components/ui'
import { CloseChecklist } from '@/components/close-checklist'
import { ProposalCard } from '@/components/proposal-card'
import { formatMonth } from '@/lib/dates'

export const dynamic = 'force-dynamic'

export default async function ClosePage(props: { searchParams: Promise<{ period?: string }> }) {
  const { period: requested } = await props.searchParams
  const periods = await listPeriods()

  const target =
    periods.find((p) => p.label === requested) ?? (await currentClosePeriod()) ?? periods[0] ?? null

  if (!target) {
    return (
      <>
        <PageHeader title="Close" />
        <Card>
          <EmptyState title="No periods to close">Seed the books first.</EmptyState>
        </Card>
      </>
    )
  }

  const [state, flux, queue] = await Promise.all([closeState(target.id), fluxPackage(target.id), pendingQueue()])
  const closed = state.period.status === 'closed'

  // The close package *is* the approved commentary. There is no second table holding a
  // copy of it, so it cannot drift from what the reviewer actually approved.
  const approved = flux.filter((f) => f.status === 'approved' || f.status === 'auto_applied')
  const pendingFlux = queue.filter((item) => item.kind === 'flux_commentary')

  return (
    <>
      <PageHeader
        title={`Close · ${formatMonth(target.label)}`}
        description="Six steps, four of them derived from the books themselves. When the last one is done the period locks, and the database stops accepting entries dated inside it."
        action={
          <nav className="flex flex-wrap gap-1.5">
            {periods.map((p) => (
              <Link
                key={p.id}
                href={{ pathname: "/close", query: { period: p.label } }}
                className={
                  p.label === target.label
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

      <div className="mb-6 flex items-center gap-3">
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-muted">
          <div
            className="h-full rounded-full bg-moss transition-[width] duration-500"
            style={{ width: `${Math.round(state.progress * 100)}%` }}
          />
        </div>
        <span className="tnum text-[12.5px] font-medium text-ink-muted">{Math.round(state.progress * 100)}%</span>
        <StatusBadge status={state.period.status} />
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_360px]">
        <CloseChecklist
          periodId={state.period.id}
          periodLabel={state.period.label}
          items={state.items}
          blockers={state.blockers}
          canLock={state.canLock}
          closed={closed}
        />

        <Card className="h-fit">
          <CardHeader
            title="Close package"
            subtitle={`${approved.length} approved commentar${approved.length === 1 ? 'y' : 'ies'}`}
          />
          {approved.length === 0 ? (
            <EmptyState title="No commentary yet" icon={<FileText className="size-6" />}>
              Run the flux analyst, then approve what it drafts. The approved proposals are the package — there is no
              separate copy to fall out of date.
            </EmptyState>
          ) : (
            <ul className="divide-hair">
              {approved.map((item) => (
                <li key={item.id} className="px-5 py-4">
                  <div className="flex items-baseline justify-between gap-3">
                    <h3 className="font-display text-[13.5px] font-semibold text-ink">{item.headline}</h3>
                    {item.variance ? (
                      <span className="flex shrink-0 items-center gap-1.5 text-[12.5px]">
                        <Amount value={item.variance.delta} places={0} signed colorize />
                        <Percent value={item.variance.pctChange} />
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-muted">{item.commentary}</p>
                  <p className="mt-1.5 text-[11.5px] text-ink-faint">Approved by {item.decidedBy}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      {pendingFlux.length > 0 ? (
        <section className="mt-8">
          <h2 className="mb-3 font-display text-[16px] font-semibold tracking-[-0.01em] text-ink">
            Commentary awaiting review
          </h2>
          <ul className="space-y-3">
            {pendingFlux.map((item) => (
              <ProposalCard key={item.id} item={item} />
            ))}
          </ul>
        </section>
      ) : null}
    </>
  )
}
