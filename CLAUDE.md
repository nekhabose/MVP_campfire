# CLAUDE.md

Working notes for anyone — human or model — changing this repository.

Read this before touching `lib/agents/`, `lib/ledger/`, or `db/migrations/`. It records
decisions that are load-bearing and not obvious from the code.

---

## The one idea

**The agent cannot write to the ledger. It can only write a proposal.**

This is not a convention. It is a deferred constraint trigger in
`db/migrations/0000_ledger.sql`, one layer below anything an LLM — or a bug in our own
application code — can reach:

```sql
-- assert_agent_entry_is_backed(uuid)
RAISE EXCEPTION 'journal entry % has source=agent but no approved proposal backs it;
                 agents may not write to the ledger', entry_id;
```

If you find yourself wanting to relax this, you want a different feature.

The second invariant is its sibling: **debits equal credits, per entry, checked at
COMMIT.** Both are deferred (`DEFERRABLE INITIALLY DEFERRED`) because both are only true
once a transaction finishes; an entry is legitimately unbalanced between its first and
second `INSERT`.

`tests/db/invariants.test.ts` proves both by writing **raw SQL that bypasses `postEntry`
entirely**. If those tests ever pass only because application code refused first, they are
worthless. Do not "fix" them by routing through the helpers.

## The second idea

**The model never does arithmetic and never invents a number.**

Every figure in the product comes out of SQL (`lib/ledger/queries.ts`). The model supplies
judgment and prose. This is enforced three ways:

1. `AgentSpec` is split into `gather` (SQL only) → `propose` (model only) → `apply` (SQL
   only, inside the caller's transaction). `propose` has no database handle. `apply` has
   no model client.
2. Agent payloads carry decimal strings **verbatim from the query that produced them**.
   The flux analyst's `current`/`prior`/`delta` are not recomputed anywhere.
3. `ask` verifies every currency figure in the model's prose against the amounts its tools
   actually returned (`verifyCitations`), and reports the unaccounted-for ones to the UI in
   red rather than rendering them as fact.

## Money

`lib/money.ts`. `Money = bigint`, minor units at scale 4. **Never a float, anywhere.**

- Parse with `fromDecimal` (tolerates `$`, commas, accounting parens; *refuses* to silently
  drop precision past 4 decimal places).
- Round **only** at the presentation boundary (`format`) and in `mulRatio`, half away from
  zero.
- `pg.types.setTypeParser` keeps `numeric`, `int8`, and `date` as strings on the wire, so a
  value never passes through a JS `number` on its way out of Postgres.

Statistical aggregates (`AVG`, `STDDEV_SAMP`, `PERCENTILE_CONT`) return more precision than
`numeric(20,4)` and will throw `MoneyError` if fed to `fromPg`. `trailingStats` therefore
`ROUND(..., 4)` in SQL. Those are descriptive statistics, not ledger money.

## Agents

Five, in `lib/agents/`. Four continuous, one on-demand.

| Agent | Kind | Model | Notes |
|---|---|---|---|
| `duplicate-detector` | continuous | none | Pure SQL. Exact match 0.99, near match 0.72. |
| `matcher` | continuous | reasoning | Returns a 1-based **index**, `0` = decline. |
| `categorizer` | continuous | classify | Cached prefix; vendor-history veto on auto-apply. |
| `anomaly-detector` | continuous | reasoning | Scans **exactly one period**. |
| `flux-analyst` | on-demand | reasoning | Approved proposals **are** the close package. |

Rules that cost real debugging to learn:

- **Every agent ships with `autoApplyAbove: NEVER_AUTO_APPLY` (1.01) — auto-apply nothing.**
  An LLM reporting 0.95 is not right 95% of the time; that number is a token, not a
  probability. Lower it only after `npm run score` shows measured precision above 99% in
  the band you are opening. Earn it.
- **Declining is a correct answer.** The matcher returns `null` rather than guessing, and
  the seed contains two identical $12,500 CLOUDFLARE payments that it *must* decline. The
  scoring harness fails if it doesn't. Check ambiguity (`winners.length > 1`) *before*
  absence (`best === 0`) — they deserve different rationales.
- **`subjectKey` suppression counts any prior proposal, including a rejected one.** A human
  saying "no" is a decision. An agent waking up fifteen minutes later to re-propose the
  same thing is how a review queue becomes something people stop reading.
- **The anomaly detector scans one period.** It used to scan all non-closed periods and
  dutifully re-flagged last month's known spikes. Same reason.
- **The categorizer must not touch rows the matcher can settle.** Its `gather` filters out
  bank lines with `candidateCounts(db) > 0` (`lib/agents/matching.ts`), or the two agents
  double-post the same transaction.
- `CONTINUOUS_ORDER` in `lib/agents/index.ts` is dependency order, not preference.

### Providers

Agents name a **role**, never a model: `REASONING` for judgment, `CLASSIFY` for the
high-volume coding pass. `lib/llm/provider.ts` resolves the role. Precedence:

    LLM_PROVIDER > DEEPSEEK_API_KEY > ANTHROPIC_API_KEY > offline

| Provider | reasoning | classify |
|---|---|---|
| **deepseek** (primary) | `deepseek-reasoner` | `deepseek-chat` |
| anthropic | `claude-opus-4-8` | `claude-haiku-4-5` |

The runner resolves the role at run time and writes the **resolved model id** to
`agent_runs.model` and the audit detail. An audit row naming a model that did not do the
work is worse than one naming none, so offline runs record `null`.

`LLM_PROVIDER` set without its key is a startup error, not a silent fallback.

### DeepSeek (`lib/llm/deepseek.ts`)

Plain `fetch` against the OpenAI-compatible endpoint. Two differences that are not cosmetic:

- **No schema-enforced output.** Anthropic validates against Zod at the tool-call layer and
  makes the model retry. DeepSeek has only `response_format: { type: 'json_object' }` —
  valid JSON, arbitrary shape. So `structuredDeepSeek` validates, **repairs once** by
  handing the model its own Zod error, then throws. `runAgent` counts a throwing `propose`
  as a decline. A malformed response never becomes a proposal.
- **JSON mode requires the literal word "json" in the prompt** or the request 400s.
  `jsonInstruction` guarantees it and embeds the JSON Schema.
- Caching is automatic and server-side; there is no `cache_control` breakpoint and no
  4096-token minimum. Hits come back as `prompt_cache_hit_tokens`.

Models fence their JSON and the reasoner prepends prose despite instructions. `extractJson`
handles both. Both behaviours are pinned in `tests/unit/deepseek.test.ts`, which stubs
`fetch` and costs nothing to run.

### Offline mode

With no provider key at all, `isOffline()` is true and every agent takes a **real
rules-based path** with honestly lower confidence. These are not stubs — the scoring
harness grades them with the same thresholds as the models, which is what makes CI
hermetic. `SCORE_LIVE=1` grades the real models instead.

`tests/setup.ts` deletes **every** provider key and `LLM_PROVIDER`. One key exported in a
developer's shell would otherwise turn the whole suite into a live, billed run.

`ask` is the one feature that genuinely requires a provider, and it says so rather than
guessing. It has one implementation per provider (`askDeepSeek` / the Anthropic loop) that
share `runTool`, `renderForModel`, and `verifyCitations` — the guarantees are ours, only
the loop is the provider's.

### The Anthropic SDK (verified, not remembered)

- `claude-opus-4-8` and `claude-haiku-4-5`.
- `thinking: { type: 'adaptive' }`. **`budget_tokens` is a 400 on Opus 4.8.**
- `temperature` / `top_p` / `top_k` are **removed** on Opus 4.8 — sending one is a 400.
- `output_config: { effort: 'low'|'medium'|'high'|'xhigh'|'max' }`, default `high`.
- **Haiku 4.5 supports neither adaptive thinking nor `effort`.** Both return 400. It gets
  structured output and prompt caching only. `lib/llm/client.ts` applies `thinking` and
  `effort` only when `model.startsWith('claude-opus')`.
- Structured output is `output_config: { format: zodOutputFormat(Schema) }` +
  `client.messages.parse()` → `response.parsed_output`.
- **The prompt-caching minimum prefix is 4096 tokens on both models.** Shorter prefixes
  silently do not cache. `ACCOUNTING_POLICY` is long partly for this reason. Verify with
  `usage.cache_read_input_tokens`.

## The approval gate

`lib/agents/gate.ts` is the only path from a proposal to the ledger. It takes a row lock
(`SELECT … FOR UPDATE`), runs the agent's `apply`, updates the proposal, and writes the
audit rows — all in one transaction. If `apply` throws, the ledger did not move and the
proposal is still pending. There is no state in between.

`applyAndSettle` records `ledger.entry.posted` whenever `apply` returns an `entryId`. The
gate is the single chokepoint every agent posting passes through, so it is the right place
for that event. Manual postings use `postEntryWithAudit` instead.

The audit log is append-only, enforced by trigger: it refuses `UPDATE`, `DELETE`, and
`TRUNCATE`. `tests/helpers.ts` suspends that trigger for exactly one `TRUNCATE` statement
and restores it immediately — do that nowhere else.

## The close

`lib/close/service.ts`. Six steps; **four are derived**. Their status is a query against the
books, recomputed on every page load. A step is complete because the condition it names is
true, not because anyone ticked it.

- `flux_analysis` completes from inside the flux analyst's `apply`, when the last pending
  commentary for the period is approved.
- `lock_period` is the one purely human act.
- Every step that is neither complete nor skipped contributes a **blocker with a sentence
  in it**. "You cannot close this period" next to an empty blocker list is the worst thing
  the page could say.
- Closing means the database refuses entries dated inside the period
  (`assert_period_open`). Not a flag the UI honours — a door the database holds shut.

## Testing

`npm run verify` = typecheck + `vitest run` + `next build`.

| Command | What it proves |
|---|---|
| `npm test` | 97 tests, eight files, hermetic (no API key needed) |
| `npm run score` | Precision/recall against the planted defects |
| `npm run verify:books` | The seed's trial balance and balance sheet balance |
| `npm run verify:close` | A period goes from untouched to locked, against real Postgres |

The seed contains **deliberately planted defects**, checked into the repo as
`db/seed/ground-truth.json`: 3 duplicates, 16 categorization targets (4 of them traps), 2
anomalies, 6 matcher targets, and 2 that must be declined. `tests/scoring/` grades the
agents against them. **Run it on every prompt change.** A prompt edit that improves one
number and quietly ruins another is the normal case, not the exception.

Current offline scores: duplicates 100/100, matcher 100/100 with both declines correct,
categorizer 16/16 including all four traps, anomalies 100/100. After a full pass: **zero
`source='agent'` journal entries**, every proposal still `pending`.

Two testing traps, both of which have already bitten:

1. **Drizzle wraps driver errors.** `error.message` is `Failed query: commit`; the real
   Postgres message is on `error.cause`. `expect(...).rejects.toThrow(/unbalanced/)` will
   pass vacuously. Use `expectRejection` from `tests/helpers.ts`, which walks the chain.
2. **Cleanup must respect deferred triggers.** Deleting a proposal in its own transaction
   orphans the agent entry it backs, and the database rightly refuses. Delete proposals,
   entries, and runs *inside one transaction*.

## UI

Next.js App Router, server components by default. Client components exist only where there
is genuine interaction: `nav`, `proposal-card`, `run-agent`, `close-checklist`, `ask-console`.

Design system in `app/globals.css` (Tailwind v4 `@theme`) and `components/ui.tsx`. The
palette is Campfire's, taken from campfire.ai's own demo modal: moss ground, cream text,
lime affirmative, orange held back. Three rules hold it together:

- **Lime (`#b3ed97`) marks the affirmative** — the one action per screen you should take
  next, on near-black text, exactly as Campfire's own Submit button is.
- **Ember (`#e8783c`) is held back** for small marks: the flame, the pending count, a
  focus ring. An accent that appears on every button is not an accent.
- **Lavender marks anything a machine produced.** A number in lavender was proposed; a
  number in ink was posted. A reviewer should never have to ask which they are looking at.

Moss carries the chrome — sidebar, period pills, the checklist's completed steps. The
financial surfaces stay light on white: a trial balance is read in columns for minutes at
a time, and cream-on-moss is a worse contrast for that than ink-on-white. Green frames the
tables; it does not fill them.

Every currency figure renders through `<Amount>`: tabular, right-aligned, rounded once, at
the boundary. Do not format money anywhere else.

Campfire's own typeface (`denim`) is proprietary; Inter Tight + Inter is the substitute.

## Changelog

Append here on every change. Newest last.

- **Phase 0** — Scaffold: Next.js 16 + React 19 + Tailwind v4, Postgres 14 + Drizzle,
  `lib/money.ts`, `lib/dates.ts`, design tokens.
- **Phase 1** — Ledger core. Hand-written `0000_ledger.sql` as the source of truth: both
  invariants, period exclusion constraint, append-only audit log, contra-account check.
  `postEntry` as the only writer. Seed with planted defects + `ground-truth.json`.
- **Phase 2** — `AgentSpec`, registry, runner, approval gate, audit log. Row locking,
  suppression, rollback-on-apply-failure.
- **Phase 3** — The four continuous agents, offline rules paths, scoring harness. Fixed:
  categorizer/matcher double-posting; matcher decline ordering; anomaly detector's
  period scope; `trailingStats` precision overflow.
- **Phase 4** — Close checklist (derived statuses, named blockers), flux analyst over SSE,
  close package. `verify-close.ts` drives a period to locked and proves the database
  refuses post-close entries.
- **Phase 5** — Ask: five read-only tools, manual tool loop, citation verification. Fixed a
  real bug in `verifyCitations`, which rounded when building its known-figures set and so
  falsely accused any correctly-cited figure ending in ≥ 50¢.
- **Gate** — `applyAndSettle` now records `ledger.entry.posted`. Agent postings previously
  reached the ledger without a ledger-level audit event.
- **UI** — Six pages, Campfire palette, SSE progress stream, citation rendering.
- **Tests** — `expectRejection` added after discovering that every DB-invariant assertion
  was matching Drizzle's wrapper message rather than the trigger's.
- **Drill-down** — `app/ledger/[code]` renders `accountActivity`, which had no page behind
  it. Trial-balance rows, overview period rows, and close blockers are now links: a
  blocker that names a problem without offering the way to it is decoration. Added
  `findAccountDef` (returns `undefined`) so a bad URL segment 404s instead of throwing a
  500; `accountDef` still throws, because for internal callers an unknown code is a bug.
- **`run-agent` key collision** — `setLines` read `counter.current` inside the updater,
  which React runs at flush time, so two SSE events in one tick got the same key. Read the
  ref before calling `setLines`, never inside it.
- **Providers** — DeepSeek is now primary. Agents name a role (`REASONING`/`CLASSIFY`);
  `lib/llm/provider.ts` resolves it, and the runner records the *resolved* model id so the
  audit trail cannot claim Claude ran when DeepSeek did. `lib/llm/deepseek.ts` adds
  structured output (validate → repair once → throw) and an OpenAI-shaped tool loop for
  `ask`. `tests/setup.ts` now strips every provider key.
- **Palette** — re-cut from Campfire's demo modal: moss chrome, cream text on it, lime as
  the primary action (with near-black text), ember demoted to marks. `primary` was orange;
  it is now lime, which inverts the old "ember marks the one action" rule. Tables stay
  ink-on-white — the green frames them rather than filling them.
