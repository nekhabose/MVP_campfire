/**
 * The two invariants that make this system trustworthy, proven to fail closed.
 *
 * These are not tests of application code. They bypass `postEntry` entirely and write
 * raw SQL, because the whole point is that the guarantee holds one layer *below*
 * anything an LLM — or a bug in our own code — can reach. If these pass only because
 * `postEntry` refuses first, they are worthless.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { accountId, expectRejection, periodId, truncateAll } from '../helpers'
import { CHART_OF_ACCOUNTS, normalBalanceFor } from '@/lib/ledger/chart'
import { accounts, periods } from '@/db/schema'

let cash: string
let software: string
let april: string

beforeAll(async () => {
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

  cash = await accountId('1000')
  software = await accountId('6100')
  april = await periodId('2026-04')
})

beforeEach(async () => {
  // One transaction, because the invariants are deferred constraint triggers that
  // evaluate at COMMIT. Deleting a proposal in its own transaction would orphan the
  // agent entry it backs, and the database would rightly refuse. Removing both together
  // is fine: at COMMIT the entry no longer exists, so there is nothing to check.
  await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM proposals`)
    await tx.execute(sql`DELETE FROM journal_entries`) // cascades to journal_lines
    await tx.execute(sql`DELETE FROM agent_runs`)
  })
})

/** Raw insert of an entry and its lines, deliberately not going through postEntry. */
async function rawEntry(
  tx: typeof db,
  entryId: string,
  source: 'manual' | 'agent' | 'import',
  lines: [string, string, string][], // [accountId, debit, credit]
) {
  await tx.execute(sql`
    INSERT INTO journal_entries (id, period_id, entry_date, memo, source, posted_by)
    VALUES (${entryId}::uuid, ${april}::uuid, '2026-04-15', 'raw', ${source}, 'test')
  `)
  for (const [i, [account, debit, credit]] of lines.entries()) {
    await tx.execute(sql`
      INSERT INTO journal_lines (entry_id, account_id, debit, credit, line_no)
      VALUES (${entryId}::uuid, ${account}::uuid, ${debit}, ${credit}, ${i + 1})
    `)
  }
}

const ENTRY_A = '11111111-1111-1111-1111-111111111111'
const ENTRY_B = '22222222-2222-2222-2222-222222222222'

describe('invariant 1 — a journal entry’s debits equal its credits', () => {
  it('accepts a balanced entry', async () => {
    await db.transaction(async (tx) => {
      await rawEntry(tx as typeof db, ENTRY_A, 'manual', [
        [software, '100.0000', '0'],
        [cash, '0', '100.0000'],
      ])
    })

    const { rows } = await db.execute<{ n: string }>(sql`SELECT COUNT(*) AS n FROM journal_entries`)
    expect(Number(rows[0]!.n)).toBe(1)
  })

  it('rejects an unbalanced entry at COMMIT', async () => {
    await expectRejection(
      db.transaction(async (tx) => {
        await rawEntry(tx as typeof db, ENTRY_A, 'manual', [
          [software, '100.0000', '0'],
          [cash, '0', '99.0000'],
        ])
      }),
      /unbalanced/i,
    )

    const { rows } = await db.execute<{ n: string }>(sql`SELECT COUNT(*) AS n FROM journal_entries`)
    expect(Number(rows[0]!.n), 'the rejected entry must leave nothing behind').toBe(0)
  })

  it('rejects an entry with no lines at all', async () => {
    await expectRejection(
      db.transaction(async (tx) => {
        await rawEntry(tx as typeof db, ENTRY_A, 'manual', [])
      }),
      /needs at least 2/i,
    )
  })

  it('rejects an entry with a single line', async () => {
    await expectRejection(
      db.transaction(async (tx) => {
        await rawEntry(tx as typeof db, ENTRY_A, 'manual', [[software, '100.0000', '0']])
      }),
      /needs at least 2|unbalanced/i,
    )
  })

  it('rejects a line that is both a debit and a credit', async () => {
    await expectRejection(
      db.transaction(async (tx) => {
        await rawEntry(tx as typeof db, ENTRY_A, 'manual', [
          [software, '100.0000', '100.0000'],
          [cash, '0', '100.0000'],
        ])
      }),
      /exactly_one_side/i,
    )
  })

  it('rejects a line that is neither', async () => {
    await expectRejection(
      db.transaction(async (tx) => {
        await rawEntry(tx as typeof db, ENTRY_A, 'manual', [
          [software, '0', '0'],
          [cash, '0', '0'],
        ])
      }),
      /exactly_one_side/i,
    )
  })

  it('rejects a negative amount — direction is the column, not the sign', async () => {
    await expectRejection(
      db.transaction(async (tx) => {
        await rawEntry(tx as typeof db, ENTRY_A, 'manual', [
          [software, '-100.0000', '0'],
          [cash, '0', '-100.0000'],
        ])
      }),
      /non_negative/i,
    )
  })

  it('rejects unbalancing an entry after the fact', async () => {
    await db.transaction(async (tx) => {
      await rawEntry(tx as typeof db, ENTRY_A, 'manual', [
        [software, '100.0000', '0'],
        [cash, '0', '100.0000'],
      ])
    })

    await expectRejection(
      db.execute(sql`UPDATE journal_lines SET debit = 150 WHERE debit = 100 AND entry_id = ${ENTRY_A}::uuid`),
      /unbalanced/i,
    )

    await expectRejection(
      db.execute(sql`DELETE FROM journal_lines WHERE entry_id = ${ENTRY_A}::uuid AND credit > 0`),
      /unbalanced|needs at least 2/i,
    )
  })
})

describe('invariant 2 — the agent cannot write to the ledger', () => {
  /** A run + a proposal in the given status, returning the proposal id. */
  async function proposalIn(tx: typeof db, status: string, appliedEntryId: string | null): Promise<string> {
    const { rows: runRows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO agent_runs (agent, kind) VALUES ('categorizer', 'continuous') RETURNING id
    `)
    const runId = runRows[0]!.id

    const decided = status === 'pending' ? sql`NULL` : sql`now()`
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO proposals (run_id, agent, kind, confidence, rationale, payload, subject_key, status, decided_at, decided_by, applied_entry_id)
      VALUES (${runId}::uuid, 'categorizer', 'categorize', 0.9, 'r', '{}'::jsonb, ${`s-${Math.abs(status.length)}-${appliedEntryId ?? 'none'}`},
              ${status}::proposal_status, ${decided}, ${status === 'pending' ? null : 'test'},
              ${appliedEntryId}::uuid)
      RETURNING id
    `)
    return rows[0]!.id
  }

  it('rejects an agent-sourced entry with no proposal behind it', async () => {
    await expectRejection(
      db.transaction(async (tx) => {
        await rawEntry(tx as typeof db, ENTRY_A, 'agent', [
          [software, '50.0000', '0'],
          [cash, '0', '50.0000'],
        ])
      }),
      /agents may not write to the ledger/i,
    )

    const { rows } = await db.execute<{ n: string }>(sql`SELECT COUNT(*) AS n FROM journal_entries`)
    expect(Number(rows[0]!.n)).toBe(0)
  })

  it('rejects an agent-sourced entry backed only by a PENDING proposal', async () => {
    await expectRejection(
      db.transaction(async (tx) => {
        await rawEntry(tx as typeof db, ENTRY_A, 'agent', [
          [software, '50.0000', '0'],
          [cash, '0', '50.0000'],
        ])
        // A pending proposal may not carry an applied_entry_id at all — the CHECK
        // constraint catches this before the trigger even fires.
        await proposalIn(tx as typeof db, 'pending', ENTRY_A)
      }),
      /pending_has_no_entry|agents may not write/i,
    )
  })

  it('rejects an agent-sourced entry backed by a REJECTED proposal', async () => {
    await expectRejection(
      db.transaction(async (tx) => {
        await rawEntry(tx as typeof db, ENTRY_A, 'agent', [
          [software, '50.0000', '0'],
          [cash, '0', '50.0000'],
        ])
        await proposalIn(tx as typeof db, 'rejected', ENTRY_A)
      }),
      /rejected_has_no_entry|agents may not write/i,
    )
  })

  it('accepts an agent-sourced entry backed by an APPROVED proposal in the same transaction', async () => {
    await db.transaction(async (tx) => {
      await rawEntry(tx as typeof db, ENTRY_A, 'agent', [
        [software, '50.0000', '0'],
        [cash, '0', '50.0000'],
      ])
      await proposalIn(tx as typeof db, 'approved', ENTRY_A)
    })

    const { rows } = await db.execute<{ n: string }>(
      sql`SELECT COUNT(*) AS n FROM journal_entries WHERE source = 'agent'`,
    )
    expect(Number(rows[0]!.n)).toBe(1)
  })

  it('accepts an AUTO_APPLIED proposal too', async () => {
    await db.transaction(async (tx) => {
      await rawEntry(tx as typeof db, ENTRY_B, 'agent', [
        [software, '10.0000', '0'],
        [cash, '0', '10.0000'],
      ])
      await proposalIn(tx as typeof db, 'auto_applied', ENTRY_B)
    })

    const { rows } = await db.execute<{ n: string }>(
      sql`SELECT COUNT(*) AS n FROM journal_entries WHERE source = 'agent'`,
    )
    expect(Number(rows[0]!.n)).toBe(1)
  })

  it('will not let the backing proposal be detached afterwards', async () => {
    await db.transaction(async (tx) => {
      await rawEntry(tx as typeof db, ENTRY_A, 'agent', [
        [software, '50.0000', '0'],
        [cash, '0', '50.0000'],
      ])
      await proposalIn(tx as typeof db, 'approved', ENTRY_A)
    })

    // Unlink it, and the agent entry is suddenly unbacked. The database says no.
    await expectRejection(
      db.execute(sql`UPDATE proposals SET applied_entry_id = NULL WHERE applied_entry_id = ${ENTRY_A}::uuid`),
      /agents may not write to the ledger/i,
    )

    // Deleting it is the same hole by another route.
    await expectRejection(
      db.execute(sql`DELETE FROM proposals WHERE applied_entry_id = ${ENTRY_A}::uuid`),
      /agents may not write to the ledger|violates foreign key/i,
    )
  })

  it('leaves manual and imported entries alone — the rule is about agents', async () => {
    await db.transaction(async (tx) => {
      await rawEntry(tx as typeof db, ENTRY_A, 'manual', [
        [software, '50.0000', '0'],
        [cash, '0', '50.0000'],
      ])
    })
    await db.transaction(async (tx) => {
      await rawEntry(tx as typeof db, ENTRY_B, 'import', [
        [software, '50.0000', '0'],
        [cash, '0', '50.0000'],
      ])
    })

    const { rows } = await db.execute<{ n: string }>(sql`SELECT COUNT(*) AS n FROM journal_entries`)
    expect(Number(rows[0]!.n)).toBe(2)
  })
})

describe('supporting invariants', () => {
  it('refuses to post into a closed period', async () => {
    await db.execute(
      sql`UPDATE periods SET status = 'closed', closed_at = now(), closed_by = 'test' WHERE id = ${april}::uuid`,
    )

    await expectRejection(
      db.transaction(async (tx) => {
        await rawEntry(tx as typeof db, ENTRY_A, 'manual', [
          [software, '1.0000', '0'],
          [cash, '0', '1.0000'],
        ])
      }),
      /period .* is closed/i,
    )

    await db.execute(sql`UPDATE periods SET status = 'open', closed_at = NULL, closed_by = NULL WHERE id = ${april}::uuid`)
  })

  it('refuses an entry dated outside its period', async () => {
    await expectRejection(
      db.execute(sql`
        INSERT INTO journal_entries (period_id, entry_date, memo, source, posted_by)
        VALUES (${april}::uuid, '2026-05-05', 'cutoff', 'manual', 'test')
      `),
      /falls outside period/i,
    )
  })

  it('refuses two overlapping accounting periods', async () => {
    await expectRejection(
      db.insert(periods).values({ label: '2026-04-again', startsOn: '2026-04-15', endsOn: '2026-05-15' }),
      /periods_no_overlap|exclusion/i,
    )
  })

  it('refuses a contra account carrying its family’s normal balance', async () => {
    await expectRejection(
      db.execute(sql`
        INSERT INTO accounts (code, name, type, normal_balance, is_contra)
        VALUES ('9999', 'Bad contra', 'asset', 'debit', true)
      `),
      /normal_balance_matches_type/i,
    )
  })

  it('keeps the audit log append-only', async () => {
    await db.execute(sql`INSERT INTO audit_log (actor_type, actor, action) VALUES ('human', 't', 'test')`)

    await expectRejection(db.execute(sql`UPDATE audit_log SET action = 'tampered'`), /append-only/i)
    await expectRejection(db.execute(sql`DELETE FROM audit_log`), /append-only/i)
    await expectRejection(db.execute(sql`TRUNCATE audit_log`), /append-only/i)
  })

  it('makes a decision on a proposal final', async () => {
    const { rows: runRows } = await db.execute<{ id: string }>(
      sql`INSERT INTO agent_runs (agent, kind) VALUES ('a', 'continuous') RETURNING id`,
    )
    const { rows } = await db.execute<{ id: string }>(sql`
      INSERT INTO proposals (run_id, agent, kind, confidence, rationale, payload, subject_key, status, decided_at, decided_by)
      VALUES (${runRows[0]!.id}::uuid, 'a', 'anomaly', 0.5, 'r', '{}'::jsonb, 'final-test', 'rejected', now(), 'human')
      RETURNING id
    `)

    await expectRejection(
      db.execute(sql`UPDATE proposals SET status = 'approved' WHERE id = ${rows[0]!.id}::uuid`),
      /decisions are final/i,
    )
  })
})
