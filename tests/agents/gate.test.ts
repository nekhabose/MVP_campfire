/**
 * The approval gate — tested with a fake agent that returns canned proposals.
 *
 * The gate is the load-bearing piece of this system and deserves to be tested without
 * LLM nondeterminism in the way. Everything here uses `fakeAgent`, whose `propose` is a
 * pure function of its input and whose `apply` posts a real, balanced journal entry
 * through the real `postEntry`.
 *
 * The Phase 2 acceptance criterion, in test form: a canned proposal can be approved,
 * rejected, and auto-applied, and every path lands in the audit log with correct source
 * refs.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { accounts, auditLog, journalEntries, periods, proposals } from '@/db/schema'
import { CHART_OF_ACCOUNTS, normalBalanceFor } from '@/lib/ledger/chart'
import { postEntry } from '@/lib/ledger/post'
import { approveProposal, rejectProposal, decideMany, GateError } from '@/lib/agents/gate'
import { runAgent } from '@/lib/agents/runner'
import { registerAgent, hasAgent } from '@/lib/agents/registry'
import type { AgentSpec } from '@/lib/agents/types'
import { AUDIT_ACTIONS } from '@/lib/audit'
import * as Money from '@/lib/money'
import { expectRejection, truncateAll } from '../helpers'

// --- The fake agent ---------------------------------------------------------

interface FakeInput {
  key: string
  amount: string
  confidence: number
  /** Make `apply` blow up, to prove the transaction rolls back. */
  explode?: boolean
}

interface FakePayload {
  amount: string
  explode?: boolean
}

let inputs: FakeInput[] = []
let autoApplyAbove = 1.01

const fakeAgent: AgentSpec<FakeInput, FakePayload> = {
  name: 'fake-agent',
  title: 'Fake agent',
  description: 'Returns canned proposals. Used to test the gate without a model.',
  kind: 'continuous',
  proposalKind: 'categorize',
  model: null,
  get autoApplyAbove() {
    return autoApplyAbove
  },
  async gather() {
    return inputs
  },
  label: (i) => i.key,
  subjectKey: (i) => i.key,
  async propose(input) {
    return {
      subjectKey: input.key,
      confidence: input.confidence,
      rationale: `canned proposal for ${input.key}`,
      payload: { amount: input.amount, explode: input.explode },
      sourceRefs: [{ table: 'bank_transactions', id: '00000000-0000-0000-0000-000000000001', label: input.key }],
    }
  },
  async apply(payload, tx, ctx) {
    if (payload.explode) throw new Error('apply exploded on purpose')

    const amount = Money.fromDecimal(payload.amount)
    const { entryId } = await postEntry(tx, {
      entryDate: '2026-04-15',
      memo: `fake agent posting ${payload.amount}`,
      source: 'agent',
      postedBy: ctx.actor,
      lines: [
        { accountCode: '6100', debit: amount },
        { accountCode: '1000', credit: amount },
      ],
    })
    return { entryId, summary: `posted ${payload.amount}` }
  },
}

beforeAll(async () => {
  if (!hasAgent(fakeAgent.name)) registerAgent(fakeAgent)
})

beforeEach(async () => {
  await truncateAll()
  for (const def of CHART_OF_ACCOUNTS) {
    await db.insert(accounts).values({
      code: def.code,
      name: def.name,
      type: def.type,
      normalBalance: normalBalanceFor(def),
      isContra: def.isContra ?? false,
    })
  }
  await db.insert(periods).values({ label: '2026-04', startsOn: '2026-04-01', endsOn: '2026-04-30' })
  inputs = []
  autoApplyAbove = 1.01
})

async function auditActions(): Promise<string[]> {
  const rows = await db.select({ action: auditLog.action }).from(auditLog).orderBy(auditLog.id)
  return rows.map((r) => r.action)
}

async function onlyProposal() {
  const [proposal] = await db.select().from(proposals).limit(1)
  expect(proposal).toBeDefined()
  return proposal!
}

// --- The three decision paths ------------------------------------------------

describe('approval', () => {
  it('posts the entry, links it to the proposal, and audits both', async () => {
    inputs = [{ key: 'a', amount: '100.00', confidence: 0.8 }]
    await runAgent(fakeAgent)

    const proposal = await onlyProposal()
    expect(proposal.status).toBe('pending')
    expect(proposal.appliedEntryId).toBeNull()

    const result = await approveProposal(proposal.id, { actor: 'ada@lantern.com', actorType: 'human' })

    expect(result.proposal.status).toBe('approved')
    expect(result.proposal.decidedBy).toBe('ada@lantern.com')
    expect(result.proposal.appliedEntryId).toBe(result.applied!.entryId)

    const [entry] = await db.select().from(journalEntries).limit(1)
    expect(entry!.source).toBe('agent')
    expect(entry!.postedBy).toBe('ada@lantern.com')

    expect(await auditActions()).toEqual([
      AUDIT_ACTIONS.RUN_STARTED,
      AUDIT_ACTIONS.PROPOSAL_CREATED,
      AUDIT_ACTIONS.RUN_FINISHED,
      AUDIT_ACTIONS.ENTRY_POSTED,
      AUDIT_ACTIONS.PROPOSAL_APPROVED,
    ])
  })

  it('records the source refs the reviewer saw', async () => {
    inputs = [{ key: 'a', amount: '100.00', confidence: 0.8 }]
    await runAgent(fakeAgent)
    const proposal = await onlyProposal()
    await approveProposal(proposal.id, { actor: 'ada', actorType: 'human', note: 'looks right' })

    const [entry] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, AUDIT_ACTIONS.PROPOSAL_APPROVED))
      .limit(1)

    const detail = entry!.detail as Record<string, unknown>
    expect(detail.note).toBe('looks right')
    expect(detail.sourceRefs).toEqual([
      { table: 'bank_transactions', id: '00000000-0000-0000-0000-000000000001', label: 'a' },
    ])
  })
})

describe('rejection', () => {
  it('posts nothing and audits the refusal', async () => {
    inputs = [{ key: 'a', amount: '100.00', confidence: 0.8 }]
    await runAgent(fakeAgent)
    const proposal = await onlyProposal()

    const result = await rejectProposal(proposal.id, {
      actor: 'ada',
      actorType: 'human',
      note: 'that vendor is coded elsewhere',
    })

    expect(result.proposal.status).toBe('rejected')
    expect(result.applied).toBeNull()
    expect(result.proposal.appliedEntryId).toBeNull()

    const entries = await db.select().from(journalEntries)
    expect(entries).toHaveLength(0)

    expect(await auditActions()).toContain(AUDIT_ACTIONS.PROPOSAL_REJECTED)
    expect(await auditActions()).not.toContain(AUDIT_ACTIONS.ENTRY_POSTED)
  })
})

describe('auto-apply', () => {
  it('applies above the threshold, inside the run', async () => {
    autoApplyAbove = 0.9
    inputs = [{ key: 'a', amount: '250.00', confidence: 0.95 }]

    const summary = await runAgent(fakeAgent)
    expect(summary.autoApplied).toBe(1)

    const proposal = await onlyProposal()
    expect(proposal.status).toBe('auto_applied')
    expect(proposal.decidedBy).toBe('fake-agent')
    expect(proposal.appliedEntryId).not.toBeNull()

    expect(await auditActions()).toContain(AUDIT_ACTIONS.PROPOSAL_AUTO_APPLIED)
  })

  it('leaves anything below the threshold pending', async () => {
    autoApplyAbove = 0.9
    inputs = [{ key: 'a', amount: '250.00', confidence: 0.89 }]

    const summary = await runAgent(fakeAgent)
    expect(summary.autoApplied).toBe(0)
    expect((await onlyProposal()).status).toBe('pending')
  })

  it('honours a draft-level veto even above the threshold', async () => {
    autoApplyAbove = 0.5
    const vetoAgent: AgentSpec<FakeInput, FakePayload> = {
      ...fakeAgent,
      name: 'veto-agent',
      autoApplyAbove: 0.5,
      async propose(input) {
        const draft = await fakeAgent.propose(input, {} as never)
        return { ...draft!, autoApplyEligible: false }
      },
    }
    if (!hasAgent(vetoAgent.name)) registerAgent(vetoAgent)

    inputs = [{ key: 'a', amount: '10.00', confidence: 1 }]
    const summary = await runAgent(vetoAgent)

    expect(summary.autoApplied).toBe(0)
    expect((await onlyProposal()).status).toBe('pending')
  })
})

// --- The properties that make it a gate rather than a suggestion -------------

describe('the gate holds', () => {
  it('rolls the ledger back when apply throws, leaving the proposal pending', async () => {
    inputs = [{ key: 'a', amount: '100.00', confidence: 0.8, explode: true }]
    await runAgent(fakeAgent)
    const proposal = await onlyProposal()

    await expectRejection(
      approveProposal(proposal.id, { actor: 'ada', actorType: 'human' }),
      /exploded on purpose/,
    )

    const [after] = await db.select().from(proposals).where(eq(proposals.id, proposal.id))
    expect(after!.status, 'a failed apply must not decide the proposal').toBe('pending')
    expect(await db.select().from(journalEntries)).toHaveLength(0)
  })

  it('refuses a second decision on the same proposal', async () => {
    inputs = [{ key: 'a', amount: '100.00', confidence: 0.8 }]
    await runAgent(fakeAgent)
    const proposal = await onlyProposal()

    await approveProposal(proposal.id, { actor: 'ada', actorType: 'human' })
    await expect(approveProposal(proposal.id, { actor: 'bob', actorType: 'human' })).rejects.toThrow(GateError)
    await expect(rejectProposal(proposal.id, { actor: 'bob', actorType: 'human' })).rejects.toThrow(GateError)

    expect(await db.select().from(journalEntries)).toHaveLength(1)
  })

  it('serializes concurrent decisions — exactly one wins', async () => {
    inputs = [{ key: 'a', amount: '100.00', confidence: 0.8 }]
    await runAgent(fakeAgent)
    const proposal = await onlyProposal()

    const results = await Promise.allSettled([
      approveProposal(proposal.id, { actor: 'ada', actorType: 'human' }),
      approveProposal(proposal.id, { actor: 'bob', actorType: 'human' }),
      rejectProposal(proposal.id, { actor: 'cleo', actorType: 'human' }),
    ])

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(await db.select().from(journalEntries)).toHaveLength(1)
  })

  it('does not re-propose a subject a human already decided', async () => {
    inputs = [{ key: 'a', amount: '100.00', confidence: 0.8 }]
    await runAgent(fakeAgent)
    await rejectProposal((await onlyProposal()).id, { actor: 'ada', actorType: 'human' })

    // The continuous agent wakes up again fifteen minutes later, over the same row.
    const second = await runAgent(fakeAgent)

    expect(second.suppressed).toBe(1)
    expect(second.proposed).toBe(0)
    expect(await db.select().from(proposals)).toHaveLength(1)
  })

  it('keeps a run alive when one input’s propose throws', async () => {
    const brittle: AgentSpec<FakeInput, FakePayload> = {
      ...fakeAgent,
      name: 'brittle-agent',
      async propose(input) {
        if (input.key === 'bad') throw new Error('model blew up')
        return fakeAgent.propose(input, {} as never)
      },
    }
    if (!hasAgent(brittle.name)) registerAgent(brittle)

    inputs = [
      { key: 'good-1', amount: '1.00', confidence: 0.5 },
      { key: 'bad', amount: '2.00', confidence: 0.5 },
      { key: 'good-2', amount: '3.00', confidence: 0.5 },
    ]

    const summary = await runAgent(brittle)
    expect(summary.status).toBe('succeeded')
    expect(summary.proposed).toBe(2)
    expect(summary.declined).toBe(1)
  })
})

describe('batch decisions', () => {
  it('applies each in its own transaction, so one failure does not sink the rest', async () => {
    inputs = [
      { key: 'a', amount: '1.00', confidence: 0.5 },
      { key: 'b', amount: '2.00', confidence: 0.5, explode: true },
      { key: 'c', amount: '3.00', confidence: 0.5 },
    ]
    await runAgent(fakeAgent)

    const all = await db.select().from(proposals).orderBy(proposals.subjectKey)
    const { ok, failed } = await decideMany(
      all.map((p) => p.id),
      'approve',
      { actor: 'ada', actorType: 'human' },
    )

    expect(ok).toHaveLength(2)
    expect(failed).toHaveLength(1)
    expect(failed[0]!.error).toMatch(/exploded/)

    expect(await db.select().from(journalEntries)).toHaveLength(2)

    const [stillPending] = await db
      .select()
      .from(proposals)
      .where(and(eq(proposals.subjectKey, 'b'), eq(proposals.status, 'pending')))
    expect(stillPending).toBeDefined()
  })
})

describe('the run record', () => {
  it('counts what happened and marks itself finished', async () => {
    inputs = [
      { key: 'a', amount: '1.00', confidence: 0.5 },
      { key: 'b', amount: '2.00', confidence: 0.5 },
    ]
    const summary = await runAgent(fakeAgent)

    const { rows } = await db.execute<{ status: string; considered: number; proposed: number; finished_at: string }>(
      sql`SELECT status, considered, proposed, finished_at FROM agent_runs WHERE id = ${summary.runId}::uuid`,
    )
    expect(rows[0]!.status).toBe('succeeded')
    expect(Number(rows[0]!.considered)).toBe(2)
    expect(Number(rows[0]!.proposed)).toBe(2)
    expect(rows[0]!.finished_at).not.toBeNull()
  })
})
