import type { Db } from './db.js';
import type { EntityRow } from './entityStore.js';

/** Looked up from the database on every call — never cached, so removing a row takes effect on the next request. */
export function isMember(db: Db, entityId: string, accountId: string): boolean {
  return db.prepare('SELECT 1 FROM membership WHERE entity_id = ? AND account_id = ?').get(entityId, accountId) !== undefined;
}

export function addMember(db: Db, entityId: string, accountId: string, now: number): void {
  db.prepare('INSERT OR IGNORE INTO membership (entity_id, account_id, joined_at) VALUES (?, ?, ?)')
    .run(entityId, accountId, new Date(now).toISOString());
}

export function listEntitiesForAccount(db: Db, accountId: string): EntityRow[] {
  return (db.prepare(
    `SELECT e.id AS id, e.display_name AS displayName, e.chain_object_id AS chainObjectId,
            e.cap_object_id AS capObjectId, e.original_package_id AS originalPackageId
     FROM entities e JOIN membership m ON m.entity_id = e.id WHERE m.account_id = ? ORDER BY e.id`,
  ).all(accountId) as EntityRow[]);
}
