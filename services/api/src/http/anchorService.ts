import type { Db } from '../store/db.js';
import { getSnapshot } from '../store/snapshotStore.js';
import { listAnchorsOfPackage, type AnchorRow } from '../store/anchorStore.js';

// 1b: anchoring goes through on-chain proposals (chain/chainService.ts: proposeAnchor, approve, reconciliation).
// What stays here is shared by that flow and by GET /entities/:id/anchors.

export interface AnchorDTO {
  id: string; snapshotId: string; seq: number; link: string; digest: string; explorerUrl: string; anchoredAt: string;
  proposalId: string | null; preparer: string | null; approvers: string[];
  /** Recorded under another package (the pre-1b contract): its seq belongs to a chain this package does not manage. */
  legacy: boolean;
}

export function toAnchorDTO(r: AnchorRow, anchorPackageId: string): AnchorDTO {
  return {
    id: r.id, snapshotId: r.snapshotId, seq: r.seq, link: r.link, digest: r.digest, explorerUrl: r.explorerUrl, anchoredAt: r.anchoredAt,
    proposalId: r.proposalId, preparer: r.preparer, approvers: r.approvers, legacy: r.packageId !== anchorPackageId,
  };
}

/**
 * S-F1: on-chain supersedes_seq must be a CHAIN seq (entity-global), not the
 * snapshot's per-period seq. Return the chain seq of this period's prior anchor
 * (the version being replaced on-chain), or 0 if this period was never anchored.
 * Only anchors of `anchorPackageId` count: a legacy row's seq is a seq of the old chain, not of this one.
 */
export function computeSupersedesChainSeq(db: Db, entityId: string, periodId: string, anchorPackageId: string): number {
  const priorForPeriod = listAnchorsOfPackage(db, entityId, anchorPackageId)
    .map((a) => ({ a, snap: getSnapshot(db, a.snapshotId) }))
    .filter((x) => x.snap?.periodId === periodId)
    .sort((x, y) => y.a.seq - x.a.seq)[0];
  return priorForPeriod ? priorForPeriod.a.seq : 0;
}
