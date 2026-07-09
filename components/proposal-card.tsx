'use client'

import { useState, useTransition } from 'react'
import { Check, ChevronDown, FileText, X } from 'lucide-react'
import { approveAction, rejectAction } from '@/app/actions'
import { AgentMark, Amount, Badge, Button, Card, Confidence, Percent, StatusBadge } from '@/components/ui'
import { cn } from '@/lib/cn'
import { formatDate } from '@/lib/dates'
import type { QueueItem } from '@/lib/review/queue'

const KIND_LABEL: Record<QueueItem['kind'], string> = {
  categorize: 'Categorize',
  match: 'Match',
  duplicate: 'Duplicate',
  anomaly: 'Anomaly',
  flux_commentary: 'Commentary',
}

export function ProposalCard({ item }: { item: QueueItem }) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const decided = item.status !== 'pending'

  function decide(action: 'approve' | 'reject') {
    setError(null)
    startTransition(async () => {
      const result = action === 'approve' ? await approveAction(item.id) : await rejectAction(item.id)
      if (!result.ok) setError(result.message)
    })
  }

  return (
    <Card as="li" className={cn('animate-rise overflow-hidden', pending && 'opacity-60')}>
      <div className="flex items-start gap-4 px-5 py-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="neutral">{KIND_LABEL[item.kind]}</Badge>
            <AgentMark agent={item.agent} />
            {decided ? <StatusBadge status={item.status} /> : null}
            {item.occurredOn ? <span className="text-[12px] text-ink-faint">{formatDate(item.occurredOn)}</span> : null}
          </div>

          <h3 className="mt-2 font-display text-[15px] font-semibold tracking-[-0.01em] text-ink">{item.headline}</h3>
          <p className="mt-0.5 text-[13.5px] text-ink-muted">{item.effect}</p>

          {item.variance ? (
            <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-[12.5px]">
              <div className="flex gap-1.5">
                <dt className="text-ink-faint">Prior</dt>
                <dd>
                  <Amount value={item.variance.prior} places={0} />
                </dd>
              </div>
              <div className="flex gap-1.5">
                <dt className="text-ink-faint">Current</dt>
                <dd>
                  <Amount value={item.variance.current} places={0} />
                </dd>
              </div>
              <div className="flex gap-1.5">
                <dt className="text-ink-faint">Change</dt>
                <dd className="flex items-center gap-1.5">
                  <Amount value={item.variance.delta} places={0} signed colorize />
                  <Percent value={item.variance.pctChange} />
                </dd>
              </div>
            </dl>
          ) : null}

          {/*
            The rationale is the agent's reasoning, and it is displayed as the agent's
            reasoning — attributed, in its own colour, never merged into the app's voice.
          */}
          <blockquote className="mt-3 border-l-2 border-agent-line bg-agent-wash/60 py-2 pl-3 pr-3 text-[13px] leading-relaxed text-ink-muted">
            {item.commentary ?? item.rationale}
          </blockquote>

          {item.sourceRefs.length > 0 ? (
            <div className="mt-3">
              <button
                type="button"
                onClick={() => setOpen((v) => !v)}
                className="flex items-center gap-1 text-[12px] font-medium text-ink-faint hover:text-ink"
                aria-expanded={open}
              >
                <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} />
                {item.sourceRefs.length} source{item.sourceRefs.length === 1 ? '' : 's'}
              </button>
              {open ? (
                <ul className="mt-2 space-y-1 rounded-md border border-line bg-surface-sunken px-3 py-2">
                  {item.sourceRefs.map((ref) => (
                    <li key={`${ref.table}:${ref.id}`} className="flex items-start gap-2 text-[12.5px] text-ink-muted">
                      <FileText className="mt-0.5 size-3.5 shrink-0 text-ink-faint" />
                      <span>
                        <span className="text-ink">{ref.label}</span>
                        <span className="ml-1.5 font-mono text-[11px] text-ink-faint">{ref.table}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="mt-3 rounded-md border border-critical-line bg-critical-wash px-3 py-2 text-[12.5px] text-critical">
              {error}
            </p>
          ) : null}
        </div>

        <div className="flex w-[172px] shrink-0 flex-col items-end gap-3">
          {item.amount ? (
            <Amount
              value={item.amount}
              className="font-display text-[17px] font-semibold tracking-[-0.01em]"
              signed={item.kind === 'flux_commentary'}
              colorize={item.kind === 'flux_commentary'}
            />
          ) : null}

          <Confidence value={item.confidence} />

          {decided ? (
            <p className="text-right text-[11.5px] leading-snug text-ink-faint">
              {item.status === 'auto_applied' ? 'Auto-applied' : item.status} by {item.decidedBy}
            </p>
          ) : (
            <div className="flex gap-1.5">
              <Button variant="danger" size="sm" onClick={() => decide('reject')} disabled={pending} aria-label="Reject">
                <X className="size-3.5" /> Reject
              </Button>
              <Button variant="primary" size="sm" onClick={() => decide('approve')} disabled={pending} aria-label="Approve">
                <Check className="size-3.5" /> Approve
              </Button>
            </div>
          )}
        </div>
      </div>    </Card>
  )
}
