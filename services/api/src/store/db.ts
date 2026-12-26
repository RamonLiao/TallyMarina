import Database from 'better-sqlite3';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ensurePolicySeed } from './policyStore';

export type Db = Database.Database;

const SCHEMA = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'schema.sql'), 'utf8');

/** Why a database cannot be used with monthly periods, or null. */
function legacyPeriodReason(db: Db): string | null {
  const columns = db.prepare(
    `SELECT m.name AS tbl, c.name AS col FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table'`,
  ).all() as { tbl: string; col: string }[];
  const has = (tbl: string, col: string) => columns.some((c) => c.tbl === tbl && c.col === col);
  const any = (tbl: string, where = '1') => db.prepare(`SELECT 1 FROM "${tbl}" WHERE ${where} LIMIT 1`).get() !== undefined;
  for (const { tbl } of columns.filter((c) => c.col === 'period_id')) {
    if (any(tbl, "period_id GLOB '[0-9][0-9][0-9][0-9]-Q[1-4]'")) return `${tbl} holds quarters`;
  }
  if (has('events', 'id') && any('events', has('events', 'period_id') ? "COALESCE(period_id, '') = ''" : '1')) {
    return 'some events have no period';
  }
  if (has('entities', 'id') && any('entities', has('entities', 'first_period') ? 'first_period IS NULL' : '1')) {
    return 'some companies have no first month';
  }
  return null;
}

/**
 * A database from before monthly periods is replaced, not converted (1c §5). This runs on its own read-only
 * connection before anything else opens the file: even switching the journal mode would change it.
 */
function refuseLegacyPeriods(path: string): void {
  if (!existsSync(path)) return; // ':memory:' or a new file
  const db = new Database(path, { readonly: true, fileMustExist: true });
  let reason: string | null;
  try { reason = legacyPeriodReason(db); } finally { db.close(); }
  if (reason !== null) {
    throw new Error(`LEGACY_PERIODS: ${path} is from before monthly periods (${reason}). `
      + 'It was left unchanged. Set DB_PATH to a new file to start with an empty database.');
  }
}

export function openDb(path: string): Db {
  refuseLegacyPeriods(path);
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  // SQLite has no ADD COLUMN IF NOT EXISTS; a pre-existing dev DB file predating
  // these columns would otherwise crash at runtime instead of picking them up.
  const MIGRATIONS = [
    "ALTER TABLE exception_disposition ADD COLUMN source TEXT NOT NULL DEFAULT 'HUMAN'",
    'ALTER TABLE exception_disposition ADD COLUMN proposal_id INTEGER',
    "ALTER TABLE exception_disposition_log ADD COLUMN source TEXT NOT NULL DEFAULT 'HUMAN'",
    'ALTER TABLE exception_disposition_log ADD COLUMN proposal_id INTEGER',
    'ALTER TABLE triage_proposal ADD COLUMN recall_context TEXT',
    'ALTER TABLE events ADD COLUMN period_id TEXT',
    'ALTER TABLE journal_entries ADD COLUMN period_id TEXT',
    'ALTER TABLE exception_disposition ADD COLUMN period_id TEXT',
    'ALTER TABLE exception_disposition_log ADD COLUMN period_id TEXT',
    'ALTER TABLE snapshots ADD COLUMN seq INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE snapshots ADD COLUMN restatement_reason_code TEXT',
    'ALTER TABLE snapshots ADD COLUMN restatement_reason TEXT',
    'ALTER TABLE snapshots ADD COLUMN affected_amount_estimate TEXT',
    'ALTER TABLE snapshots ADD COLUMN restatement_requested_by TEXT',
    'ALTER TABLE snapshots ADD COLUMN restatement_approved_by TEXT',
    // asset_registry.chain_object_version → metadata_cap_state (D16 revision: CoinMetadata
    // carries no object version; MetadataCapState is the real re-verification anchor). Repo
    // migration philosophy: schema.sql defines the column for fresh DBs; a pre-existing dev DB
    // picks it up via this duplicate-column-tolerant ALTER ADD, and columns are NEVER dropped
    // (see was_anchored_at_reopen) — the old chain_object_version lingers as an inert, never
    // read/written orphan on such DBs. ASYMMETRY (do not paper over): SQLite cannot attach a
    // CHECK via ALTER ADD COLUMN, so fresh DBs enforce the IN(...) allow-list on this column
    // while pre-existing dev DBs get the column WITHOUT the CHECK — same situation as snapshots.seq.
    'ALTER TABLE asset_registry ADD COLUMN metadata_cap_state TEXT',
    'ALTER TABLE journal_entries ADD COLUMN policy_set_version TEXT',
    'ALTER TABLE journal_entries ADD COLUMN rule_version TEXT',
    'ALTER TABLE lot_valuation ADD COLUMN pnl_delta_minor TEXT',
    'ALTER TABLE snapshots ADD COLUMN proposal_id TEXT',
    // Separation of duties on reopen. Rows from before it was judged stay NULL (never back-filled).
    'ALTER TABLE period_lock ADD COLUMN reopen_separation TEXT',
    'ALTER TABLE period_lock ADD COLUMN reopen_request_id TEXT',
    'ALTER TABLE snapshots ADD COLUMN restatement_separation TEXT',
    'ALTER TABLE snapshots ADD COLUMN restatement_request_id TEXT',
    // Rows approved before joins were checked stay NULL (never back-filled).
    'ALTER TABLE reopen_request ADD COLUMN members_joined_json TEXT',
    'ALTER TABLE events ADD COLUMN event_time_original TEXT',
    // Months locked before it was recorded stay NULL and follow the active policy.
    'ALTER TABLE period_lock ADD COLUMN policy_version INTEGER',
    // Transactions prepared before it was recorded stay NULL; an approval among them has to be prepared again.
    'ALTER TABLE chain_tx ADD COLUMN can_anchor INTEGER',
    'ALTER TABLE chain_tx ADD COLUMN snapshot_id TEXT',
  ];
  for (const m of MIGRATIONS) {
    try { db.exec(m); } catch (err) {
      // duplicate column = already migrated; anything else (e.g. a genuine SQL/schema
      // error) must not be swallowed — fail loud instead of silently skipping.
      if (!/duplicate column/i.test((err as Error).message)) throw err;
    }
  }
  ensureEntityPeriodSettings(db);
  ensureEntitiesChainNullable(db);
  ensureEntityChainEnablement(db);
  ensureAnchorsPackage(db);
  ensureSnapshotSeqUnique(db);
  ensurePolicySeed(db);
  return db;
}

// schema.sql carries `UNIQUE (entity_id, period_id, seq)` for fresh DBs, but SQLite
// cannot ALTER a table-level constraint onto DBs created before the seq column existed.
// A unique index enforces the restatement-chain invariant identically; CREATE UNIQUE
// INDEX (unlike ADD CONSTRAINT) works on an existing table. Runs after MIGRATIONS so the
// seq column is guaranteed present. See idx_triage_open for the same migrate-via-index pattern.
function ensureSnapshotSeqUnique(db: Db): void {
  // Pre-flight: if a legacy DB already holds colliding rows, CREATE UNIQUE INDEX would
  // fail with an opaque "UNIQUE constraint failed" and no clue which rows collide.
  // Surface them explicitly (fail loud, but actionable) before attempting the index.
  const dupes = db.prepare(
    `SELECT entity_id, period_id, seq, COUNT(*) AS n
       FROM snapshots
      GROUP BY entity_id, period_id, seq
     HAVING n > 1`,
  ).all() as Array<{ entity_id: string; period_id: string; seq: number; n: number }>;
  if (dupes.length > 0) {
    const detail = dupes
      .map((d) => `(entity=${d.entity_id}, period=${d.period_id}, seq=${d.seq}) x${d.n}`)
      .join('; ');
    throw new Error(
      `snapshots has duplicate (entity_id, period_id, seq) rows; cannot enforce the ` +
        `restatement-chain unique index. Resolve these collisions manually before ` +
        `restarting: ${detail}`,
    );
  }
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_snapshots_entity_period_seq ' +
      'ON snapshots(entity_id, period_id, seq)',
  );
}

// Who enabled a company's own chain, when, and by which transaction (1b). Runs AFTER ensureEntitiesChainNullable on purpose:
// that rebuild recreates `entities` without these columns and would drop them.
// "One chain per company" is enforced by the write itself (entityStore.enableEntityChain: UPDATE ... WHERE chain_object_id IS NULL).
function ensureEntityChainEnablement(db: Db): void {
  for (const col of ['chain_enabled_by', 'chain_enabled_at', 'chain_enabled_digest']) {
    try { db.exec(`ALTER TABLE entities ADD COLUMN ${col} TEXT`); } catch (err) {
      if (!/duplicate column/i.test((err as Error).message)) throw err;
    }
  }
}

// Period settings (1c §6). Before ensureEntitiesChainNullable, which carries them over: a company that lost its first
// month in the rebuild would be refused as legacy on the next start.
function ensureEntityPeriodSettings(db: Db): void {
  for (const col of [
    "timezone TEXT NOT NULL DEFAULT 'Asia/Taipei'",
    'first_period TEXT',
    'fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12)',
  ]) {
    try { db.exec(`ALTER TABLE entities ADD COLUMN ${col}`); } catch (err) {
      if (!/duplicate column/i.test((err as Error).message)) throw err;
    }
  }
}

const ANCHOR_1B_COLUMNS = ['package_id', 'proposal_id', 'preparer', 'approvers_json'];

// 1b §9 legacy records. Runs ONCE: the trigger is the absence of anchors.package_id (a fresh DB gets it from schema.sql and
// is never touched; running on every boot would wipe chains enabled later). In one transaction it adds the 1b anchor
// columns, back-fills package_id of the existing rows with the package they were made under, and un-enables every
// company whose chain came from the pre-1b seed/env (its chain and cap belong to the old package).
// Not guessed: a company enabled through 1b (chain_enabled_digest set) keeps its chain, and since enablement overwrote its
// original_package_id its old rows get no package (NULL, which is legacy: never equal to the current package);
// no original_package_id gives NULL as well.
function ensureAnchorsPackage(db: Db): void {
  const has = (db.prepare('PRAGMA table_info(anchors)').all() as { name: string }[]).some((c) => c.name === 'package_id');
  if (!has) {
    db.transaction(() => {
      for (const c of ANCHOR_1B_COLUMNS) db.exec(`ALTER TABLE anchors ADD COLUMN ${c} TEXT`);
      db.exec(`UPDATE anchors SET package_id = (
                 SELECT e.original_package_id FROM entities e WHERE e.id = anchors.entity_id AND e.chain_enabled_digest IS NULL)`);
      db.exec('UPDATE entities SET chain_object_id = NULL WHERE chain_enabled_digest IS NULL');
      db.exec('UPDATE entities SET cap_object_id = NULL'); // no caps in 1b
    })();
  }
  try { db.exec('ALTER TABLE entities ADD COLUMN unrecorded_anchors INTEGER NOT NULL DEFAULT 0'); } catch (err) {
    if (!/duplicate column/i.test((err as Error).message)) throw err;
  }
  // New chains restart at seq 0, so a seq is unique per company AND package. Legacy rows with no package never collide.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_anchors_entity_package_seq ON anchors(entity_id, package_id, seq)');
}

// Companies may exist without an on-chain anchor chain, so the three chain columns lose NOT NULL.
// SQLite cannot ALTER a column constraint: follow the documented 12-step table rebuild
// (https://www.sqlite.org/lang_altertable.html#otheralter). foreign_keys is switched off OUTSIDE the
// transaction (it is a no-op inside one), the previous value is restored afterwards, and
// foreign_key_check must come back empty or the whole rebuild is rolled back.
const CHAIN_COLUMNS = ['chain_object_id', 'cap_object_id', 'original_package_id'];

function ensureEntitiesChainNullable(db: Db): void {
  const cols = db.prepare('PRAGMA table_info(entities)').all() as { name: string; notnull: number }[];
  if (!cols.some((c) => CHAIN_COLUMNS.includes(c.name) && c.notnull === 1)) return;
  const prevFk = db.pragma('foreign_keys', { simple: true }) as number;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(`CREATE TABLE entities_new (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        chain_object_id TEXT,
        cap_object_id TEXT,
        original_package_id TEXT,
        timezone TEXT NOT NULL DEFAULT 'Asia/Taipei',
        first_period TEXT,
        fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12)
      )`);
      const kept = 'id, display_name, chain_object_id, cap_object_id, original_package_id, timezone, first_period, fiscal_year_start_month';
      db.exec(`INSERT INTO entities_new (${kept}) SELECT ${kept} FROM entities`);
      db.exec('DROP TABLE entities');
      db.exec('ALTER TABLE entities_new RENAME TO entities');
      const bad = db.pragma('foreign_key_check') as unknown[];
      if (bad.length > 0) throw new Error(`entities rebuild left ${bad.length} foreign key violation(s); rolled back`);
    })();
  } finally {
    db.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
  }
}
