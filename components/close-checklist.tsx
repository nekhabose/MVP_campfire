'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { ArrowRight, Check, CircleDashed, Lock, Minus } from 'lucide-react'
import { lockPeriodAction } from '@/app/actions'
import { Badge, Button, Card, CardHeader } from '@/components/ui'
import { RunAgent } from '@/components/run-agent'
import { cn } from '@/lib/cn'
import type { CloseBlocker } from '@/lib/close/service'
import type { ChecklistItem } from '@/db/schema'

const STATUS_ICON = {
  complete: Check,
  running: CircleDashed,
  awaiting_review: CircleDashed,
  pending: Minus,
  skipped: Minus,
} as const

/**
 * The checklist. Four of its six steps are derived from the books — they turn green
 * because the condition they name became true, not because anyone clicked anything.
 * The lock is the one act that is purely a person's.
 */
export function CloseChecklist({
  periodId,
  periodLabel,
  items,
  blockers,
  canLock,
  closed,
}: {
  periodId: string
  periodLabel: string
  items: ChecklistItem[]
  blockers: CloseBlocker[]
  canLock: boolean
  closed: boolean
}) {
  const [pending, startTransition] = useTransition()
  const [message, setMessage] = useState<string | null>(null)
  const blockerFor = (stepKey: string) => blockers.find((b) => b.stepKey === stepKey)

  function lock() {
    setMessage(null)
    startTransition(async () => {
      const result = await lockPeriodAction(periodId)
      setMessage(result.message)
    })
  }

  return (
    <Card>
      <CardHeader
        title={`Close ${periodLabel}`}
        subtitle="A step is complete when the books say it is. Nothing here is a checkbox you can simply tick."
        action={closed ? <Badge tone="positive"><Lock className="size-3" /> Closed</Badge> : null}
      />

      <ol className="divide-hair">
        {items.map((item, index) => {
          const blocker = blockerFor(item.stepKey)
          const done = item.status === 'complete' || item.status === 'skipped'
          const Icon = STATUS_ICON[item.status]
          const isLock = item.stepKey === 'lock_period'

          return (
            <li key={item.id} className="flex gap-4 px-5 py-4">
              <div className="flex flex-col items-center">
                <span
                  className={cn(
                    'flex size-6 shrink-0 items-center justify-center rounded-full border',
                    done
                      ? 'border-moss bg-moss text-cream'
                      : blocker
                        ? 'border-ember-soft bg-ember-wash text-ember'
                        : 'border-line bg-surface text-ink-faint',
                  )}
                >
                  <Icon className={cn('size-3.5', item.status === 'running' && 'animate-spin')} strokeWidth={2.5} />
                </span>
                {index < items.length - 1 ? <span className="mt-1 w-px flex-1 bg-line" /> : null}
              </div>

              <div className="min-w-0 flex-1 pb-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className={cn('font-display text-[14px] font-semibold tracking-[-0.01em]', done ? 'text-ink-faint' : 'text-ink')}>
                    {item.title}
                  </h3>
                  {item.agent ? <Badge tone="agent">{item.agent}</Badge> : null}
                </div>
                <p className="mt-0.5 text-[13px] leading-snug text-ink-muted">{item.detail}</p>

                {/*
                  A blocker names something a person must go and do. If the doing happens
                  on another page, the blocker is a link to it — naming a problem without
                  offering the way to it is how a checklist becomes decoration.
                */}
                {blocker ? (
                  <div className="mt-2">
                    {item.status === 'awaiting_review' ? (
                      <Link
                        href="/review"
                        className="inline-flex items-center gap-1.5 rounded-md border border-caution-line bg-caution-wash px-2.5 py-1 text-[12.5px] text-caution-ink hover:border-ember-soft hover:text-ember"
                      >
                        {blocker.detail}
                        <ArrowRight className="size-3" />
                      </Link>
                    ) : (
                      <p className="inline-flex rounded-md border border-caution-line bg-caution-wash px-2.5 py-1 text-[12.5px] text-caution-ink">
                        {blocker.detail}
                      </p>
                    )}
                  </div>
                ) : null}

                {/*
                  The flux analyst is the only on-demand agent, and this is the only place it
                  runs. It needs the period; the continuous four do not.
                */}
                {!closed && item.agent === 'flux-analyst' && !done ? (
                  <div className="mt-3">
                    <RunAgent agent="flux-analyst" label="Draft the commentary" periodId={periodId} />
                  </div>
                ) : null}

                {!closed && item.agent && item.agent !== 'flux-analyst' && blocker ? (
                  <div className="mt-3">
                    <RunAgent agent={item.agent} label="Run again" variant="secondary" />
                  </div>
                ) : null}

                {isLock && !closed ? (
                  <div className="mt-3">
                    <Button variant="primary" onClick={lock} disabled={!canLock || pending}>
                      <Lock className="size-3.5" />
                      {pending ? 'Closing…' : `Close ${periodLabel}`}
                    </Button>
                    {!canLock ? (
                      <p className="mt-2 text-[12.5px] text-ink-faint">
                        Every step above must be complete first. After this, the database itself refuses any entry dated
                        inside {periodLabel}.
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </li>
          )
        })}
      </ol>

      {message ? (
        <p className="border-t border-line px-5 py-3 text-[13px] text-ink-muted" role="status">
          {message}
        </p>
      ) : null}
    </Card>
  )
}
