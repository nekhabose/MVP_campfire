/**
 * Run an agent, streaming its progress.
 *
 * Server-sent events rather than a polled status endpoint: the interesting thing about
 * an agent run is not the result, it is watching the machine consider each item and say
 * out loud what it decided. `runAgent` already emits that; this route just forwards it.
 *
 * The run itself is unchanged by being watched. If the client disconnects mid-stream the
 * agent keeps going and its proposals still land — which is correct, because a proposal
 * is inert until a human approves it.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAgent, hasAgent, runAgent } from '@/lib/agents'
import type { AgentProgress } from '@/lib/agents/types'
import { CURRENT_USER } from '@/lib/user'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const RequestSchema = z.object({
  agent: z.string(),
  periodId: z.string().uuid().optional(),
})

export async function POST(request: Request): Promise<Response> {
  const parsed = RequestSchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) {
    return NextResponse.json({ error: 'expected { agent: string, periodId?: uuid }' }, { status: 400 })
  }

  const { agent, periodId } = parsed.data
  if (!hasAgent(agent)) {
    return NextResponse.json({ error: `no agent named "${agent}"` }, { status: 404 })
  }

  const encoder = new TextEncoder()
  const spec = getAgent(agent)

  const stream = new ReadableStream({
    async start(controller) {
      let open = true
      const send = (event: AgentProgress | { type: 'summary'; summary: unknown }) => {
        if (!open) return
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
        } catch {
          open = false // the client went away
        }
      }

      try {
        const summary = await runAgent(spec, { periodId, actor: CURRENT_USER, onProgress: send })
        send({ type: 'summary', summary })
      } catch (error) {
        send({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      } finally {
        open = false
        controller.close()
      }
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Nginx and friends will happily buffer an SSE stream into uselessness.
      'X-Accel-Buffering': 'no',
    },
  })
}
