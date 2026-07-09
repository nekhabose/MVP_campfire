import { Inbox } from 'lucide-react'
import { Card, CardHeader, EmptyState, PageHeader } from '@/components/ui'
import { ProposalCard } from '@/components/proposal-card'
import { RunAgent } from '@/components/run-agent'
import { decidedQueue, pendingQueue } from '@/lib/review/queue'
import { formatDateTime } from '@/lib/dates'

export const dynamic = 'force-dynamic'

export default async function ReviewPage() {
  const [pending, decided] = await Promise.all([pendingQueue(), decidedQueue(25)])

  return (
    <>
      <PageHeader
        title="Review queue"
        description="Each card is a request, not a change. Approving one runs the agent's `apply` inside a single transaction alongside the audit row that describes it. Rejecting one is permanent: the agent will not raise it again."
      />

      {pending.length === 0 ? (
        <Card>
          <EmptyState title="The queue is empty" icon={<Inbox className="size-7" />}>
            Nothing is waiting on you. Run an agent to see what it finds.
          </EmptyState>
          <div className="border-t border-line px-5 py-4">
            <RunAgent agent="categorizer" label="Run the categorizer" />
          </div>
        </Card>
      ) : (
        <ul className="space-y-3">
          {pending.map((item) => (
            <ProposalCard key={item.id} item={item} />
          ))}
        </ul>
      )}

      {decided.length > 0 ? (
        <Card className="mt-10">
          <CardHeader title="Decided" subtitle="Every decision, and who made it. The audit log holds the same record, permanently." />
          <ul className="divide-hair">
            {decided.map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-4 px-5 py-3">
                <div className="min-w-0">
                  <p className="truncate text-[13.5px] font-medium text-ink">{item.headline}</p>
                  <p className="truncate text-[12.5px] text-ink-faint">{item.effect}</p>
                </div>
                <div className="shrink-0 text-right">
                  <p className="text-[12.5px] font-medium text-ink">
                    {item.status === 'auto_applied' ? 'auto-applied' : item.status}
                  </p>
                  <p className="text-[11.5px] text-ink-faint">
                    {item.decidedBy} · {item.decidedAt ? formatDateTime(item.decidedAt) : ''}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </>
  )
}
