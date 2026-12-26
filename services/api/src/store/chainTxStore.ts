import type { Db } from './db.js';

export type ChainTxStatus = 'AWAITING_SIGNATURE' | 'SUBMITTED' | 'SUCCEEDED' | 'ABORTED' | 'NOT_LANDED';
export interface ChainTxRow {
  digest: string; entityId: string; accountId: string; sender: string; intentJson: string;
  status: ChainTxStatus; abortCode: string | null; createdAt: string; expiresAt: string;
  /** Whether landing can put a snapshot on chain, and which one. null = prepared before this was recorded. */
  canAnchor: boolean | null; snapshotId: string | null;
}

function map(r: Record<string, unknown>): ChainTxRow {
  return {
    digest: r.digest as string, entityId: r.entity_id as string, accountId: r.account_id as string,
    sender: r.sender as string, intentJson: r.intent_json as string, status: r.status as ChainTxStatus,
    abortCode: r.abort_code as string | null, createdAt: r.created_at as string, expiresAt: r.expires_at as string,
    canAnchor: r.can_anchor === null ? null : r.can_anchor === 1, snapshotId: r.snapshot_id as string | null,
  };
}

export function insertChainTx(db: Db, r: ChainTxRow): void {
  db.prepare(
    `INSERT INTO chain_tx (digest, entity_id, account_id, sender, intent_json, status, abort_code, created_at, expires_at, can_anchor, snapshot_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.digest, r.entityId, r.accountId, r.sender, r.intentJson, r.status, r.abortCode, r.createdAt, r.expiresAt,
    r.canAnchor === null ? null : Number(r.canAnchor), r.snapshotId);
}

export function getChainTx(db: Db, digest: string): ChainTxRow | null {
  const r = db.prepare('SELECT * FROM chain_tx WHERE digest = ?').get(digest) as Record<string, unknown> | undefined;
  return r ? map(r) : null;
}

/** Moves a record only out of one of `from`; false = it was not in any of them (someone else moved it first). */
export function transitionChainTx(
  db: Db, digest: string, from: ChainTxStatus[], to: ChainTxStatus, abortCode: string | null = null,
): boolean {
  const marks = from.map(() => '?').join(',');
  return db.prepare(`UPDATE chain_tx SET status = ?, abort_code = ? WHERE digest = ? AND status IN (${marks})`)
    .run(to, abortCode, digest, ...from).changes === 1;
}

export function listChainTxByStatus(db: Db, entityId: string, statuses: ChainTxStatus[]): ChainTxRow[] {
  const marks = statuses.map(() => '?').join(',');
  return (db.prepare(`SELECT * FROM chain_tx WHERE entity_id = ? AND status IN (${marks}) ORDER BY created_at, rowid`)
    .all(entityId, ...statuses) as Record<string, unknown>[]).map(map);
}

/** Requests made since `sinceIso`, every status counted (a transaction that aborted on chain still cost a sponsorship). */
export function countChainTxSince(db: Db, by: { accountId: string } | { entityId: string }, sinceIso: string): number {
  const [col, id] = 'accountId' in by ? ['account_id', by.accountId] : ['entity_id', by.entityId];
  return (db.prepare(`SELECT COUNT(*) AS n FROM chain_tx WHERE ${col} = ? AND created_at >= ?`).get(id, sinceIso) as { n: number }).n;
}
