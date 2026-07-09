/**
 * The heartbeat. Runs the four continuous agents, in dependency order, on a schedule.
 *
 * This endpoint is the reason `autoApplyAbove` ships at 1.01. A cron that can post to the
 * ledger unattended is a cron that can be wrong unattended. Everything it produces is a
 * proposal, and every proposal waits for a person.
 *
 * Authorization is a bearer token because Vercel Cron sends one. In any other deployment,
 * put this behind whatever you put the rest of the app behind.
 */
import { NextResponse } from 'next/server'
import { CONTINUOUS_ORDER, getAgent, runAgent } from '@/lib/agents'
import type { RunSummary } from '@/lib/agents/types'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

/** A single tick is bounded. Falling behind is recoverable; a 15-minute request is not. */
const PER_AGENT_LIMIT = 50

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return process.env.NODE_ENV !== 'production' // local dev: open
  return request.headers.get('authorization') === `Bearer ${secret}`
}

export async function GET(request: Request): Promise<Response> {
  if (!authorized(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  const runs: RunSummary[] = []
  for (const name of CONTINUOUS_ORDER) {
    try {
      runs.push(await runAgent(getAgent(name), { limit: PER_AGENT_LIMIT, actor: 'cron' }))
    } catch (error) {
      // One agent failing does not stop the others. The failure is already recorded on the
      // run row and in the audit log by `runAgent`; this keeps the tick going.
      runs.push({
        runId: '',
        agent: name,
        considered: 0,
        proposed: 0,
        declined: 0,
        suppressed: 0,
        autoApplied: 0,
        usage: {},
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const proposed = runs.reduce((total, run) => total + run.proposed, 0)
  return NextResponse.json({ ok: runs.every((r) => r.status === 'succeeded'), proposed, runs })
}
