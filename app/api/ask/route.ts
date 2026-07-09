/**
 * Ask a question about the books.
 *
 * The model reaches the ledger through five read-only tools and nothing else. It cannot
 * post, propose, or approve. Every figure in the answer is checked against what the tools
 * actually returned before the answer leaves this process; anything unaccounted for is
 * reported to the client as `unverifiedFigures` rather than quietly rendered.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { ask } from '@/lib/agents/ask'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

const RequestSchema = z.object({ question: z.string().min(3).max(2000) })

/** Tool results carry Money as `bigint`, which `JSON.stringify` throws on rather than guesses at. */
function serialize(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v)) ?? ''
}

const SUMMARY_LIMIT = 220

export async function POST(request: Request): Promise<Response> {
  const parsed = RequestSchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) {
    return NextResponse.json({ error: 'expected { question: string }' }, { status: 400 })
  }

  try {
    const result = await ask(parsed.data.question)

    // The client shows the reader what the model read. A tool result can be large, so it
    // is truncated for display — but the figures it contained are sent whole, because they
    // are what the citation check was performed against.
    return NextResponse.json({
      answer: result.answer,
      unverifiedFigures: result.unverifiedFigures,
      usage: result.usage,
      toolCalls: result.toolCalls.map((call) => {
        const rendered = serialize(call.result)
        return {
          tool: call.name,
          input: (call.input ?? {}) as Record<string, unknown>,
          amounts: call.amounts,
          resultSummary: rendered.length > SUMMARY_LIMIT ? `${rendered.slice(0, SUMMARY_LIMIT)}…` : rendered,
        }
      }),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
