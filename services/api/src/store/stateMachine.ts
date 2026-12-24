export type EventStatus = 'INGESTED' | 'AUTO' | 'NEEDS_REVIEW' | 'APPROVED' | 'POSTED';
export type SnapshotStatus = 'DRAFT' | 'FROZEN' | 'PENDING_REVIEW' | 'ANCHORED';

export class StateError extends Error {
  readonly code = 'ILLEGAL_TRANSITION' as const;
  constructor(public readonly from: string, public readonly to: string) {
    super(`ILLEGAL_TRANSITION: ${from} -> ${to}`);
    this.name = 'StateError';
  }
}

// classify writes AUTO|NEEDS_REVIEW from INGESTED; decide -> APPROVED; run-rules -> POSTED.
const EVENT_LEGAL: Record<EventStatus, EventStatus[]> = {
  INGESTED: ['AUTO', 'NEEDS_REVIEW'],
  AUTO: ['POSTED'],
  NEEDS_REVIEW: ['APPROVED'],
  APPROVED: ['POSTED'],
  POSTED: [],
};

const SNAPSHOT_LEGAL: Record<SnapshotStatus, SnapshotStatus[]> = {
  DRAFT: ['FROZEN'],
  // 1b (design §5.2): an anchor proposal awaiting approval; back to FROZEN when it leaves the chain unexecuted.
  FROZEN: ['PENDING_REVIEW', 'ANCHORED'],
  PENDING_REVIEW: ['ANCHORED', 'FROZEN'],
  ANCHORED: [],
};

export function assertEventTransition(from: EventStatus, to: EventStatus): void {
  if (!EVENT_LEGAL[from].includes(to)) throw new StateError(from, to);
}

export function assertSnapshotTransition(from: SnapshotStatus, to: SnapshotStatus): void {
  if (!SNAPSHOT_LEGAL[from].includes(to)) throw new StateError(from, to);
}
