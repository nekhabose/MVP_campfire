import { desc } from 'drizzle-orm'
import { db } from '@/db/client'
import { auditLog } from '@/db/schema'
import { Badge, Card, CardHeader, EmptyState, PageHeader } from '@/components/ui'
import { formatDateTime } from '@/lib/dates'

export const dynamic = 'force-dynamic'

const LIMIT = 200

/** Verbs, coloured by whether they changed the ledger, decided something, or merely observed. */
function toneOf(action: string): 'positive' | 'critical' | 'agent' | 'ember' | 'neutral' {
  if (action === 'ledger.entry.posted' || action === 'period.closed') return 'positive'
  if (action === 'proposal.rejected' || action.endsWith('failed')) return 'critical'
  if (action === 'proposal.auto_applied') return 'agent'
  if (action === 'proposal.approved') return 'ember'
  return 'neutral'
}

export default async function AuditPage() {
  const rows = await db.select().from(auditLog).orderBy(desc(auditLog.id)).limit(LIMIT)

  return (
    <>
      <PageHeader
        title="Audit trail"
        description="Append-only, enforced by a trigger: this table cannot be updated, deleted from, or truncated, and the audit row commits in the same transaction as the thing it describes. An audit log that can disagree with the ledger is not an audit log."
      />

      <Card>
        <CardHeader title="Recent activity" subtitle={`Last ${LIMIT} events, newest first`} />

        {rows.length === 0 ? (
          <EmptyState title="Nothing has happened yet">Run an agent, or seed the books.</EmptyState>
        ) : (
          <ul className="divide-hair">
            {rows.map((entry) => (
              <li key={entry.id} className="flex items-start gap-4 px-5 py-3">
                <span className="w-[132px] shrink-0 pt-0.5 text-[12px] text-ink-faint">
                  {formatDateTime(entry.at)}
                </span>

                <span className="w-[168px] shrink-0">
                  <Badge tone={toneOf(entry.action)}>{entry.action}</Badge>
                </span>

                <span className="min-w-0 flex-1 text-[13px] text-ink">
                  <span className={entry.actorType === 'agent' ? 'text-agent' : 'text-ink'}>{entry.actor}</span>
                  {entry.detail && Object.keys(entry.detail).length > 0 ? (
                    <span className="ml-2 text-[12.5px] text-ink-muted">{summarize(entry.detail)}</span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  )
}

/** Detail is free-form JSON. Show the fields a reader actually scans for. */
function summarize(detail: unknown): string {
  if (!detail || typeof detail !== 'object') return ''
  const d = detail as Record<string, unknown>
  const parts: string[] = []
  if (typeof d.summary === 'string') parts.push(d.summary)
  else if (typeof d.agent === 'string') parts.push(d.agent)
  if (typeof d.label === 'string') parts.push(d.label)
  if (typeof d.note === 'string' && d.note) parts.push(`“${d.note}”`)
  return parts.join(' · ')
}
