# Ledger — an MVP of Campfire

A build plan for an AI-native accounting platform: a real double-entry general ledger
with agentic teammates that reconcile, categorize, flag anomalies, and write variance
commentary — every action sourced to a transaction and approved by a human before it posts.

This is a plan for a **new standalone project**, not a change to the Idea Builder repo it
currently sits next to.

---

## Part 1 — What Campfire actually is

Research done 2026-07-08. Sources at the bottom.

**Campfire** (campfire.ai) is the AI-native ERP for accounting and finance teams. Founded
2023 by John Glasgow and Fernando Sanmartín (previously Invoice2go, acquired by Bill.com;
and Trovata). Y Combinator Summer 2023. Roughly 105 employees, San Francisco, with a
London office opened June 2026. They raised a $35M Series A led by Accel in June 2025 and
a $65M Series B co-led by Accel and Ribbit in October 2025 — $100M inside about twelve weeks.

A name collision worth noting: **thecampfire.ai** is a Belgian conversational-AI agency,
unrelated. This plan concerns the ERP.

### The problem they attacked

Fast-growing companies outgrow QuickBooks and Xero, then land on NetSuite or Sage and find
them slow, expensive to implement, and hostile to modern reporting. Meanwhile the monthly
close is manual: categorizing transactions, matching bank lines to ledger entries,
reconciling accounts, recognizing revenue, and hand-writing variance commentary. Closes
run ten to fifteen days.

Campfire's customer list is largely tech: PostHog, Replit, AssemblyAI, Decagon, TwelveLabs,
CareRev, Klarity, Speak, and others.

### Ember Agents — the thing worth copying

Launched March 2026. Ember Agents are AI workers that run *inside* the ERP, split into two
kinds. **Continuous agents** run in the background without being triggered: they match bank
transactions to general-ledger entries, process accounts payable and receivable, manage
accruals, and flag anomalies, duplicate invoices, and miscoded accounts. **On-demand agents**
run on the close schedule and sit as steps in the monthly close checklist: period-over-period
flux analysis with written commentary explaining each material variance, close prep, and
board reporting.

Three design decisions underpin the product, and all three are the actual lesson:

1. **Nothing posts without review.** Agents produce output; humans review and approve.
   Confidence thresholds decide what auto-applies versus what queues for a person.
2. **Every action is logged and sourced.** Each agent action traces back to the underlying
   general-ledger data. Their phrasing: "nothing is a black box."
3. **A domain model, not a general chatbot.** They call it *Accounting Intelligence* — a
   model they describe as trained on accounting data, which understands chart-of-accounts
   structure and vendor patterns. It lets agents *act* with confidence rather than merely suggest.

They also ship **AskEmber in Slack** (June 2026) for natural-language questions against the
ledger, and claim to be the first ERP with an **MCP store** (May 2026). Their public
engineering story says the AI is built on the Claude Platform API.

### The numbers, and how much to trust them

Campfire claims closes dropping from fifteen days to three, a 90% reduction in bank
reconciliation time, and a 50% reduction in reporting time. CareRev is cited as a
NetSuite-to-Campfire migration that shortened the close from fifteen days to three.

**Treat these as marketing claims, not benchmarks.** Every figure above traces to Campfire's
own site or to their Anthropic case study — the two least neutral sources available. They
are useful as evidence that *the pain is real and buyers will pay to fix it*, which is all
this plan needs from them. Nothing in the design below depends on the numbers being accurate.

### The competitive picture

Rillet is the closest peer (also ~$100M raised, also AI-native ERP, stronger on complex
revenue recognition). Digits sells an "autonomous general ledger" plus in-house accounting
services. Basis targets accounting *firms* managing many client books. Puzzle targets early
startups on modern fintech rails and partners with firms rather than replacing them. Numeric
does close management and reconciliation alongside an existing ERP.

Third-party comparisons put Campfire's weaknesses at: new and less battle-tested than legacy
ERPs, less customization than Rillet, unproven near IPO scale, no native inventory, supply
chain, CRM, or billing. Neither Campfire nor Rillet serves multi-entity, multi-geography
complexity or heavily regulated industries well.

---

## Part 2 — MVP scope

### The thesis

The general ledger is not the hard part; it is a well-understood double-entry data model that
can be built correctly in a couple of weeks. The hard part — and the entire reason Campfire
raised $100M — is **agents that touch the books and are trusted to do so.** So the MVP builds
the smallest correct ledger that can support real agents, and then invests everything else in
the agent layer, the approval gate, and the audit trail.

### In scope

- **Ledger core.** Chart of accounts, journal entries with enforced double-entry balance,
  accounting periods with open/close state, trial balance, P&L, balance sheet.
- **Ingestion.** CSV upload for bank transactions and invoices. A seed script generates a
  realistic multi-month company so the agents have something to chew on from minute one.
- **Continuous agents.** Transaction matching (bank line → journal entry), auto-categorization,
  anomaly detection, duplicate-invoice detection.
- **On-demand agents.** Flux analysis with written commentary; a close checklist whose steps
  are agent runs.
- **The approval gate.** Every agent proposal lands in a review queue with a confidence score,
  a plain-English rationale, and links to the source rows. Configurable auto-apply threshold
  per agent. Nothing mutates the ledger except through an approved proposal.
- **The audit log.** Append-only. Every proposal, every decision, every posting, with actor
  (agent or human), timestamp, and the exact ledger rows touched.
- **Ask.** Natural-language questions over the ledger, answered with numbers that came from
  SQL, not from the model.

### Explicitly out of scope

Multi-entity consolidation. Multi-currency. Revenue recognition (ASC 606). Lease accounting.
Multi-book. Payroll. Inventory. Real bank feeds (Plaid). Live QuickBooks/NetSuite migration.
Slack integration. MCP store. Auth and multi-tenancy beyond a single workspace. SSO. A
domain-specific fine-tuned model.

Each of these is a real Campfire feature. None of them is needed to prove the core claim.

### The one design rule that matters most

**The model never does arithmetic, and the model never invents a number.**

Every figure that reaches a user or a journal entry is computed by SQL over the ledger. The
LLM's job is narrower and genuinely hard: propose which bank line pairs with which entry,
propose which account a transaction belongs in, judge whether a variance is worth explaining,
and *write the explanation*. It supplies judgment and prose. The database supplies truth.

Concretely, the flux-analysis agent does not receive "here are the transactions, compute the
variance." It receives a variance that Postgres already computed, plus the transactions that
drive it, and is asked to explain why. This eliminates the single most dangerous failure mode
of an LLM in accounting — a confidently wrong total — and it is why the agent layer can be
trusted enough to have an auto-apply threshold at all.

---

## Part 3 — Architecture

### Stack

- **Next.js (App Router) + TypeScript.** One codebase, server actions for mutations, React
  Server Components for the ledger views, SSE for streaming agent runs.
- **Postgres + Drizzle ORM.** Postgres, not SQLite: money needs `numeric`, and the agent
  runner needs `SELECT … FOR UPDATE` and real transactions. Neon via the Vercel Marketplace.
- **Claude via the Anthropic TypeScript SDK.** `claude-opus-4-8` for agent reasoning and
  commentary. `claude-haiku-4-5` for the high-volume, low-judgment classification pass, where
  cost per row matters and the task is easy.
- **Money is `numeric(20,4)`, never a float.** Parsed and compared as integer minor units in
  application code.

### Claude API specifics

Verified against the current API reference, because several of these differ from what is
widely written online:

- Adaptive thinking: `thinking: { type: "adaptive" }`. On Opus 4.8 the `budget_tokens` form
  is **removed** and returns a 400. Omitting `thinking` entirely means the model runs *without*
  thinking, so it must be set explicitly.
- `temperature`, `top_p`, and `top_k` are removed on Opus 4.8 and return a 400. Steer with
  prompting.
- Depth is controlled by `output_config: { effort: "low" | "medium" | "high" | "xhigh" | "max" }`,
  default `high`.
- Structured output is `output_config: { format: … }`. The older top-level `output_format` is
  deprecated. With Zod, use `client.messages.parse()` and `zodOutputFormat(Schema)`.
- Tools that must return exactly-shaped input get `strict: true` on the tool definition, with
  `additionalProperties: false` and a `required` array in the schema.
- Prompt caching is a **prefix match**: put the chart of accounts and the agent's system prompt
  in a stable prefix with `cache_control: { type: "ephemeral" }`, and keep the per-row payload
  after it. The minimum cacheable prefix on Opus 4.8 is 4096 tokens — a shorter prefix silently
  does not cache. Verify with `usage.cache_read_input_tokens`; if it is zero across identical
  runs, something in the prefix is changing.

Pricing at time of writing: Opus 4.8 is $5 per million input tokens and $25 per million output.
Haiku 4.5 is $1 and $5. Cache reads cost about a tenth of base input. This is why the
categorization pass runs on Haiku with an aggressively cached prefix — it is the only agent
that sees every row.

### Data model

```
accounts            id, code, name, type (asset|liability|equity|revenue|expense),
                    normal_balance, parent_id
periods             id, starts_on, ends_on, status (open|closing|closed)
journal_entries     id, period_id, entry_date, memo, source (manual|agent|import),
                    posted_at, posted_by
journal_lines       id, entry_id, account_id, debit numeric(20,4), credit numeric(20,4)
                    -- CHECK: exactly one of debit/credit is nonzero
                    -- enforced per entry: SUM(debit) = SUM(credit)
bank_transactions   id, posted_on, description, amount, counterparty,
                    matched_line_id nullable
invoices            id, vendor, invoice_number, issued_on, amount, fingerprint
agent_runs          id, agent, kind (continuous|on_demand), period_id,
                    started_at, finished_at, status, token_usage
proposals           id, run_id, agent, kind, confidence numeric(3,2),
                    rationale text, payload jsonb, source_refs jsonb,
                    status (pending|approved|rejected|auto_applied),
                    decided_by, decided_at, applied_entry_id nullable
audit_log           id, at, actor_type (human|agent), actor, action,
                    proposal_id nullable, entry_id nullable, detail jsonb
```

Two invariants enforced in the database, not in application code, because application code
is where bugs live:

1. A journal entry's debits equal its credits. A deferred constraint trigger on
   `journal_lines` checks the sum per `entry_id` at commit.
2. No row in `journal_entries` with `source = 'agent'` may exist without a `proposals` row
   whose `status` is `approved` or `auto_applied` and whose `applied_entry_id` points back at
   it. A foreign key plus a trigger. **The agent cannot write to the ledger. It can only write
   a proposal.** That is the entire safety model, and it lives one layer below anything an
   LLM can reach.

### The agent runner

Each agent is a module exporting a spec:

```ts
type AgentSpec<TPayload> = {
  name: string
  kind: 'continuous' | 'on_demand'
  gather: (ctx: Ctx) => Promise<Input[]>        // SQL only. No model.
  propose: (input: Input, ctx: Ctx) => Promise<Proposal<TPayload>>  // model call
  apply: (payload: TPayload, tx: Tx) => Promise<EntryId>            // SQL only. No model.
  autoApplyAbove: number                        // confidence threshold, 0..1
}
```

`gather` and `apply` never call the model. `propose` never touches the ledger. This split is
what makes the system auditable: the only thing the model produced is the `payload` and the
`rationale`, and both were reviewed against `source_refs` before `apply` ran.

Continuous agents run on a Vercel cron every fifteen minutes over unprocessed rows. On-demand
agents are triggered from the close checklist and stream progress to the browser over SSE.

### The six agents

**Matcher** (continuous, Opus). Given an unmatched bank transaction and the candidate journal
lines within a date and amount window that SQL pre-filtered, choose the match or decline.
Returns `{ lineId | null, confidence, rationale }` via structured output. Auto-applies above
0.95 — an exact amount-and-date match with a clean counterparty string is not a judgment call.

**Categorizer** (continuous, Haiku). Given an uncategorized transaction and the chart of
accounts, choose an account. The chart of accounts and few-shot examples sit in a cached
prefix; only the transaction varies. Auto-applies above 0.90 when the vendor has three or more
prior entries all coded to the same account, and never otherwise — the first time you see a
vendor is exactly when you should ask a human.

**Duplicate detector** (continuous, no model). Deterministic: fingerprint on
`(vendor, invoice_number)`, plus a near-match on `(vendor, amount, issued_on ± 3 days)`.
There is no reason to spend a token on this, and a model would be worse at it. Not every agent
needs an LLM, and pretending otherwise is how AI products get slow and expensive.

**Anomaly detector** (continuous, Opus). Given a transaction and the trailing twelve-month
distribution for its account and vendor — computed in SQL — decide whether it is worth a human
looking at, and say why. Never auto-applies; its only output is a flag.

**Flux analyst** (on-demand, Opus, effort `high`). Receives variances that SQL already computed
per account for the period versus the prior period, along with the driving transactions for any
variance above a materiality threshold. Writes commentary explaining each. Never auto-applies;
commentary is reviewed before it lands in the close package.

**Ask** (on-demand, Opus). Natural language over the ledger. The model gets a set of
`strict: true` read-only tools — `trial_balance(period)`, `account_activity(account, period)`,
`vendor_spend(vendor, from, to)` — and composes them. It never receives raw SQL access and never
states a number that did not come back from a tool call. The response cites the tool calls that
produced each figure.

---

## Part 4 — Build order

Each phase ends in something demonstrable. Do not start a phase before the previous one's
verification passes.

**Phase 1 — Ledger (week 1).** Schema, migrations, both database invariants with tests that
prove an unbalanced entry and an unbacked agent entry are *rejected*. Seed script generating
six months of a fictional SaaS company: bank transactions, invoices, journal entries, three
deliberately planted duplicates, four miscoded transactions, and two genuine anomalies. Trial
balance and P&L views.
*Done when:* the trial balance balances, and both invariant tests fail closed.

**Phase 2 — Agent runner and the approval gate (week 2).** The `AgentSpec` machinery, the
proposals table, the review queue UI, the audit log, the confidence threshold, and `apply`
inside a transaction. Build this with a **fake agent** that returns canned proposals — no model
calls yet. The gate is the load-bearing piece and deserves to be tested without LLM
nondeterminism in the way.
*Done when:* a canned proposal can be approved, rejected, and auto-applied, and every path
lands in the audit log with correct source refs.

**Phase 3 — Continuous agents (week 3).** Duplicate detector first (no model — proves the
runner end to end). Then Categorizer on Haiku with the cached prefix; check
`cache_read_input_tokens` is nonzero before moving on. Then Matcher, then Anomaly detector.
*Done when:* running against the seed data surfaces all three planted duplicates and at least
three of the four miscodings, with no false postings to the ledger.

**Phase 4 — Close (week 4).** Periods, the close checklist, Flux analyst with streaming SSE,
and the close package view.
*Done when:* a period can be closed end to end and the flux commentary correctly explains a
variance that was planted in the seed data.

**Phase 5 — Ask (week 5).** The read-only tool set, the tool-calling loop, citation rendering.
*Done when:* "why did hosting cost jump in April" returns the right number *and* the right
reason, and the number provably came from a tool result.

### How each phase is verified

Not by unit tests alone. The seed data is built with known planted defects, so every agent has
a ground truth to be scored against. Precision and recall on the planted set is the metric,
checked into the repo, and run on every prompt change. An agent whose recall drops when a
prompt is edited should fail CI.

---

## Part 5 — Risks

**The auto-apply threshold is the whole product, and confidence scores from an LLM are not
calibrated probabilities.** A model saying 0.95 does not mean it is right 95% of the time.
Mitigation: start every agent at `autoApplyAbove: 1.01` — that is, auto-apply nothing. Run in
shadow mode against the seed set and against real reviewed data, measure the *actual* accuracy
at each self-reported confidence band, and only then set a threshold where measured precision
exceeds 99%. Ship with auto-apply off and earn it.

**Reconciliation is where the value is claimed to be, and it is combinatorial.** Many-to-one
matches (one bank deposit covering five invoices) are the real world and are much harder than
the one-to-one case. The MVP handles one-to-one and *declines* on ambiguity rather than
guessing. Declining is a correct answer.

**Accounting correctness is not a thing to vibe.** Sign conventions on contra accounts,
accrual timing, and period cutoffs are places where a plausible-looking implementation is
wrong in ways that only surface at audit. Get one accountant to review the chart of accounts
and the seed company's books before Phase 3.

**Campfire has $100M and 105 people.** This MVP is not competitive with them and should not
pretend to be. What it is: a working demonstration that the continuous/on-demand agent split,
gated by a hard approval boundary in the database, is the correct architecture for letting a
model touch a system of record. That thesis is portable to any domain with a ledger and a
regulator — which is a considerably larger surface than accounting.

---

## Sources

- [Campfire](https://campfire.ai/) — product, Ember, customers
- [Introducing Ember Agents](https://campfire.ai/blog/introducing-ember-agents) — continuous vs. on-demand, approval model, Accounting Intelligence
- [Campfire on Y Combinator](https://www.ycombinator.com/companies/campfire-2) — founding, funding, target market
- [Campfire accelerates accounting with Claude](https://claude.com/customers/campfire) — architecture, claimed metrics
- [Campfire raises $65M Series B](https://www.prnewswire.com/news-releases/campfire-raises-65-million-series-b-to-redefine-how-finance-works-in-the-ai-era-302585077.html)
- [CareRev moves from NetSuite to Campfire](https://campfire.ai/blog/carerev-moves-from-netsuite-to-campfire-to-accelerate-its-accounting-close)
- [Rillet vs Campfire](https://www.numeric.io/blog/rillet-vs-campfire) — competitive gaps
- [Campfire launches Ember Agents](https://fortune.com/press-releases/campfire-ember-agents-ai-workers-finance-accounting-2026-03-12/) (Fortune press release)
