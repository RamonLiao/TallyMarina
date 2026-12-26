CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  chain_object_id TEXT,
  cap_object_id TEXT,
  original_package_id TEXT,
  chain_enabled_by TEXT,
  chain_enabled_at TEXT,
  chain_enabled_digest TEXT,
  unrecorded_anchors INTEGER NOT NULL DEFAULT 0,
  -- 1c §6 period settings. first_period stays NULL only for rows written without them; reading settings then throws.
  timezone TEXT NOT NULL DEFAULT 'Asia/Taipei',
  first_period TEXT,
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12)
);
-- 1c §5: one row per company per month. Dates are local (inclusive); instants are UTC (end excluded).
CREATE TABLE IF NOT EXISTS accounting_period (
  entity_id  TEXT NOT NULL REFERENCES entities(id),
  period_id  TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date   TEXT NOT NULL,
  start_at   TEXT NOT NULL,
  end_at     TEXT NOT NULL,
  PRIMARY KEY (entity_id, period_id)
);
-- Append-only: who changed a company's period settings, from what, to what.
CREATE TABLE IF NOT EXISTS period_settings_log (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id TEXT NOT NULL REFERENCES entities(id),
  before    TEXT NOT NULL,
  after     TEXT NOT NULL,
  actor     TEXT NOT NULL,
  at        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(id),
  raw_json TEXT NOT NULL,
  ai_event_type TEXT, ai_purpose TEXT, ai_counterparty TEXT,
  ai_confidence REAL, ai_reasoning TEXT,
  final_event_type TEXT, final_purpose TEXT,
  status TEXT NOT NULL,
  period_id TEXT,
  event_time_original TEXT  -- eventTime as it arrived; raw_json carries it in UTC
);
CREATE TABLE IF NOT EXISTS journal_entries (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(id),
  event_id TEXT NOT NULL REFERENCES events(id),
  je_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  leaf_hash TEXT NOT NULL,
  period_id TEXT,
  policy_set_version TEXT,
  rule_version TEXT
);
CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(id),
  period_id TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  merkle_root TEXT NOT NULL,
  leaf_count INTEGER NOT NULL,
  supersedes_seq INTEGER,
  status TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 1,
  restatement_reason_code TEXT,
  restatement_reason TEXT,
  affected_amount_estimate TEXT,
  restatement_requested_by TEXT,
  restatement_approved_by TEXT,
  proposal_id TEXT,
  restatement_separation TEXT,
  restatement_request_id TEXT,
  UNIQUE (entity_id, period_id, seq)
);
-- package_id: the ORIGINAL (type-defining) package id the anchor was made under (stable across upgrades); rows of
-- another package are legacy (1b §9).
-- The unique index on (entity_id, package_id, seq) is created in db.ts, after the one-time migration adds the column.
CREATE TABLE IF NOT EXISTS anchors (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(id),
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id),
  seq INTEGER NOT NULL,
  link TEXT NOT NULL,
  digest TEXT NOT NULL,
  explorer_url TEXT NOT NULL,
  anchored_at TEXT NOT NULL,
  package_id TEXT,
  proposal_id TEXT,
  preparer TEXT,
  approvers_json TEXT
);
CREATE TABLE IF NOT EXISTS exception_disposition (
  category    TEXT NOT NULL,
  event_id    TEXT NOT NULL REFERENCES events(id),
  entity_id   TEXT NOT NULL REFERENCES entities(id),
  state       TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  reason_note TEXT,
  decided_by  TEXT NOT NULL,
  decided_at  INTEGER NOT NULL,
  source      TEXT NOT NULL DEFAULT 'HUMAN',
  proposal_id INTEGER,
  period_id TEXT,
  PRIMARY KEY (category, event_id)
);
CREATE TABLE IF NOT EXISTS exception_disposition_log (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  category    TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  state       TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  reason_note TEXT,
  decided_by  TEXT NOT NULL,
  decided_at  INTEGER NOT NULL,
  source      TEXT NOT NULL DEFAULT 'HUMAN',
  proposal_id INTEGER,
  period_id TEXT
);
CREATE TABLE IF NOT EXISTS recon_break_disposition (
  entity_id   TEXT NOT NULL REFERENCES entities(id),
  period_id   TEXT NOT NULL,
  wallet      TEXT NOT NULL,
  coin_type   TEXT NOT NULL,
  state       TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  reason_note TEXT,
  decided_by  TEXT NOT NULL,
  decided_at  INTEGER NOT NULL,
  PRIMARY KEY (entity_id, period_id, wallet, coin_type)
);
CREATE TABLE IF NOT EXISTS recon_break_disposition_log (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id   TEXT NOT NULL,
  period_id   TEXT NOT NULL,
  wallet      TEXT NOT NULL,
  coin_type   TEXT NOT NULL,
  prev_state  TEXT,
  state       TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  reason_note TEXT,
  decided_by  TEXT NOT NULL,
  decided_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS period_lock (
  entity_id               TEXT NOT NULL REFERENCES entities(id),
  period_id               TEXT NOT NULL,
  status                  TEXT NOT NULL,
  locked_at               INTEGER,
  locked_by               TEXT,
  lights_snapshot         TEXT,
  reopened_at             INTEGER,
  reopen_count            INTEGER NOT NULL DEFAULT 0,
  restatement_reason      TEXT,
  reason_code             TEXT,
  affected_amount_estimate TEXT,
  requested_by            TEXT,
  approved_by             TEXT,
  reopen_separation       TEXT,
  reopen_request_id       TEXT,
  policy_version          INTEGER, -- policy_sets.version in force at the lock; the month's reports keep using it
  PRIMARY KEY (entity_id, period_id)
);
CREATE TABLE IF NOT EXISTS onboarding_challenge (
  entity_id   TEXT NOT NULL REFERENCES entities(id),
  wallet      TEXT NOT NULL,
  nonce       TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (entity_id, wallet, nonce)
);
CREATE TABLE IF NOT EXISTS wallet_ownership_attestation (
  id               TEXT PRIMARY KEY,
  entity_id        TEXT NOT NULL REFERENCES entities(id),
  wallet           TEXT NOT NULL,
  nonce            TEXT NOT NULL,
  verifier         TEXT NOT NULL,
  initiated_by     TEXT NOT NULL,
  message_snapshot TEXT NOT NULL,
  template_version TEXT NOT NULL,
  connected_account TEXT NOT NULL,
  verified_at      INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS triage_proposal (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  exception_id  TEXT NOT NULL,
  event_id      TEXT NOT NULL REFERENCES events(id),
  entity_id     TEXT NOT NULL REFERENCES entities(id),
  period_id     TEXT NOT NULL,
  action        TEXT NOT NULL,
  reason_code   TEXT NOT NULL,
  reason_note   TEXT,
  rationale     TEXT NOT NULL,
  confidence    REAL NOT NULL,
  status        TEXT NOT NULL DEFAULT 'proposed',
  model         TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  decided_by    TEXT,
  decided_at    INTEGER,
  decision_note TEXT,
  recall_context TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_triage_open ON triage_proposal(exception_id) WHERE status = 'proposed';
CREATE TABLE IF NOT EXISTS triage_proposal_log (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_id   INTEGER NOT NULL,
  exception_id  TEXT NOT NULL,
  entity_id     TEXT NOT NULL,
  status        TEXT NOT NULL,
  decided_by    TEXT,
  decision_note TEXT,
  at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_entity_period ON events (entity_id, period_id);
CREATE INDEX IF NOT EXISTS idx_je_entity_period ON journal_entries (entity_id, period_id);
CREATE INDEX IF NOT EXISTS idx_expdisp_entity_period ON exception_disposition (entity_id, period_id);
CREATE TABLE IF NOT EXISTS rejected_event_log (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id   TEXT NOT NULL,
  period_id   TEXT NOT NULL,
  event_time  TEXT NOT NULL,
  raw_json    TEXT NOT NULL,
  reason      TEXT NOT NULL,
  rejected_at TEXT NOT NULL
);
-- C4 (spec §2): append-only lot movement ledger. Signed deltas mirror the engine's
-- LotMovement (+acquire/−dispose = quantity direction, NOT debit/credit).
-- Derived ledger: rows are a materialized audit trail; truth is recomputable from events.
CREATE TABLE IF NOT EXISTS lot_movement (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(id),
  event_id TEXT NOT NULL REFERENCES events(id),
  je_id TEXT REFERENCES journal_entries(id),      -- NULL for zero-basis OPENING_LOT (no JE) and pre-feature legacy rows; non-zero OPENING_LOT does get a JE
  lot_id TEXT NOT NULL,
  lot_seq TEXT NOT NULL,                          -- sortable FIFO key: '<eventTime>|<eventId>', then '#<n>' from the event's 2nd arriving lot on (lot_id is NOT chronological)
  period_id TEXT NOT NULL,
  coin_type TEXT NOT NULL,
  wallet TEXT NOT NULL,
  delta_qty_minor TEXT NOT NULL,                  -- signed BigInt string
  delta_cost_minor TEXT NOT NULL,
  cost_basis_method TEXT NOT NULL,                -- 'FIFO' constant this round; append-only provenance
  policy_set_version TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_lot_movement_pool ON lot_movement (entity_id, wallet, coin_type);
CREATE TABLE IF NOT EXISTS asset_registry (
  entity_id            TEXT NOT NULL REFERENCES entities(id),
  coin_type            TEXT NOT NULL,
  decimals             INTEGER NOT NULL CHECK (decimals BETWEEN 0 AND 36),
  symbol               TEXT NOT NULL,
  display_name         TEXT NOT NULL,
  source               TEXT NOT NULL CHECK (source IN ('chain','manual')),
  chain_object_id      TEXT,
  metadata_cap_state   TEXT CHECK (metadata_cap_state IS NULL OR metadata_cap_state IN ('UNKNOWN','CLAIMED','UNCLAIMED','DELETED')),
  fetched_at           TEXT,
  decided_by           TEXT,
  reason               TEXT,
  created_at           TEXT NOT NULL,
  PRIMARY KEY (entity_id, coin_type)
);

CREATE TABLE IF NOT EXISTS asset_registry_log (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id        TEXT NOT NULL,
  coin_type        TEXT NOT NULL,
  outcome          TEXT NOT NULL CHECK (outcome IN ('registered','conflict','rejected','corrected')),
  decimals         INTEGER,
  claimed_decimals INTEGER,
  chain_decimals   INTEGER,
  source           TEXT,
  detail           TEXT,
  actor            TEXT NOT NULL,
  at               TEXT NOT NULL
);

-- Spec 2026-07-11 policyset-coa-persistence §3: append-only versioned policy documents.
-- active = MAX(version). Rows are NEVER updated or deleted (restatement interface: versions coexist).
CREATE TABLE IF NOT EXISTS policy_sets (
  entity_id  TEXT NOT NULL REFERENCES entities(id),
  version    INTEGER NOT NULL,
  doc        TEXT NOT NULL,      -- JSON: PolicyDoc (§9.1 ten fields + 6 version dims + roundingThresholdMinor)
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (entity_id, version)
);
CREATE TABLE IF NOT EXISTS coa_mapping_sets (
  entity_id    TEXT NOT NULL REFERENCES entities(id),
  version      INTEGER NOT NULL,
  rules        TEXT NOT NULL,    -- JSON: [{eventType, leg, account}], leg='*' catch-all
  rule_version TEXT NOT NULL,    -- audit anchor: equals doc.ruleVersion written in the same transaction
  created_at   TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  PRIMARY KEY (entity_id, version)
);
CREATE TABLE IF NOT EXISTS accounts (
  entity_id      TEXT NOT NULL REFERENCES entities(id),
  name           TEXT NOT NULL,  -- the JE-line account string (single authority, no id alias)
  class          TEXT NOT NULL CHECK (class IN ('asset','liability','equity','income','expense')),
  source_section TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('active','reserved_p1')),
  PRIMARY KEY (entity_id, name)
);
-- Task 4 (period-end revaluation, MVP manual price path): append-only manual price entry.
-- No UPDATE/DELETE path exists anywhere in code — a re-entered price for the same
-- (coin_type, as_of) is a NEW row; "current" is resolved at read time (latest by
-- created_at, rowid tiebreak), never by mutating a prior row (D19-style history).
CREATE TABLE IF NOT EXISTS price_points (
  id                TEXT PRIMARY KEY,
  entity_id         TEXT NOT NULL REFERENCES entities(id),
  coin_type         TEXT NOT NULL,
  as_of             TEXT NOT NULL,
  price_minor       TEXT NOT NULL,   -- fiat minor units (price * 100), BigInt string — never float
  quote_currency    TEXT NOT NULL,
  principal_market  TEXT NOT NULL,
  source            TEXT NOT NULL,
  level             TEXT NOT NULL,
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_price_points_lookup ON price_points (entity_id, coin_type, as_of, created_at);
-- Task 5 (period-end revaluation persistence, spec §5): append-only revaluation run headers
-- and per-lot valuation rows. seq is monotonic per (entity_id, period_id), assigned by
-- revaluationStore.insertRun (COUNT+1, same-tx — SUI S2). A run's valuations are superseded
-- (superseded_by = the superseding run's id) when a later run in the same period recomputes
-- the same lots; seq=0 opening/transition rows are NEVER superseded (D6).
CREATE TABLE IF NOT EXISTS revaluation_run (
  id                  TEXT PRIMARY KEY,
  entity_id           TEXT NOT NULL REFERENCES entities(id),
  period_id           TEXT NOT NULL,
  seq                 INTEGER NOT NULL,
  price_set_hash      TEXT NOT NULL,
  lot_set_hash        TEXT NOT NULL,
  policy_set_version  TEXT NOT NULL,
  accounting_standard TEXT NOT NULL,
  reversal_of_run_id  TEXT REFERENCES revaluation_run(id),
  created_at          TEXT NOT NULL,
  UNIQUE (entity_id, period_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_revaluation_run_lookup ON revaluation_run (entity_id, period_id);
CREATE TABLE IF NOT EXISTS lot_valuation (
  id                  TEXT PRIMARY KEY,
  entity_id           TEXT NOT NULL REFERENCES entities(id),
  lot_id              TEXT NOT NULL,
  period_id           TEXT NOT NULL,
  run_id              TEXT NOT NULL REFERENCES revaluation_run(id),
  seq                 INTEGER NOT NULL,          -- 0 = opening/transition row (never superseded); >=1 = run seq
  basis               TEXT NOT NULL,             -- ValuationBasis: GAAP_FV | GAAP_COST | IFRS_COST
  qty_minor           TEXT NOT NULL,
  prior_carrying_minor TEXT NOT NULL,
  current_value_minor TEXT NOT NULL,
  delta_minor         TEXT NOT NULL,
  -- DISPOSAL_RELEASE: the P&L-booked share of delta_minor being released (negative,
  -- equals the JE's UNREALIZED_*_RECLASS amount negated). TRANSFER_IN: the same with the opposite sign. NULL on every other reason, and on
  -- legacy release rows written before this column existed (read path falls back to a
  -- proportional attribution for those).
  pnl_delta_minor     TEXT,
  price_point_id      TEXT REFERENCES price_points(id),
  je_id               TEXT REFERENCES journal_entries(id),
  reason              TEXT NOT NULL,             -- REVALUE | IMPAIR | REVERSE | OPENING_FV | DISPOSAL_RELEASE | TRANSFER_IN
  policy_set_version  TEXT NOT NULL,
  superseded_by        TEXT REFERENCES revaluation_run(id),
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lot_valuation_lookup ON lot_valuation (entity_id, lot_id, basis);
CREATE INDEX IF NOT EXISTS idx_lot_valuation_run ON lot_valuation (run_id);
-- D6: at most one seq=0 (opening/transition) row per (entity, lot, basis) — partial unique
-- index so later run-seq rows (seq>0, many per lot over time) are unconstrained.
CREATE UNIQUE INDEX IF NOT EXISTS idx_lot_valuation_opening
  ON lot_valuation (entity_id, lot_id, basis) WHERE seq = 0;

CREATE TABLE IF NOT EXISTS change_log (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id   TEXT NOT NULL REFERENCES entities(id),
  actor       TEXT NOT NULL,
  at          TEXT NOT NULL,
  object_type TEXT NOT NULL CHECK (object_type IN ('policy_set','mapping_rule','asset_class','manual_price','je_void')),
  object_ref  TEXT NOT NULL,
  before      TEXT,              -- JSON; NULL for the first human change of an object
  after       TEXT NOT NULL,
  reason      TEXT NOT NULL
);

-- Identity (1a): accounts, login identities, signing credentials, sessions, auth challenges.
CREATE TABLE IF NOT EXISTS account (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS login_identity (provider TEXT NOT NULL, subject TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES account(id), created_at TEXT NOT NULL, PRIMARY KEY (provider, subject));
CREATE TABLE IF NOT EXISTS credential (address TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES account(id),
  kind TEXT NOT NULL CHECK (kind IN ('zklogin','wallet')), added_at TEXT NOT NULL, revoked_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS credential_active_address ON credential(address) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES account(id),
  created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS auth_challenge (nonce TEXT PRIMARY KEY, purpose TEXT NOT NULL CHECK (purpose IN ('login','bind','action')),
  account_id TEXT, entity_id TEXT, action TEXT, target TEXT, body_sha256 TEXT, address TEXT,
  expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS action_signature (id TEXT PRIMARY KEY, entity_id TEXT NOT NULL REFERENCES entities(id),
  account_id TEXT NOT NULL REFERENCES account(id), credential_address TEXT NOT NULL, scheme TEXT NOT NULL,
  action TEXT NOT NULL, target TEXT NOT NULL, statement TEXT NOT NULL, signature TEXT NOT NULL,
  nonce TEXT NOT NULL UNIQUE, verified_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS membership (entity_id TEXT NOT NULL REFERENCES entities(id), account_id TEXT NOT NULL REFERENCES account(id),
  joined_at TEXT NOT NULL, PRIMARY KEY (entity_id, account_id));
CREATE TABLE IF NOT EXISTS invitation (id TEXT PRIMARY KEY, entity_id TEXT NOT NULL REFERENCES entities(id), email TEXT NOT NULL,
  invited_by TEXT NOT NULL, created_at TEXT NOT NULL, accepted_at TEXT, revoked_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS invitation_open ON invitation(entity_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS membership_log (id INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create','invite','accept','revoke_invite','remove','leave')),
  actor TEXT NOT NULL, subject_email TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS entity_address (id TEXT PRIMARY KEY, entity_id TEXT NOT NULL REFERENCES entities(id),
  chain TEXT NOT NULL CHECK (chain IN ('sui')), address TEXT NOT NULL, label TEXT,
  added_by TEXT NOT NULL, added_at TEXT NOT NULL, removed_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS entity_address_active ON entity_address(entity_id, chain, address) WHERE removed_at IS NULL;

-- Sponsored chain transactions (1b): one row per transaction the server built and asked Enoki to sponsor.
-- The digest is fixed when the sponsorship is granted, so every outcome after submission is decided by looking the digest up on chain.
CREATE TABLE IF NOT EXISTS chain_tx (
  digest TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(id),
  account_id TEXT NOT NULL REFERENCES account(id),
  sender TEXT NOT NULL,
  intent_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('AWAITING_SIGNATURE','SUBMITTED','SUCCEEDED','ABORTED','NOT_LANDED')),
  abort_code TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  can_anchor INTEGER,  -- 1 = landing can put a snapshot on chain, 0 = it cannot, NULL = prepared before this was recorded
  snapshot_id TEXT     -- the snapshot it can anchor, resolved when it was prepared; NULL unless can_anchor = 1
);
CREATE INDEX IF NOT EXISTS chain_tx_entity ON chain_tx(entity_id, created_at);
CREATE INDEX IF NOT EXISTS chain_tx_account ON chain_tx(account_id, created_at);

-- Requests to reopen a locked period: every request is kept, and at most one per company and period is OPEN.
CREATE TABLE IF NOT EXISTS reopen_request (
  id TEXT PRIMARY KEY, entity_id TEXT NOT NULL REFERENCES entities(id), period_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN','APPROVED','WITHDRAWN','DECLINED')),
  reason_code TEXT NOT NULL, restatement_reason TEXT NOT NULL, affected_amount_estimate TEXT,
  requested_by_account TEXT NOT NULL REFERENCES account(id), requested_by TEXT NOT NULL, requested_at INTEGER NOT NULL,
  decided_by_account TEXT REFERENCES account(id), decided_by TEXT, decided_at INTEGER,
  separation TEXT CHECK (separation IN ('SEPARATED','SINGLE_MEMBER')), members_removed_json TEXT,
  members_joined_json TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS reopen_request_open ON reopen_request(entity_id, period_id) WHERE status = 'OPEN';
