'use client'

/**
 * Ask.
 *
 * The answer is shown with its tool calls, not instead of them. Every figure the model
 * states was checked against what the tools returned before it reached this component;
 * anything unaccounted for is called out in red rather than rendered as fact. An
 * accounting assistant that cannot show its work is a liability, however fluent it is.
 */
import { useState } from 'react'
import { ArrowUp, Database, TriangleAlert } from 'lucide-react'
import { Badge, Button, Card, CardHeader } from '@/components/ui'
import { cn } from '@/lib/cn'

interface ToolCall {
  tool: string
  input: Record<string, unknown>
  resultSummary: string
}

interface AskResult {
  answer: string
  toolCalls: ToolCall[]
  unverifiedFigures: string[]
  usage: { inputTokens: number; outputTokens: number }
}

export function AskConsole({ suggestions }: { suggestions: readonly string[] }) {
  const [question, setQuestion] = useState('')
  const [asking, setAsking] = useState(false)
  const [result, setResult] = useState<AskResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function submit(text: string) {
    const q = text.trim()
    if (q.length < 3 || asking) return

    setAsking(true)
    setError(null)
    setResult(null)

    try {
      const response = await fetch('/api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: q }),
      })
      const body = await response.json()
      if (!response.ok) setError(body.error ?? `Request failed (${response.status})`)
      else setResult(body as AskResult)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setAsking(false)
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void submit(question)
          }}
          className="flex items-center gap-2 px-3 py-2.5"
        >
          <input
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            placeholder="Why did hosting cost jump in April?"
            className="min-w-0 flex-1 bg-transparent px-2 py-1.5 text-[14.5px] text-ink outline-none placeholder:text-ink-faint"
            aria-label="Ask a question about the books"
          />
          <Button type="submit" variant="primary" disabled={asking || question.trim().length < 3}>
            {asking ? 'Thinking…' : <ArrowUp className="size-4" />}
          </Button>
        </form>
      </Card>

      {!result && !asking ? (
        <div className="flex flex-wrap gap-2">
          {suggestions.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              onClick={() => {
                setQuestion(suggestion)
                void submit(suggestion)
              }}
              className="rounded-md border border-line bg-surface px-3 py-1.5 text-left text-[13px] text-ink-muted shadow-card transition-colors hover:border-line-strong hover:text-ink"
            >
              {suggestion}
            </button>
          ))}
        </div>
      ) : null}

      {asking ? (
        <Card>
          <div className="h-0.5 overflow-hidden rounded-t-lg bg-surface-muted">
            <div className="h-full w-1/3 bg-lime-deep animate-sweep" />
          </div>
          <div className="space-y-2 px-5 py-5">
            <div className="h-3 w-3/4 animate-pulse-soft rounded bg-surface-muted" />
            <div className="h-3 w-full animate-pulse-soft rounded bg-surface-muted" />
            <div className="h-3 w-2/3 animate-pulse-soft rounded bg-surface-muted" />
          </div>
        </Card>
      ) : null}

      {error ? (
        <Card className="border-critical-line">
          <p className="px-5 py-4 text-[13.5px] text-critical" role="alert">
            {error}
          </p>
        </Card>
      ) : null}

      {result ? (
        <Card className="animate-rise">
          <div className="px-5 py-5">
            {result.answer.split('\n').filter(Boolean).map((paragraph, index) => (
              <p key={index} className={cn('text-[14.5px] leading-relaxed text-ink', index > 0 && 'mt-3')}>
                {paragraph}
              </p>
            ))}
          </div>

          {result.unverifiedFigures.length > 0 ? (
            <div className="mx-5 mb-5 flex gap-2.5 rounded-md border border-critical-line bg-critical-wash px-3 py-2.5">
              <TriangleAlert className="mt-0.5 size-4 shrink-0 text-critical" />
              <p className="text-[12.5px] leading-snug text-critical">
                <strong className="font-semibold">Unverified figures:</strong> {result.unverifiedFigures.join(', ')}. No
                tool result contained {result.unverifiedFigures.length === 1 ? 'this number' : 'these numbers'}. Do not
                rely on {result.unverifiedFigures.length === 1 ? 'it' : 'them'}.
              </p>
            </div>
          ) : result.toolCalls.length > 0 ? (
            <p className="mx-5 mb-5 rounded-md border border-positive-line bg-positive-wash px-3 py-2 text-[12.5px] text-positive">
              Every figure above appears in a tool result below.
            </p>
          ) : null}

          {result.toolCalls.length > 0 ? (
            <div className="border-t border-line">
              <CardHeader title="Where the numbers came from" subtitle="The model read the ledger through these read-only queries. It cannot write." />
              <ul className="divide-hair">
                {result.toolCalls.map((call, index) => (
                  <li key={index} className="flex gap-3 px-5 py-3">
                    <Database className="mt-0.5 size-3.5 shrink-0 text-ink-faint" />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="font-mono text-[12.5px] font-medium text-ink">{call.tool}</code>
                        {Object.entries(call.input).map(([key, value]) => (
                          <Badge key={key}>
                            {key}: {String(value)}
                          </Badge>
                        ))}
                      </div>
                      <p className="mt-1 font-mono text-[12px] leading-snug text-ink-muted">{call.resultSummary}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </Card>
      ) : null}
    </div>
  )
}
