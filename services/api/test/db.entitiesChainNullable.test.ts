import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/store/db.js';

// The entities table as it was before chain columns became nullable, except that its companies have a first month:
// without one the file is refused before any of this runs (test/period/legacyDb.test.ts).
const LEGACY_ENTITIES = `CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  chain_object_id TEXT NOT NULL,
  cap_object_id TEXT NOT NULL,
  original_package_id TEXT NOT NULL,
  first_period TEXT
);`;

const schema = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/store/schema.sql'), 'utf8');

function tableNames(db: Database.Database): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map((r) => r.name);
}
// `entities` gained chain_enabled_* columns after this rebuild (1b); the legacy rows are compared on the columns they had.
const LEGACY_COLUMNS = 'id, display_name, chain_object_id, cap_object_id, original_package_id, first_period';
function tableHash(db: Database.Database, table: string): string {
  const rows = db.prepare(`SELECT ${table === 'entities' ? LEGACY_COLUMNS : '*'} FROM "${table}" ORDER BY rowid`).all();
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}
function hashAll(db: Database.Database, tables: string[]): Record<string, string> {
  return Object.fromEntries(tables.map((t) => [t, tableHash(db, t)]));
}

function buildLegacyDb(path: string): void {
  const db = new Database(path);
  db.pragma('foreign_keys = ON');
  const replaced = schema.replace(/CREATE TABLE IF NOT EXISTS entities \([\s\S]*?\);/, LEGACY_ENTITIES);
  db.exec(replaced);
  expect((db.prepare('PRAGMA table_info(entities)').all() as { notnull: number }[]).filter((c) => c.notnull === 1)).toHaveLength(4);
  db.prepare('INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?)').run('legacy:1', 'Legacy One', '0xchain1', '0xcap1', '0xpkg1', '2026-05');
  db.prepare('INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?)').run('legacy:2', 'Legacy Two', '0xchain2', '0xcap2', '0xpkg2', '2026-06');
  db.prepare("INSERT INTO account (id, email, created_at) VALUES ('acc_l', 'l@x.test', '2026-01-01T00:00:00.000Z')").run();
  db.prepare("INSERT INTO membership (entity_id, account_id, joined_at) VALUES ('legacy:1', 'acc_l', '2026-01-01T00:00:00.000Z')").run();
  db.prepare("INSERT INTO events (id, entity_id, raw_json, status, period_id) VALUES ('ev1', 'legacy:1', '{\"a\":1}', 'INGESTED', '2026-06')").run();
  db.prepare("INSERT INTO events (id, entity_id, raw_json, status, period_id) VALUES ('ev2', 'legacy:2', '{\"a\":2}', 'INGESTED', '2026-06')").run();
  db.prepare(
    "INSERT INTO journal_entries (id, entity_id, event_id, je_json, idempotency_key, leaf_hash, period_id) VALUES ('je1', 'legacy:1', 'ev1', '{}', 'k1', 'h1', '2026-06')",
  ).run();
  db.prepare(
    "INSERT INTO snapshots (id, entity_id, period_id, manifest_json, manifest_hash, merkle_root, leaf_count, status, seq) VALUES ('sn1', 'legacy:1', '2026-06', '{}', 'mh', 'mr', 1, 'FROZEN', 1)",
  ).run();
  db.close();
}

describe('ensureEntitiesChainNullable', () => {
  it('migrates a legacy DB: every row of every table survives byte-identical, chain columns become nullable, foreign keys stay consistent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chain-null-'));
    try {
      const path = join(dir, 'legacy.db');
      buildLegacyDb(path);
      const pre = new Database(path);
      const populated = tableNames(pre).filter((t) => (pre.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: number }).n > 0);
      expect(populated).toEqual(expect.arrayContaining(['entities', 'events', 'journal_entries', 'snapshots', 'membership']));
      const before = hashAll(pre, populated);
      pre.close();

      const db = openDb(path);
      const cols = db.prepare('PRAGMA table_info(entities)').all() as { name: string; notnull: number }[];
      for (const c of ['chain_object_id', 'cap_object_id', 'original_package_id']) {
        expect(cols.find((x) => x.name === c)!.notnull).toBe(0);
      }
      expect(cols.find((x) => x.name === 'display_name')!.notnull).toBe(1);
      expect(hashAll(db, populated)).toEqual(before);
      // the 1b enablement columns survive the rebuild (it runs first) and are empty for legacy rows
      for (const c of ['chain_enabled_by', 'chain_enabled_at', 'chain_enabled_digest']) expect(cols.map((x) => x.name)).toContain(c);
      expect(db.prepare('SELECT COUNT(*) AS n FROM entities WHERE chain_enabled_by IS NOT NULL').get()).toEqual({ n: 0 });
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      // a company without a chain can now be stored
      db.prepare("INSERT INTO entities (id, display_name) VALUES ('ent_new', 'No chain')").run();
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('is a no-op on a second openDb (and on a fresh DB)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chain-null-'));
    try {
      const path = join(dir, 'legacy.db');
      buildLegacyDb(path);
      openDb(path).close();
      const raw = new Database(path);
      const tables = tableNames(raw);
      const before = hashAll(raw, tables);
      const ddl = raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'entities'").get();
      raw.close();
      const again = openDb(path);
      expect(hashAll(again, tables)).toEqual(before);
      expect(again.prepare("SELECT sql FROM sqlite_master WHERE name = 'entities'").get()).toEqual(ddl);
      expect(again.pragma('foreign_key_check')).toEqual([]);
      again.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// The rebuild recreates `entities`, so it must carry the settings over: a company that lost its first month there
// would be refused as legacy on the next start.
describe('period settings columns on a legacy database', () => {
  it('survive the entities rebuild, with defaults and the first month they had', () => {
    const dir = mkdtempSync(join(tmpdir(), 'period-cols-'));
    try {
      const path = join(dir, 'legacy.db');
      buildLegacyDb(path);
      const db = openDb(path);
      expect(db.prepare("SELECT timezone, first_period, fiscal_year_start_month AS m FROM entities WHERE id = 'legacy:1'").get())
        .toEqual({ timezone: 'Asia/Taipei', first_period: '2026-05', m: 1 });
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
