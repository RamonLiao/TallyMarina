import type { Db } from './db.js';

export interface AnchorRow {
  id: string; entityId: string; snapshotId: string; seq: number; link: string; digest: string; explorerUrl: string; anchoredAt: string;
  /** ORIGINAL (type-defining) package id the anchor was made under; null = recorded before 1b and not attributable (legacy). */
  packageId: string | null;
  /** 1b: the anchor proposal (u64, decimal), its preparer and every approver. Null/empty for legacy rows. */
  proposalId: string | null;
  preparer: string | null;
  approvers: string[];
}

type AnchorInsert = Omit<AnchorRow, 'packageId' | 'proposalId' | 'preparer' | 'approvers'>
  & Partial<Pick<AnchorRow, 'packageId' | 'proposalId' | 'preparer' | 'approvers'>>;

export function insertAnchor(db: Db, r: AnchorInsert): void {
  db.prepare(
    `INSERT INTO anchors (id, entity_id, snapshot_id, seq, link, digest, explorer_url, anchored_at, package_id, proposal_id, preparer, approvers_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.id, r.entityId, r.snapshotId, r.seq, r.link, r.digest, r.explorerUrl, r.anchoredAt,
    r.packageId ?? null, r.proposalId ?? null, r.preparer ?? null, r.approvers === undefined ? null : JSON.stringify(r.approvers));
}

function map(r: Record<string, unknown>): AnchorRow {
  return {
    id: r.id as string, entityId: r.entity_id as string, snapshotId: r.snapshot_id as string,
    seq: r.seq as number, link: r.link as string, digest: r.digest as string,
    explorerUrl: r.explorer_url as string, anchoredAt: r.anchored_at as string,
    packageId: (r.package_id as string | null) ?? null, proposalId: (r.proposal_id as string | null) ?? null,
    preparer: (r.preparer as string | null) ?? null,
    approvers: r.approvers_json ? (JSON.parse(r.approvers_json as string) as string[]) : [],
  };
}

export function listAnchors(db: Db, entityId: string): AnchorRow[] {
  return (db.prepare('SELECT * FROM anchors WHERE entity_id = ? ORDER BY seq, rowid').all(entityId) as Record<string, unknown>[]).map(map);
}

/** Only the rows made under `packageId` (the current ORIGINAL package id): the ones a chain seq of this package refers to. */
export function listAnchorsOfPackage(db: Db, entityId: string, packageId: string): AnchorRow[] {
  return (db.prepare('SELECT * FROM anchors WHERE entity_id = ? AND package_id = ? ORDER BY seq')
    .all(entityId, packageId) as Record<string, unknown>[]).map(map);
}

export function getAnchorBySeq(db: Db, entityId: string, packageId: string, seq: number): AnchorRow | null {
  const r = db.prepare('SELECT * FROM anchors WHERE entity_id = ? AND package_id = ? AND seq = ?').get(entityId, packageId, seq) as Record<string, unknown> | undefined;
  return r ? map(r) : null;
}
