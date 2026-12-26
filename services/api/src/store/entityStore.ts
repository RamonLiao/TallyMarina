import type { Db } from './db.js';
import { ensurePolicySeed } from './policyStore.js';

export interface EntityRow {
  id: string; displayName: string;
  /** NULL for a company that has no on-chain anchor chain (yet). */
  chainObjectId: string | null; originalPackageId: string | null;
}

/** The company as every entity-returning route shows it (1b has no caps; the old cap column is not exposed). */
export function entityDTO(e: EntityRow): EntityRow {
  return { id: e.id, displayName: e.displayName, chainObjectId: e.chainObjectId, originalPackageId: e.originalPackageId };
}

export function insertEntity(db: Db, e: EntityRow): void {
  db.prepare(
    'INSERT INTO entities (id, display_name, chain_object_id, original_package_id) VALUES (?, ?, ?, ?)',
  ).run(e.id, e.displayName, e.chainObjectId, e.originalPackageId);
  // openDb's ensurePolicySeed ran before this entity existed (Task 2 seeding is DB-open-time
  // only) — re-run now so every read-path loader (Task 3: getActivePolicy/getActiveCoaMapping)
  // finds a row for entities created after boot.
  ensurePolicySeed(db);
}

/** The settings the company's accounting periods are built from (1c §6). The caller validates them. */
export function setEntityPeriodSettings(
  db: Db, entityId: string, s: { timezone: string; firstPeriod: string; fiscalYearStartMonth: number },
): void {
  db.prepare('UPDATE entities SET timezone = ?, first_period = ?, fiscal_year_start_month = ? WHERE id = ?')
    .run(s.timezone, s.firstPeriod, s.fiscalYearStartMonth, entityId);
}

function map(r: Record<string, unknown>): EntityRow {
  return {
    id: r.id as string, displayName: r.display_name as string,
    chainObjectId: r.chain_object_id as string | null,
    originalPackageId: r.original_package_id as string | null,
  };
}

export function listEntities(db: Db): EntityRow[] {
  return (db.prepare('SELECT * FROM entities ORDER BY id').all() as Record<string, unknown>[]).map(map);
}

export function getEntity(db: Db, id: string): EntityRow | null {
  const r = db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? map(r) : null;
}

/**
 * Records the company's chain, once. The `chain_object_id IS NULL` guard in the UPDATE makes
 * a second chain impossible even if two enablements race; the caller decides what to do when this returns false.
 */
export function enableEntityChain(
  db: Db, entityId: string,
  a: { chainObjectId: string; originalPackageId: string; by: string; at: string; digest: string },
): boolean {
  return db.prepare(
    `UPDATE entities SET chain_object_id = ?, original_package_id = ?, chain_enabled_by = ?, chain_enabled_at = ?, chain_enabled_digest = ?
     WHERE id = ? AND chain_object_id IS NULL`,
  ).run(a.chainObjectId, a.originalPackageId, a.by, a.at, a.digest, entityId).changes === 1;
}

/** "The chain has anchors this service has no record of" (design §5.2), as the last reconciliation with the chain found. */
export function setUnrecordedAnchors(db: Db, entityId: string, v: boolean): void {
  db.prepare('UPDATE entities SET unrecorded_anchors = ? WHERE id = ?').run(v ? 1 : 0, entityId);
}
export function getUnrecordedAnchors(db: Db, entityId: string): boolean {
  const r = db.prepare('SELECT unrecorded_anchors AS u FROM entities WHERE id = ?').get(entityId) as { u: number } | undefined;
  return r?.u === 1;
}

/** Digest of the transaction that enabled the company's chain; null = not enabled (or enabled before this was recorded). */
export function getChainEnabledDigest(db: Db, entityId: string): string | null {
  const r = db.prepare('SELECT chain_enabled_digest AS d FROM entities WHERE id = ?').get(entityId) as { d: string | null } | undefined;
  return r?.d ?? null;
}
