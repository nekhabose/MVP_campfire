<div align="center">

# Ledger

**A double-entry general ledger with agentic teammates.**

Agents read the books, find what a controller would find, and propose a change.
They cannot post it. The database will not let them.

</div>

---

## The premise

Most "AI for accounting" demos put a language model next to a ledger and hope. This one
starts from the opposite assumption: **a model will eventually be wrong, confidently, in
prose that reads perfectly.** So the architecture is built to make that harmless.

Two guarantees, both enforced by Postgres rather than by application code:

**1. Every journal entry balances.** Debits equal credits, checked at `COMMIT` by a
deferred constraint trigger.

**2. An agent-sourced entry cannot exist without an approved proposal behind it.**

```
journal entry 4f3a… has source=agent but no approved proposal backs it;
agents may not write to the ledger
```

That message comes from the database, not from a service layer, not from a middleware, not
from a prompt. It is one layer below anything a model — or a bug in this repository — can
reach. `tests/db/invariants.test.ts` proves it by writing raw SQL that bypasses every
application-level guard on purpose.

And one discipline, enforced by design:

**3. The model never does arithmetic and never invents a number.** Every figure comes out
of SQL. The model supplies judgment and prose. When it writes an answer, each currency
figure in it is checked against the query results it actually saw — and any figure that
isn't there is shown to you in red instead of rendered as fact.

---

## What it does

Five agents. Four watch continuously; one runs when you close the month.

| Agent | What it looks for |
|---|---|
| **Duplicate detector** | The same vendor invoice, paid twice. Exact matches and near ones, weighted differently — a re-issue and a duplicate look identical from the outside. |
| **Matcher** | Bank lines against journal entries already on the books. **Declines when the answer is ambiguous**, which is most of the skill. |
| **Categorizer** | Uncoded spend into the chart of accounts. Vendor history is evidence, not destiny. |
| **Anomaly detector** | Transactions outside their own trailing distribution. One period at a time, because a queue that refills with last month's known events is a queue people stop reading. |
| **Flux analyst** | Period-over-period variance commentary, sourced to the transactions that drive it. The approved commentary *is* the close package. |

Plus **Ask**: questions about the books, answered from the books through five read-only
queries, with every figure cited.

Everything an agent produces is a **proposal**. A proposal is inert. A person approves it,
and only then — inside a single transaction, alongside the audit row that describes it —
does the ledger move.

> Every agent ships with `autoApplyAbove: 1.01`. That means auto-apply nothing. An LLM
> reporting 95% confidence is not right 95% of the time; that number is a token, not a
> probability. Lower the threshold when `npm run score` says you've earned it.

---

## Quick start

Requires **Node 20+** and **Postgres 14+** running locally.

```bash
npm install
cp .env.example .env          # DATABASE_URL defaults to postgres://localhost:5432/ledger
npm run db:setup              # reset, migrate, seed six months of books
npm run dev                   # http://localhost:3000
```

**No API key is needed.** With no key, every agent falls back to a real rules-based path and
reports honestly lower confidence. The ledger, the agents, the approval gate, and the close
all work. Only *Ask* requires a model, and it says so.

To run against a model, set one key. **DeepSeek is the primary provider**:

```bash
DEEPSEEK_API_KEY="..."     # deepseek-reasoner (judgment) + deepseek-chat (classification)
ANTHROPIC_API_KEY="..."    # fallback: claude-opus-4-8 + claude-haiku-4-5
LLM_PROVIDER="deepseek"    # optional: force one. Without its key, this is a startup error.
```

The sidebar always shows which model is actually thinking. Agents name a *role*, not a
model, and the audit log records the model that really ran.

Try it in this order:

1. **Overview** — the trial balance is in balance, and the balance sheet balances. Every
   number on the page came from SQL.
2. **Run an agent** from the sidebar card. Watch it stream: `considering… proposed…
   declined…`. The declines are the interesting part.
3. **Review queue** — approve one. Watch the ledger move and the audit trail grow.
4. **Close** — the checklist turns green because the books changed, not because you ticked
   anything. Run the flux analyst, approve its commentary, then lock the period.
5. **Audit trail** — every decision, permanently. That table refuses `UPDATE`, `DELETE`,
   and `TRUNCATE`.

---

## The seed is not decoration

`npm run db:seed` builds six months of books for *Lantern Data, Inc.* — deferred revenue,
an open payable, real liabilities, a hosting cost that steps up in April and stays.

It also plants **defects on purpose**, and writes what it planted to
`db/seed/ground-truth.json`:

- **3 duplicate invoices** — one exact (differing only by punctuation), two near.
- **16 transactions to categorize**, of which **4 are traps**: a Google Cloud bill that is
  cost of revenue and not a software subscription; a WeWork charge that is an offsite, not
  rent; a Stripe line that is a processing fee, not a bank fee; and $18,000 of MacBooks that
  must be capitalized rather than expensed — from a vendor with no history at all.
- **2 anomalies** — an AWS bill roughly 4× its trailing mean, and a $47,500 first invoice
  from a law firm nobody has used before.
- **2 payments that must be declined** — two identical $12,500 Cloudflare charges. There is
  no way to know which journal entry each settles. Guessing is the failure mode.

`npm run score` grades the agents against that file.

```
duplicate-detector       precision 100.0%   recall 100.0%   F1 100.0%   (tp 3, fp 0, fn 0)
matcher                  precision 100.0%   recall 100.0%   F1 100.0%   (tp 6, fp 0, fn 0)
                         both must-decline lines declined
categorizer              accuracy  100.0%   (16/16)  all four traps caught
anomaly-detector         precision 100.0%   recall 100.0%   F1 100.0%   (tp 2, fp 0, fn 0)

after a full pass: 0 journal entries with source='agent'; all proposals still pending
```

Run it on **every prompt change**. A prompt edit that improves one number and quietly ruins
another is the normal case, not the exception.

---

## Architecture

```
db/migrations/0000_ledger.sql   the invariants. hand-written, the source of truth
db/schema.ts                    Drizzle mirror of the above

lib/money.ts                    bigint minor units at scale 4. never a float
lib/ledger/queries.ts           every number in the product
lib/ledger/post.ts              the only writer of journal entries
lib/agents/gate.ts              the only path from a proposal to the ledger
lib/agents/*.ts                 five agents
lib/close/service.ts            the close: four of six steps are derived
lib/audit.ts                    append-only, enforced by trigger

app/                            six pages, server components by default
tests/db/invariants.test.ts     raw SQL, proving the guarantees fail closed
tests/scoring/                  precision and recall against the planted defects
```

An agent is a value, not a class:

```ts
interface AgentSpec<TInput, TPayload> {
  gather(ctx): Promise<TInput[]>              // SQL only. no model.
  propose(input, ctx): Promise<Draft | null>  // model only. no database. null = decline.
  apply(payload, tx, ctx): Promise<Result>    // SQL only, in the caller's transaction.
  autoApplyAbove: number                      // 1.01 until measured otherwise
}
```

`propose` has no database handle. `apply` has no model client. The split is the point.

---

## Commands

| Command | |
|---|---|
| `npm run dev` | Start the app |
| `npm run db:setup` | Reset, migrate, seed |
| `npm run agents:run` | Run the four continuous agents from the CLI |
| `npm test` | 97 tests, eight files, hermetic |
| `npm run score` | Precision and recall against the planted defects |
| `npm run verify:books` | The seed's statements balance |
| `npm run verify:close` | Drive a period to locked, against real Postgres |
| `npm run verify` | typecheck + test + build |

`SCORE_LIVE=1 npm run score` grades the real models instead of the offline rules.

---

## Stack

Next.js 16 (App Router) · React 19 · TypeScript · Tailwind v4 · Postgres 14 · Drizzle ORM ·
DeepSeek (`deepseek-reasoner`, `deepseek-chat`) with Anthropic (`claude-opus-4-8`,
`claude-haiku-4-5`) as a fallback provider.

Postgres rather than SQLite for three reasons that are not negotiable: `numeric(20,4)` for
money, deferred constraint triggers for the invariants, and `SELECT … FOR UPDATE` so two
reviewers clicking *Approve* at the same moment cannot both win.

Design palette taken from [campfire.ai](https://campfire.ai): moss ground, cream text,
lime for the affirmative, orange held back for small marks. Lavender marks anything a
machine produced — a number in lavender was proposed; a number in ink was posted.

---

## License

MIT
