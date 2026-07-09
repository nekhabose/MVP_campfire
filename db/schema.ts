/**
 * Drizzle mirror of `db/migrations/0000_ledger.sql`.
 *
 * The SQL file is the source of truth for DDL — it carries the triggers, the
 * deferred constraints, and the exclusion constraint, none of which a schema
 * generator can express. This file exists so application code gets types and a
 * query builder. `tests/db/schema-parity.test.ts` asserts the two agree.
 */
import {
  bigserial,
  boolean,
  char,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { relations, sql } from 'drizzle-orm'

// --- Enums -------------------------------------------------------------------

export const accountTypeEnum = pgEnum('account_type', [
  'asset',
  'liability',
  'equity',
  'revenue',
  'expense',
])
export const normalBalanceEnum = pgEnum('normal_balance', ['debit', 'credit'])
export const periodStatusEnum = pgEnum('period_status', ['open', 'closing', 'closed'])
export const entrySourceEnum = pgEnum('entry_source', ['manual', 'agent', 'import'])
export const agentKindEnum = pgEnum('agent_kind', ['continuous', 'on_demand'])
export const runStatusEnum = pgEnum('run_status', ['running', 'succeeded', 'failed'])
export const proposalKindEnum = pgEnum('proposal_kind', [
  'match',
  'categorize',
  'duplicate',
  'anomaly',
  'flux_commentary',
])
export const proposalStatusEnum = pgEnum('proposal_status', [
  'pending',
  'approved',
  'rejected',
  'auto_applied',
])
export const actorTypeEnum = pgEnum('actor_type', ['human', 'agent', 'system'])
export const bankTxnStatusEnum = pgEnum('bank_txn_status', [
  'unreconciled',
  'matched',
  'categorized',
  'ignored',
])
export const invoiceStatusEnum = pgEnum('invoice_status', ['open', 'paid', 'duplicate', 'void'])
export const checklistStatusEnum = pgEnum('checklist_status', [
  'pending',
  'running',
  'awaiting_review',
  'complete',
  'skipped',
])

// --- Tables ------------------------------------------------------------------

export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    type: accountTypeEnum('type').notNull(),
    normalBalance: normalBalanceEnum('normal_balance').notNull(),
    parentId: uuid('parent_id'),
    isContra: boolean('is_contra').notNull().default(false),
    description: text('description'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('accounts_type_idx').on(t.type), index('accounts_parent_idx').on(t.parentId)],
)

export const periods = pgTable(
  'periods',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    label: text('label').notNull().unique(),
    startsOn: date('starts_on').notNull(),
    endsOn: date('ends_on').notNull(),
    status: periodStatusEnum('status').notNull().default('open'),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closedBy: text('closed_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('periods_range_idx').on(t.startsOn, t.endsOn)],
)

export const journalEntries = pgTable(
  'journal_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    periodId: uuid('period_id')
      .notNull()
      .references(() => periods.id),
    entryDate: date('entry_date').notNull(),
    memo: text('memo').notNull(),
    source: entrySourceEnum('source').notNull(),
    reference: text('reference'),
    postedAt: timestamp('posted_at', { withTimezone: true }).notNull().defaultNow(),
    postedBy: text('posted_by').notNull(),
  },
  (t) => [
    index('journal_entries_period_idx').on(t.periodId),
    index('journal_entries_date_idx').on(t.entryDate),
    index('journal_entries_source_idx').on(t.source),
  ],
)

export const journalLines = pgTable(
  'journal_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    entryId: uuid('entry_id')
      .notNull()
      .references(() => journalEntries.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    debit: numeric('debit', { precision: 20, scale: 4 }).notNull().default('0'),
    credit: numeric('credit', { precision: 20, scale: 4 }).notNull().default('0'),
    memo: text('memo'),
    lineNo: integer('line_no').notNull(),
  },
  (t) => [
    index('journal_lines_entry_idx').on(t.entryId),
    index('journal_lines_account_idx').on(t.accountId),
  ],
)

export const bankTransactions = pgTable(
  'bank_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    postedOn: date('posted_on').notNull(),
    description: text('description').notNull(),
    counterparty: text('counterparty').notNull(),
    /** Signed. Negative means money left the bank account. */
    amount: numeric('amount', { precision: 20, scale: 4 }).notNull(),
    externalId: text('external_id').unique(),
    status: bankTxnStatusEnum('status').notNull().default('unreconciled'),
    matchedLineId: uuid('matched_line_id').references(() => journalLines.id, {
      onDelete: 'set null',
    }),
    flagged: boolean('flagged').notNull().default(false),
    flagReason: text('flag_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('bank_transactions_status_idx').on(t.status),
    index('bank_transactions_posted_idx').on(t.postedOn),
    index('bank_transactions_counterparty_idx').on(t.counterparty),
  ],
)

export const invoices = pgTable(
  'invoices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    vendor: text('vendor').notNull(),
    invoiceNumber: text('invoice_number').notNull(),
    issuedOn: date('issued_on').notNull(),
    dueOn: date('due_on'),
    amount: numeric('amount', { precision: 20, scale: 4 }).notNull(),
    currency: char('currency', { length: 3 }).notNull().default('USD'),
    status: invoiceStatusEnum('status').notNull().default('open'),
    fingerprint: text('fingerprint').notNull(),
    duplicateOfId: uuid('duplicate_of_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('invoices_fingerprint_idx').on(t.fingerprint),
    index('invoices_vendor_idx').on(t.vendor),
    index('invoices_issued_idx').on(t.issuedOn),
  ],
)

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agent: text('agent').notNull(),
    kind: agentKindEnum('kind').notNull(),
    periodId: uuid('period_id').references(() => periods.id, { onDelete: 'set null' }),
    status: runStatusEnum('status').notNull().default('running'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    error: text('error'),
    tokenUsage: jsonb('token_usage').$type<TokenUsage>().notNull().default(sql`'{}'::jsonb`),
    model: text('model'),
    considered: integer('considered').notNull().default(0),
    proposed: integer('proposed').notNull().default(0),
  },
  (t) => [index('agent_runs_agent_idx').on(t.agent, t.startedAt), index('agent_runs_period_idx').on(t.periodId)],
)

export const proposals = pgTable(
  'proposals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id),
    agent: text('agent').notNull(),
    kind: proposalKindEnum('kind').notNull(),
    confidence: numeric('confidence', { precision: 3, scale: 2 }).notNull(),
    rationale: text('rationale').notNull(),
    payload: jsonb('payload').notNull(),
    sourceRefs: jsonb('source_refs').$type<SourceRef[]>().notNull().default(sql`'[]'::jsonb`),
    status: proposalStatusEnum('status').notNull().default('pending'),
    subjectKey: text('subject_key').notNull(),
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionNote: text('decision_note'),
    appliedEntryId: uuid('applied_entry_id').references(() => journalEntries.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('proposals_status_idx').on(t.status, t.createdAt),
    index('proposals_run_idx').on(t.runId),
    uniqueIndex('proposals_applied_entry_idx').on(t.appliedEntryId),
  ],
)

export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    actorType: actorTypeEnum('actor_type').notNull(),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    proposalId: uuid('proposal_id').references(() => proposals.id),
    entryId: uuid('entry_id').references(() => journalEntries.id),
    runId: uuid('run_id').references(() => agentRuns.id),
    detail: jsonb('detail').notNull().default(sql`'{}'::jsonb`),
  },
  (t) => [
    index('audit_log_at_idx').on(t.at),
    index('audit_log_proposal_idx').on(t.proposalId),
    index('audit_log_entry_idx').on(t.entryId),
  ],
)

export const closeChecklistItems = pgTable(
  'close_checklist_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    periodId: uuid('period_id')
      .notNull()
      .references(() => periods.id, { onDelete: 'cascade' }),
    stepKey: text('step_key').notNull(),
    title: text('title').notNull(),
    detail: text('detail').notNull(),
    agent: text('agent'),
    position: integer('position').notNull(),
    status: checklistStatusEnum('status').notNull().default('pending'),
    runId: uuid('run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('close_checklist_period_idx').on(t.periodId, t.position)],
)

// --- Relations ---------------------------------------------------------------

export const accountsRelations = relations(accounts, ({ one, many }) => ({
  parent: one(accounts, { fields: [accounts.parentId], references: [accounts.id], relationName: 'account_parent' }),
  children: many(accounts, { relationName: 'account_parent' }),
  lines: many(journalLines),
}))

export const journalEntriesRelations = relations(journalEntries, ({ one, many }) => ({
  period: one(periods, { fields: [journalEntries.periodId], references: [periods.id] }),
  lines: many(journalLines),
}))

export const journalLinesRelations = relations(journalLines, ({ one }) => ({
  entry: one(journalEntries, { fields: [journalLines.entryId], references: [journalEntries.id] }),
  account: one(accounts, { fields: [journalLines.accountId], references: [accounts.id] }),
}))

export const proposalsRelations = relations(proposals, ({ one }) => ({
  run: one(agentRuns, { fields: [proposals.runId], references: [agentRuns.id] }),
  appliedEntry: one(journalEntries, {
    fields: [proposals.appliedEntryId],
    references: [journalEntries.id],
  }),
}))

export const agentRunsRelations = relations(agentRuns, ({ one, many }) => ({
  period: one(periods, { fields: [agentRuns.periodId], references: [periods.id] }),
  proposals: many(proposals),
}))

export const periodsRelations = relations(periods, ({ many }) => ({
  entries: many(journalEntries),
  checklist: many(closeChecklistItems),
}))

// --- Shared JSON shapes ------------------------------------------------------

export interface TokenUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
}

/** A clickable provenance link. Every proposal carries these; the UI renders them. */
export interface SourceRef {
  table: 'bank_transactions' | 'invoices' | 'journal_entries' | 'journal_lines' | 'accounts'
  id: string
  label: string
}

// --- Inferred row types ------------------------------------------------------

export type Account = typeof accounts.$inferSelect
export type NewAccount = typeof accounts.$inferInsert
export type Period = typeof periods.$inferSelect
export type JournalEntry = typeof journalEntries.$inferSelect
export type JournalLine = typeof journalLines.$inferSelect
export type BankTransaction = typeof bankTransactions.$inferSelect
export type Invoice = typeof invoices.$inferSelect
export type AgentRun = typeof agentRuns.$inferSelect
export type Proposal = typeof proposals.$inferSelect
export type AuditEntry = typeof auditLog.$inferSelect
export type ChecklistItem = typeof closeChecklistItems.$inferSelect

export type AccountType = (typeof accountTypeEnum.enumValues)[number]
export type ProposalKind = (typeof proposalKindEnum.enumValues)[number]
export type ProposalStatus = (typeof proposalStatusEnum.enumValues)[number]
export type PeriodStatus = (typeof periodStatusEnum.enumValues)[number]
export type ChecklistStatus = (typeof checklistStatusEnum.enumValues)[number]
export type AgentKind = (typeof agentKindEnum.enumValues)[number]
