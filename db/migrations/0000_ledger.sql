-- =============================================================================
-- 0000_ledger.sql — the ledger, and the two invariants that make it trustworthy.
--
-- This file is the source of truth for the schema. It is hand-written rather than
-- generated because the load-bearing parts of this system are DEFERRED CONSTRAINT
-- TRIGGERS, and no ORM migration generator emits those.
--
-- The design rule: the agent cannot write to the ledger. It can only write a
-- proposal. That rule is enforced here, one layer below anything an LLM can reach.
-- =============================================================================

-- --- Enumerations ------------------------------------------------------------

CREATE TYPE account_type     AS ENUM ('asset', 'liability', 'equity', 'revenue', 'expense');
CREATE TYPE normal_balance   AS ENUM ('debit', 'credit');
CREATE TYPE period_status    AS ENUM ('open', 'closing', 'closed');
CREATE TYPE entry_source     AS ENUM ('manual', 'agent', 'import');
CREATE TYPE agent_kind       AS ENUM ('continuous', 'on_demand');
CREATE TYPE run_status       AS ENUM ('running', 'succeeded', 'failed');
CREATE TYPE proposal_kind    AS ENUM ('match', 'categorize', 'duplicate', 'anomaly', 'flux_commentary');
CREATE TYPE proposal_status  AS ENUM ('pending', 'approved', 'rejected', 'auto_applied');
CREATE TYPE actor_type       AS ENUM ('human', 'agent', 'system');
CREATE TYPE bank_txn_status  AS ENUM ('unreconciled', 'matched', 'categorized', 'ignored');
CREATE TYPE invoice_status   AS ENUM ('open', 'paid', 'duplicate', 'void');
CREATE TYPE checklist_status AS ENUM ('pending', 'running', 'awaiting_review', 'complete', 'skipped');

-- --- Chart of accounts -------------------------------------------------------

CREATE TABLE accounts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code            text NOT NULL UNIQUE,
  name            text NOT NULL,
  type            account_type NOT NULL,
  normal_balance  normal_balance NOT NULL,
  parent_id       uuid REFERENCES accounts (id) ON DELETE RESTRICT,
  is_contra       boolean NOT NULL DEFAULT false,
  description     text,
  created_at      timestamptz NOT NULL DEFAULT now(),

  -- Sign conventions are not a matter of taste. Assets and expenses are debit-normal;
  -- liabilities, equity, and revenue are credit-normal. A contra account inverts its
  -- family's normal balance (e.g. accumulated depreciation: an asset, credit-normal).
  CONSTRAINT accounts_normal_balance_matches_type CHECK (
    CASE
      WHEN is_contra THEN
        (type IN ('asset', 'expense') AND normal_balance = 'credit')
        OR (type IN ('liability', 'equity', 'revenue') AND normal_balance = 'debit')
      ELSE
        (type IN ('asset', 'expense') AND normal_balance = 'debit')
        OR (type IN ('liability', 'equity', 'revenue') AND normal_balance = 'credit')
    END
  ),
  CONSTRAINT accounts_not_own_parent CHECK (id <> parent_id)
);

CREATE INDEX accounts_type_idx ON accounts (type);
CREATE INDEX accounts_parent_idx ON accounts (parent_id);

-- --- Accounting periods ------------------------------------------------------

CREATE TABLE periods (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label       text NOT NULL UNIQUE,          -- '2026-04'
  starts_on   date NOT NULL,
  ends_on     date NOT NULL,
  status      period_status NOT NULL DEFAULT 'open',
  closed_at   timestamptz,
  closed_by   text,
  created_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT periods_ordered CHECK (starts_on <= ends_on),
  CONSTRAINT periods_closed_has_metadata CHECK (
    (status = 'closed') = (closed_at IS NOT NULL)
  ),
  CONSTRAINT periods_no_overlap EXCLUDE USING gist (
    daterange(starts_on, ends_on, '[]') WITH &&
  )
);

CREATE INDEX periods_range_idx ON periods (starts_on, ends_on);

-- --- Journal -----------------------------------------------------------------

CREATE TABLE journal_entries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period_id   uuid NOT NULL REFERENCES periods (id) ON DELETE RESTRICT,
  entry_date  date NOT NULL,
  memo        text NOT NULL,
  source      entry_source NOT NULL,
  reference   text,                          -- free-form external id
  posted_at   timestamptz NOT NULL DEFAULT now(),
  posted_by   text NOT NULL
);

CREATE INDEX journal_entries_period_idx ON journal_entries (period_id);
CREATE INDEX journal_entries_date_idx ON journal_entries (entry_date);
CREATE INDEX journal_entries_source_idx ON journal_entries (source);

CREATE TABLE journal_lines (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id    uuid NOT NULL REFERENCES journal_entries (id) ON DELETE CASCADE,
  account_id  uuid NOT NULL REFERENCES accounts (id) ON DELETE RESTRICT,
  debit       numeric(20, 4) NOT NULL DEFAULT 0,
  credit      numeric(20, 4) NOT NULL DEFAULT 0,
  memo        text,
  line_no     integer NOT NULL,

  -- Money is never negative on a journal line. Direction is carried by the column,
  -- not by the sign. A line is a debit or a credit; it is never both and never neither.
  CONSTRAINT journal_lines_non_negative CHECK (debit >= 0 AND credit >= 0),
  CONSTRAINT journal_lines_exactly_one_side CHECK ((debit = 0) <> (credit = 0)),
  CONSTRAINT journal_lines_unique_line_no UNIQUE (entry_id, line_no)
);

CREATE INDEX journal_lines_entry_idx ON journal_lines (entry_id);
CREATE INDEX journal_lines_account_idx ON journal_lines (account_id);

-- --- Source documents --------------------------------------------------------

CREATE TABLE bank_transactions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  posted_on       date NOT NULL,
  description     text NOT NULL,
  counterparty    text NOT NULL,
  -- Signed: negative is money leaving the bank account.
  amount          numeric(20, 4) NOT NULL,
  external_id     text UNIQUE,
  status          bank_txn_status NOT NULL DEFAULT 'unreconciled',
  matched_line_id uuid UNIQUE REFERENCES journal_lines (id) ON DELETE SET NULL,
  flagged         boolean NOT NULL DEFAULT false,
  flag_reason     text,
  created_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT bank_transactions_amount_nonzero CHECK (amount <> 0),
  CONSTRAINT bank_transactions_reconciled_has_line CHECK (
    (status IN ('matched', 'categorized')) = (matched_line_id IS NOT NULL)
  )
);

CREATE INDEX bank_transactions_status_idx ON bank_transactions (status);
CREATE INDEX bank_transactions_posted_idx ON bank_transactions (posted_on);
CREATE INDEX bank_transactions_counterparty_idx ON bank_transactions (counterparty);

CREATE TABLE invoices (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor         text NOT NULL,
  invoice_number text NOT NULL,
  issued_on      date NOT NULL,
  due_on         date,
  amount         numeric(20, 4) NOT NULL,
  currency       char(3) NOT NULL DEFAULT 'USD',
  status         invoice_status NOT NULL DEFAULT 'open',
  -- Deterministic identity: lower(vendor) || '|' || lower(invoice_number).
  fingerprint    text NOT NULL,
  duplicate_of_id uuid REFERENCES invoices (id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT invoices_amount_positive CHECK (amount > 0),
  CONSTRAINT invoices_not_own_duplicate CHECK (id <> duplicate_of_id),
  CONSTRAINT invoices_duplicate_status CHECK (
    (duplicate_of_id IS NOT NULL) <= (status = 'duplicate')
  )
);

CREATE INDEX invoices_fingerprint_idx ON invoices (fingerprint);
CREATE INDEX invoices_vendor_idx ON invoices (vendor);
CREATE INDEX invoices_issued_idx ON invoices (issued_on);

-- --- Agents ------------------------------------------------------------------

CREATE TABLE agent_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent         text NOT NULL,
  kind          agent_kind NOT NULL,
  period_id     uuid REFERENCES periods (id) ON DELETE SET NULL,
  status        run_status NOT NULL DEFAULT 'running',
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  error         text,
  -- { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens }
  token_usage   jsonb NOT NULL DEFAULT '{}'::jsonb,
  model         text,
  considered    integer NOT NULL DEFAULT 0,
  proposed      integer NOT NULL DEFAULT 0
);

CREATE INDEX agent_runs_agent_idx ON agent_runs (agent, started_at DESC);
CREATE INDEX agent_runs_period_idx ON agent_runs (period_id);

-- The approval gate. Nothing mutates the ledger except through a row in this table.
CREATE TABLE proposals (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id           uuid NOT NULL REFERENCES agent_runs (id) ON DELETE RESTRICT,
  agent            text NOT NULL,
  kind             proposal_kind NOT NULL,
  confidence       numeric(3, 2) NOT NULL,
  rationale        text NOT NULL,
  payload          jsonb NOT NULL,
  -- [{ table, id, label }] — what a reviewer clicks through to.
  source_refs      jsonb NOT NULL DEFAULT '[]'::jsonb,
  status           proposal_status NOT NULL DEFAULT 'pending',
  -- Idempotency: one live proposal per (agent, subject). Lets continuous agents
  -- re-run every 15 minutes without re-proposing what a human already rejected.
  subject_key      text NOT NULL,
  decided_by       text,
  decided_at       timestamptz,
  decision_note    text,
  applied_entry_id uuid REFERENCES journal_entries (id) ON DELETE RESTRICT,
  created_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT proposals_confidence_range CHECK (confidence >= 0 AND confidence <= 1),
  CONSTRAINT proposals_decided_has_metadata CHECK (
    (status = 'pending') = (decided_at IS NULL)
  ),
  CONSTRAINT proposals_pending_has_no_entry CHECK (
    status <> 'pending' OR applied_entry_id IS NULL
  ),
  CONSTRAINT proposals_rejected_has_no_entry CHECK (
    status <> 'rejected' OR applied_entry_id IS NULL
  )
);

CREATE UNIQUE INDEX proposals_one_live_per_subject
  ON proposals (agent, subject_key)
  WHERE status IN ('pending', 'approved', 'auto_applied');

CREATE INDEX proposals_status_idx ON proposals (status, created_at DESC);
CREATE INDEX proposals_run_idx ON proposals (run_id);
CREATE UNIQUE INDEX proposals_applied_entry_idx ON proposals (applied_entry_id)
  WHERE applied_entry_id IS NOT NULL;

-- --- Audit log — append only -------------------------------------------------

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor_type  actor_type NOT NULL,
  actor       text NOT NULL,
  action      text NOT NULL,
  proposal_id uuid REFERENCES proposals (id) ON DELETE RESTRICT,
  entry_id    uuid REFERENCES journal_entries (id) ON DELETE RESTRICT,
  run_id      uuid REFERENCES agent_runs (id) ON DELETE RESTRICT,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX audit_log_at_idx ON audit_log (at DESC);
CREATE INDEX audit_log_proposal_idx ON audit_log (proposal_id);
CREATE INDEX audit_log_entry_idx ON audit_log (entry_id);

-- --- Close checklist ---------------------------------------------------------

CREATE TABLE close_checklist_items (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period_id  uuid NOT NULL REFERENCES periods (id) ON DELETE CASCADE,
  step_key   text NOT NULL,
  title      text NOT NULL,
  detail     text NOT NULL,
  agent      text,                            -- null for purely manual steps
  position   integer NOT NULL,
  status     checklist_status NOT NULL DEFAULT 'pending',
  run_id     uuid REFERENCES agent_runs (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT close_checklist_unique_step UNIQUE (period_id, step_key)
);

CREATE INDEX close_checklist_period_idx ON close_checklist_items (period_id, position);

-- =============================================================================
-- INVARIANT 1 — a journal entry's debits equal its credits.
--
-- Deferred to commit, because a balanced entry is necessarily built one unbalanced
-- row at a time. Checked from both sides: from `journal_lines` (so adding, changing,
-- or deleting a line re-checks its entry) and from `journal_entries` (so an entry
-- inserted with no lines at all is still caught).
-- =============================================================================

CREATE FUNCTION assert_entry_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target_entry uuid := COALESCE(NEW.entry_id, OLD.entry_id);
  total_debit  numeric(20, 4);
  total_credit numeric(20, 4);
  line_count   integer;
BEGIN
  -- The entry may have been deleted in this same transaction; nothing to check.
  IF NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = target_entry) THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(SUM(debit), 0), COALESCE(SUM(credit), 0), COUNT(*)
    INTO total_debit, total_credit, line_count
    FROM journal_lines WHERE entry_id = target_entry;

  IF line_count < 2 THEN
    RAISE EXCEPTION
      'journal entry % has % line(s); a double-entry transaction needs at least 2',
      target_entry, line_count
      USING ERRCODE = 'check_violation';
  END IF;

  IF total_debit <> total_credit THEN
    RAISE EXCEPTION
      'journal entry % is unbalanced: debits % <> credits % (out by %)',
      target_entry, total_debit, total_credit, total_debit - total_credit
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER journal_lines_balanced
  AFTER INSERT OR UPDATE OR DELETE ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_entry_balanced();

CREATE FUNCTION assert_entry_has_balanced_lines() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  total_debit  numeric(20, 4);
  total_credit numeric(20, 4);
  line_count   integer;
BEGIN
  SELECT COALESCE(SUM(debit), 0), COALESCE(SUM(credit), 0), COUNT(*)
    INTO total_debit, total_credit, line_count
    FROM journal_lines WHERE entry_id = NEW.id;

  IF line_count < 2 THEN
    RAISE EXCEPTION
      'journal entry % has % line(s); a double-entry transaction needs at least 2',
      NEW.id, line_count
      USING ERRCODE = 'check_violation';
  END IF;

  IF total_debit <> total_credit THEN
    RAISE EXCEPTION
      'journal entry % is unbalanced: debits % <> credits %',
      NEW.id, total_debit, total_credit
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER journal_entries_have_balanced_lines
  AFTER INSERT OR UPDATE ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_entry_has_balanced_lines();

-- =============================================================================
-- INVARIANT 2 — the agent cannot write to the ledger.
--
-- No `journal_entries` row with source = 'agent' may exist unless a `proposals` row
-- points at it with status 'approved' or 'auto_applied'. This is the entire safety
-- model. It is deferred because `apply()` legitimately inserts the entry before it
-- can set `proposals.applied_entry_id` — the FK requires the entry to exist first.
--
-- Checked from both sides again: from `journal_entries` (an agent entry appears) and
-- from `proposals` (the backing proposal is later rejected, unlinked, or deleted).
-- =============================================================================

CREATE FUNCTION assert_agent_entry_is_backed(target_entry uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = target_entry AND source = 'agent') THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM proposals
     WHERE applied_entry_id = target_entry
       AND status IN ('approved', 'auto_applied')
  ) THEN
    RAISE EXCEPTION
      'journal entry % has source=agent but no approved proposal backs it; agents may not write to the ledger',
      target_entry
      USING ERRCODE = 'raise_exception';
  END IF;
END;
$$;

CREATE FUNCTION check_agent_entry_from_entries() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM assert_agent_entry_is_backed(NEW.id);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER journal_entries_agent_needs_proposal
  AFTER INSERT OR UPDATE ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_agent_entry_from_entries();

CREATE FUNCTION check_agent_entry_from_proposals() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- A proposal that used to back an entry was rejected, re-pointed, or deleted.
  IF TG_OP <> 'INSERT' AND OLD.applied_entry_id IS NOT NULL THEN
    PERFORM assert_agent_entry_is_backed(OLD.applied_entry_id);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.applied_entry_id IS NOT NULL THEN
    PERFORM assert_agent_entry_is_backed(NEW.applied_entry_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER proposals_keep_agent_entries_backed
  AFTER INSERT OR UPDATE OR DELETE ON proposals
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_agent_entry_from_proposals();

-- =============================================================================
-- Supporting invariants.
-- =============================================================================

-- A closed period is closed. Nothing posts into it, and nothing already in it moves.
CREATE FUNCTION assert_period_open() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target_period uuid := COALESCE(NEW.period_id, OLD.period_id);
  current_status period_status;
BEGIN
  SELECT status INTO current_status FROM periods WHERE id = target_period;
  IF current_status = 'closed' THEN
    RAISE EXCEPTION 'period % is closed; no entries may be posted, changed, or removed',
      target_period USING ERRCODE = 'raise_exception';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE TRIGGER journal_entries_period_must_be_open
  BEFORE INSERT OR UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION assert_period_open();

-- An entry's date must fall inside its period. Cutoff errors are silent otherwise.
CREATE FUNCTION assert_entry_date_in_period() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  p_start date;
  p_end   date;
BEGIN
  SELECT starts_on, ends_on INTO p_start, p_end FROM periods WHERE id = NEW.period_id;
  IF NEW.entry_date < p_start OR NEW.entry_date > p_end THEN
    RAISE EXCEPTION 'entry date % falls outside period % (% .. %)',
      NEW.entry_date, NEW.period_id, p_start, p_end
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER journal_entries_date_within_period
  BEFORE INSERT OR UPDATE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION assert_entry_date_in_period();

-- The audit log is append-only. Not by convention — by refusal.
CREATE FUNCTION reject_audit_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only; % is not permitted', TG_OP
    USING ERRCODE = 'raise_exception';
END;
$$;

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION reject_audit_mutation();
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION reject_audit_mutation();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION reject_audit_mutation();

-- A decided proposal is decided. Reopening one would orphan its audit trail.
CREATE FUNCTION reject_proposal_redecision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'pending' AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'proposal % is already %; decisions are final', OLD.id, OLD.status
      USING ERRCODE = 'raise_exception';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER proposals_decisions_are_final BEFORE UPDATE ON proposals
  FOR EACH ROW EXECUTE FUNCTION reject_proposal_redecision();
