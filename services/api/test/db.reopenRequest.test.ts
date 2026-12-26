import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../src/store/db.js';

function seed(db: Db) {
  db.prepare("INSERT INTO entities (id, display_name, first_period) VALUES ('e1', 'E1', '2026-06')").run();
  db.prepare("INSERT INTO account (id, email, created_at) VALUES ('acc_a', 'a@x.test', '2026-01-01T00:00:00.000Z')").run();
}

function insertRequest(db: Db, id: string, status: string) {
  db.prepare(
    `INSERT INTO reopen_request (id, entity_id, period_id, status, reason_code, restatement_reason,
       requested_by_account, requested_by, requested_at)
     VALUES (?, 'e1', '2026-06', ?, 'ERROR_CORRECTION', 'fix', 'acc_a', 'a@x.test', 1)`,
  ).run(id, status);
}

describe('reopen_request', () => {
  // WHY: two pending requests for one period would let an approver sign one while the other stays pending.
  it('two OPEN requests for one company and period are refused by the database', () => {
    const db = openDb(':memory:');
    seed(db);
    insertRequest(db, 'ror_1', 'OPEN');
    expect(() => insertRequest(db, 'ror_2', 'OPEN')).toThrow(/UNIQUE constraint failed/);
    db.prepare("UPDATE reopen_request SET status = 'DECLINED' WHERE id = 'ror_1'").run();
    insertRequest(db, 'ror_2', 'OPEN');
    db.close();
  });
});

describe('separation columns on an existing database', () => {
  // WHY: reopens made before this change were self-approved and never judged; they must stay unlabelled (NULL),
  // and an existing database must pick the columns up without losing anything.
  it('an existing database keeps its rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reopen-sod-'));
    try {
      const path = join(dir, 'legacy.db');
      const old = openDb(path);
      seed(old);
      for (const [t, c] of [
        ['period_lock', 'reopen_separation'], ['period_lock', 'reopen_request_id'], ['period_lock', 'policy_version'],
        ['snapshots', 'restatement_separation'], ['snapshots', 'restatement_request_id'],
        ['chain_tx', 'can_anchor'], ['chain_tx', 'snapshot_id'],
      ]) old.exec(`ALTER TABLE ${t} DROP COLUMN ${c}`);
      old.prepare(
        `INSERT INTO period_lock (entity_id, period_id, status, reopen_count, requested_by, approved_by)
         VALUES ('e1', '2026-06', 'OPEN', 1, 'a@x.test', 'a@x.test')`,
      ).run();
      old.prepare(
        `INSERT INTO snapshots (id, entity_id, period_id, manifest_json, manifest_hash, merkle_root, leaf_count, status)
         VALUES ('snap_1', 'e1', '2026-06', '{}', 'h', 'r', 0, 'FROZEN')`,
      ).run();
      old.exec('DROP TABLE reopen_request');
      const before = old.prepare('SELECT * FROM period_lock').get() as Record<string, unknown>;
      const snapshotBefore = old.prepare('SELECT * FROM snapshots').get() as Record<string, unknown>;
      old.close();

      const db = openDb(path);
      expect(db.prepare('SELECT * FROM period_lock').get())
        .toEqual({ ...before, reopen_separation: null, reopen_request_id: null, policy_version: null });
      expect(db.prepare('SELECT * FROM snapshots').get())
        .toEqual({ ...snapshotBefore, restatement_separation: null, restatement_request_id: null });
      expect(db.prepare('SELECT can_anchor, snapshot_id FROM chain_tx').all()).toEqual([]);
      insertRequest(db, 'ror_1', 'OPEN');
      expect(() => insertRequest(db, 'ror_2', 'OPEN')).toThrow(/UNIQUE constraint failed/);
      db.close();
      openDb(path).close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the joined-after-lock column on an existing database', () => {
  // WHY: approvals made before this change were never checked; they must stay NULL and survive the upgrade.
  it('a reopen_request table from before the column keeps its rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reopen-joined-'));
    try {
      const path = join(dir, 'legacy.db');
      const old = openDb(path);
      seed(old);
      insertRequest(old, 'ror_1', 'APPROVED');
      old.exec('ALTER TABLE reopen_request DROP COLUMN members_joined_json');
      const before = old.prepare('SELECT * FROM reopen_request').get() as Record<string, unknown>;
      old.close();

      const db = openDb(path);
      expect(db.prepare('SELECT * FROM reopen_request').get()).toEqual({ ...before, members_joined_json: null });
      db.close();
      openDb(path).close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
