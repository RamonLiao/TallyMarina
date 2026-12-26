import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/store/db.js';

// WHY: a database whose periods are quarters (or missing) is replaced, not converted (design 1c §5). The service must
// stop with an instruction, and the old file must stay exactly as it was: it is the only copy of those books.

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'legacy-periods-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const sha = (p: string) => (existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : 'absent');
const hashes = (p: string) => ({ db: sha(p), wal: sha(`${p}-wal`) });

/**
 * A database as a crashed process leaves it: part of it only in the -wal. A clean close would fold the -wal into the
 * main file, and with it the evidence that opening the file wrote to it.
 */
function fileWithWal(fill: (db: Database.Database) => void): string {
  const live = join(dir, 'live.db');
  const path = join(dir, 'old.db');
  const db = openDb(live);
  fill(db);
  copyFileSync(live, path);
  copyFileSync(`${live}-wal`, `${path}-wal`);
  db.close();
  expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
  return path;
}

/** The same content in a file that never used a -wal, as databases from before WAL mode are. */
function fileWithoutWal(fill: (db: Database.Database) => void): string {
  const path = join(dir, 'old.db');
  const db = openDb(path);
  fill(db);
  db.pragma('journal_mode = DELETE');
  db.close();
  expect(existsSync(`${path}-wal`)).toBe(false);
  return path;
}

const company = (db: Database.Database, firstPeriod: string | null = '2026-06') =>
  db.prepare("INSERT INTO entities (id, display_name, first_period) VALUES ('e1', 'E1', ?)").run(firstPeriod);
const event = (db: Database.Database, periodId: string | null) =>
  db.prepare("INSERT INTO events (id, entity_id, raw_json, status, period_id) VALUES ('ev1', 'e1', '{}', 'POSTED', ?)").run(periodId);

// Each file is legacy for one reason only.
const LEGACY: [string, (db: Database.Database) => void][] = [
  ['a quarter id on an event', (db) => { company(db); event(db, '2026-Q2'); }],
  ['a quarter id only on a lock', (db) => {
    company(db);
    db.prepare("INSERT INTO period_lock (entity_id, period_id, status) VALUES ('e1', '2026-Q1', 'LOCKED')").run();
  }],
  ['an event with a null period', (db) => { company(db); event(db, null); }],
  ['an event with an empty period', (db) => { company(db); event(db, ''); }],
  ['events from before they had a period', (db) => {
    company(db); event(db, '2026-06');
    db.exec('DROP INDEX idx_events_entity_period; ALTER TABLE events DROP COLUMN period_id');
  }],
  ['a company with no first month', (db) => { company(db, null); }],
  ['companies from before they had a first month', (db) => {
    company(db);
    db.exec('ALTER TABLE entities DROP COLUMN first_period');
  }],
];

describe('openDb on a database from before months', () => {
  it.each(LEGACY)('refuses %s and leaves the file and its -wal byte for byte', (_name, fill) => {
    const path = fileWithWal(fill);
    const before = hashes(path);
    expect(() => openDb(path)).toThrow(/LEGACY_PERIODS.*DB_PATH/s);
    expect(hashes(path)).toEqual(before);
  });

  it.each(LEGACY)('refuses %s without switching the file to WAL mode', (_name, fill) => {
    const path = fileWithoutWal(fill);
    const before = sha(path);
    expect(() => openDb(path)).toThrow(/LEGACY_PERIODS.*DB_PATH/s);
    expect(sha(path)).toBe(before);
  });
});

describe('openDb on a database it may open', () => {
  it('opens one whose periods are months, again and again', () => {
    const path = fileWithWal((db) => { company(db); event(db, '2026-06'); });
    openDb(path).close();
    const db = openDb(path);
    expect(db.prepare('SELECT period_id AS p FROM events').get()).toEqual({ p: '2026-06' });
    db.close();
  });

  it('opens one with no companies, a new path, and an empty file', () => {
    openDb(fileWithoutWal(() => {})).close();
    openDb(join(dir, 'new.db')).close();
    writeFileSync(join(dir, 'empty.db'), '');
    openDb(join(dir, 'empty.db')).close();
  });
});
