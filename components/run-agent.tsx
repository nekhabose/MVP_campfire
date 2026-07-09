'use client'

/**
 * Watching an agent think.
 *
 * The stream is not decoration. An agent that considers 18 transactions, proposes 16, and
 * *declines* 2 is telling you something important about itself, and a spinner would hide
 * it. Declines are rendered as prominently as proposals.
 */
import { useCallback, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Ban, Check, CircleDashed, Play, SkipForward, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui'
import { cn } from '@/lib/cn'

type Progress =
  | { type: 'gathered'; count: number }
  | { type: 'considering'; index: number; total: number; label: string }
  | { type: 'proposed'; index: number; confidence: number; summary: string }
  | { type: 'declined'; index: number; reason: string }
  | { type: 'suppressed'; index: number; reason: string }
  | { type: 'auto_applied'; proposalId: string; summary: string }
  | { type: 'done'; proposed: number; considered: number }
  | { type: 'error'; message: string }
  | { type: 'summary'; summary: { proposed: number; considered: number; declined: number; suppressed: number } }

interface Line {
  key: string
  tone: 'thinking' | 'proposed' | 'declined' | 'suppressed' | 'error'
  text: string
}

const ICONS = {
  thinking: CircleDashed,
  proposed: Check,
  declined: Ban,
  suppressed: SkipForward,
  error: TriangleAlert,
} as const

const TONE_CLASS = {
  thinking: 'text-ink-faint',
  proposed: 'text-positive',
  declined: 'text-ink-muted',
  suppressed: 'text-ink-faint',
  error: 'text-critical',
} as const

export function RunAgent({
  agent,
  label,
  periodId,
  variant = 'agent',
}: {
  agent: string
  label: string
  periodId?: string
  variant?: 'agent' | 'primary' | 'secondary'
}) {
  const router = useRouter()
  const [running, setRunning] = useState(false)
  const [lines, setLines] = useState<Line[]>([])
  const [current, setCurrent] = useState<string | null>(null)
  const counter = useRef(0)

  const push = useCallback((tone: Line['tone'], text: string) => {
    // Read the counter now, not inside the updater. React runs the updater when it
    // flushes, and two events arriving in one tick would otherwise both read the same
    // value and produce the same key.
    counter.current += 1
    const key = `${counter.current}`
    setLines((prev) => [...prev.slice(-40), { key, tone, text }])
  }, [])

  async function run() {
    setRunning(true)
    setLines([])
    setCurrent(null)

    try {
      const response = await fetch('/api/agents/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent, periodId }),
      })

      if (!response.ok || !response.body) {
        push('error', `The run could not start (${response.status}).`)
        return
      }

      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ''

      // SSE frames are separated by a blank line and may be split across chunks.
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += value

        let boundary: number
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          const payload = frame.replace(/^data: /, '').trim()
          if (!payload) continue

          const event = JSON.parse(payload) as Progress
          switch (event.type) {
            case 'gathered':
              push('thinking', `${event.count} item${event.count === 1 ? '' : 's'} to consider`)
              break
            case 'considering':
              setCurrent(`${event.index}/${event.total} · ${event.label}`)
              break
            case 'proposed':
              push('proposed', `${event.summary} — ${Math.round(event.confidence * 100)}% confident`)
              break
            case 'declined':
              push('declined', `Declined: ${event.reason}`)
              break
            case 'suppressed':
              push('suppressed', event.reason)
              break
            case 'auto_applied':
              push('proposed', `Auto-applied: ${event.summary}`)
              break
            case 'error':
              push('error', event.message)
              break
            case 'summary':
              setCurrent(null)
              push(
                'thinking',
                `Considered ${event.summary.considered}, proposed ${event.summary.proposed}, ` +
                  `declined ${event.summary.declined}, skipped ${event.summary.suppressed}.`,
              )
              break
            default:
              break
          }
        }
      }
    } catch (error) {
      push('error', error instanceof Error ? error.message : String(error))
    } finally {
      setRunning(false)
      setCurrent(null)
      router.refresh() // new proposals exist; the server components must re-read
    }
  }

  return (
    <div className="w-full">
      <Button variant={variant} onClick={run} disabled={running}>
        <Play className={cn('size-3.5', running && 'animate-pulse-soft')} />
        {running ? 'Running…' : label}
      </Button>

      {running || lines.length > 0 ? (
        <div className="mt-3 overflow-hidden rounded-md border border-line bg-surface">
          {running ? (
            <div className="h-0.5 overflow-hidden bg-surface-muted">
              <div className="h-full w-1/3 bg-lime-deep animate-sweep" />
            </div>
          ) : null}

          <div className="max-h-64 overflow-y-auto px-3.5 py-2.5">
            {current ? (
              <p className="mb-1.5 flex items-center gap-2 text-[12.5px] text-ink-muted">
                <CircleDashed className="size-3.5 animate-spin text-moss" />
                <span className="truncate">{current}</span>
              </p>
            ) : null}

            <ul className="space-y-1">
              {lines.map((line) => {
                const Icon = ICONS[line.tone]
                return (
                  <li key={line.key} className={cn('animate-rise flex items-start gap-2 text-[12.5px]', TONE_CLASS[line.tone])}>
                    <Icon className="mt-0.5 size-3.5 shrink-0" />
                    <span className="leading-snug">{line.text}</span>
                  </li>
                )
              })}
            </ul>
          </div>
        </div>
      ) : null}
    </div>
  )
}
