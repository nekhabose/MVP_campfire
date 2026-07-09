'use server'

/**
 * Every human decision the product supports, in one file.
 *
 * These are thin. They resolve the actor, call into `lib/`, and revalidate. All of the
 * consequence — the row lock, the transaction, the audit row, the deferred trigger that
 * refuses an unbacked agent entry — lives below, where it can be tested without a browser.
 */
import { revalidatePath } from 'next/cache'
import { decideMany, GateError } from '@/lib/agents'
import { approveProposal, rejectProposal } from '@/lib/agents/gate'
import { CloseError, completeStep, lockPeriod } from '@/lib/close/service'
import { CURRENT_USER } from '@/lib/user'

export interface ActionResult {
  ok: boolean
  message: string
}

/** Server actions must not throw into the client; a failed decision is a message, not a crash. */
async function attempt(work: () => Promise<string>): Promise<ActionResult> {
  try {
    return { ok: true, message: await work() }
  } catch (error) {
    if (error instanceof GateError || error instanceof CloseError) {
      return { ok: false, message: error.message }
    }
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** The pages that show proposal state. Revalidated together because a decision moves all of them. */
function revalidateReviewSurfaces(): void {
  revalidatePath('/')
  revalidatePath('/review')
  revalidatePath('/ledger')
  revalidatePath('/close')
  revalidatePath('/audit')
}

export async function approveAction(proposalId: string, note?: string): Promise<ActionResult> {
  const result = await attempt(async () => {
    const { applied } = await approveProposal(proposalId, {
      actor: CURRENT_USER,
      actorType: 'human',
      note,
    })
    return applied?.summary ?? 'Approved.'
  })
  revalidateReviewSurfaces()
  return result
}

export async function rejectAction(proposalId: string, note?: string): Promise<ActionResult> {
  const result = await attempt(async () => {
    await rejectProposal(proposalId, { actor: CURRENT_USER, actorType: 'human', note })
    return 'Rejected. The agent will not propose this again.'
  })
  revalidateReviewSurfaces()
  return result
}

export async function decideManyAction(
  proposalIds: string[],
  action: 'approve' | 'reject',
): Promise<ActionResult> {
  const result = await attempt(async () => {
    const { ok, failed } = await decideMany(proposalIds, action, {
      actor: CURRENT_USER,
      actorType: 'human',
    })
    const verb = action === 'approve' ? 'Approved' : 'Rejected'
    if (failed.length === 0) return `${verb} ${ok.length}.`
    return `${verb} ${ok.length}; ${failed.length} failed: ${failed[0]?.error ?? ''}`
  })
  revalidateReviewSurfaces()
  return result
}

export async function completeStepAction(periodId: string, stepKey: string): Promise<ActionResult> {
  const result = await attempt(async () => {
    await completeStep(periodId, stepKey, CURRENT_USER)
    return 'Step marked complete.'
  })
  revalidatePath('/close')
  return result
}

export async function lockPeriodAction(periodId: string): Promise<ActionResult> {
  const result = await attempt(async () => {
    const period = await lockPeriod(periodId, CURRENT_USER)
    return `${period.label} is closed. The ledger will refuse further entries in it.`
  })
  revalidateReviewSurfaces()
  return result
}
