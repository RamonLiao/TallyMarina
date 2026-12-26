import { randomBytes } from 'node:crypto';
import type { Db } from '../store/db.js';
import { isMember } from '../store/tenancyStore.js';
import { ApiError, entityNotFound } from '../http/errors.js';
import { getPeriodLock, reopenPeriod, type PeriodLockRow } from './store.js';
import { judgeSeparation, type Separation } from './separation.js';
import { assertReopenable } from '../period/active.js';
import type { ReopenReasonCode } from './state.js';

export type ReopenRequestStatus = 'OPEN' | 'APPROVED' | 'WITHDRAWN' | 'DECLINED';
export interface ReopenRequestRow {
  id: string; entityId: string; periodId: string; status: ReopenRequestStatus;
  reasonCode: ReopenReasonCode; restatementReason: string; affectedAmountEstimate: string | null;
  requestedByAccount: string; requestedBy: string; requestedAt: number;
  decidedByAccount: string | null; decidedBy: string | null; decidedAt: number | null;
  separation: Separation | null; membersRemovedSinceLock: string[] | null; // null unless APPROVED
  membersJoinedSinceLock: string[] | null; // null = not recorded, [] = checked, nobody
}
export interface Actor { accountId: string; email: string }

function map(r: Record<string, unknown>): ReopenRequestRow {
  const removed = r.members_removed_json as string | null;
  const joined = r.members_joined_json as string | null;
  return {
    id: r.id as string, entityId: r.entity_id as string, periodId: r.period_id as string,
    status: r.status as ReopenRequestStatus, reasonCode: r.reason_code as ReopenReasonCode,
    restatementReason: r.restatement_reason as string,
    affectedAmountEstimate: (r.affected_amount_estimate as string | null) ?? null,
    requestedByAccount: r.requested_by_account as string, requestedBy: r.requested_by as string,
    requestedAt: r.requested_at as number,
    decidedByAccount: (r.decided_by_account as string | null) ?? null, decidedBy: (r.decided_by as string | null) ?? null,
    decidedAt: (r.decided_at as number | null) ?? null,
    separation: (r.separation as Separation | null) ?? null,
    membersRemovedSinceLock: removed === null ? null : (JSON.parse(removed) as string[]),
    membersJoinedSinceLock: joined === null ? null : (JSON.parse(joined) as string[]),
  };
}

const byId = (db: Db, id: string): ReopenRequestRow =>
  map(db.prepare('SELECT * FROM reopen_request WHERE id = ?').get(id) as Record<string, unknown>);

function assertMember(db: Db, entityId: string, accountId: string): void {
  if (!isMember(db, entityId, accountId)) throw entityNotFound(entityId);
}

const closed = (id: string): ApiError => new ApiError(409, 'REOPEN_REQUEST_CLOSED', `reopen request ${id} is already decided`);

/** The request a decision is about. Another company's id reads exactly like an unknown one; a decided one is refused. */
function loadOpen(db: Db, entityId: string, requestId: string): ReopenRequestRow {
  const r = db.prepare('SELECT * FROM reopen_request WHERE id = ? AND entity_id = ?').get(requestId, entityId) as
    Record<string, unknown> | undefined;
  if (!r) throw new ApiError(404, 'REOPEN_REQUEST_NOT_FOUND', `no reopen request ${requestId}`);
  const row = map(r);
  if (row.status !== 'OPEN') throw closed(requestId);
  return row;
}

/** Writes the decision only while the request is still OPEN, so it can be decided once. */
function decide(db: Db, requestId: string, d: {
  status: Exclude<ReopenRequestStatus, 'OPEN'>; actor: Actor; now: number;
  separation: Separation | null; membersRemoved: string[] | null; membersJoined: string[] | null;
}): void {
  const { changes } = db.prepare(
    `UPDATE reopen_request SET status=?, decided_by_account=?, decided_by=?, decided_at=?, separation=?, members_removed_json=?, members_joined_json=?
     WHERE id=? AND status='OPEN'`,
  ).run(d.status, d.actor.accountId, d.actor.email, d.now, d.separation,
        d.membersRemoved === null ? null : JSON.stringify(d.membersRemoved),
        d.membersJoined === null ? null : JSON.stringify(d.membersJoined), requestId);
  if (changes !== 1) throw closed(requestId);
}

/** Emails removed from (or leaving) the company at or after the lock, oldest first, each once. */
function removedSince(db: Db, entityId: string, lockedAt: number): string[] {
  const rows = db.prepare(
    `SELECT subject_email AS email FROM membership_log
     WHERE entity_id = ? AND action IN ('remove','leave') AND at >= ? ORDER BY id`,
  ).all(entityId, new Date(lockedAt).toISOString()) as { email: string }[];
  return [...new Set(rows.map((r) => r.email))];
}

/**
 * Which of the requester and the approver joined at or after the current lock, oldest join first, each once. Read from
 * the log, not `membership`: whoever has left again has no row there.
 */
export function joinedSinceLock(db: Db, req: ReopenRequestRow, approverEmail: string): string[] {
  const lockedAt = getPeriodLock(db, req.entityId, req.periodId).lockedAt ?? 0;
  const rows = db.prepare(
    `SELECT subject_email AS email FROM membership_log
     WHERE entity_id = ? AND action = 'accept' AND at >= ? AND subject_email IN (?, ?) ORDER BY id`,
  ).all(req.entityId, new Date(lockedAt).toISOString(), req.requestedBy, approverEmail) as { email: string }[];
  return [...new Set(rows.map((r) => r.email))];
}

export function countMembers(db: Db, entityId: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM membership WHERE entity_id = ?').get(entityId) as { n: number }).n;
}

export function createReopenRequest(
  db: Db,
  a: { entityId: string; periodId: string; reasonCode: ReopenReasonCode; restatementReason: string;
       affectedAmountEstimate: string | null; actor: Actor; now: number },
): ReopenRequestRow {
  let out!: ReopenRequestRow;
  db.transaction(() => {
    assertMember(db, a.entityId, a.actor.accountId);
    if (getPeriodLock(db, a.entityId, a.periodId).status !== 'LOCKED') {
      throw new ApiError(409, 'ILLEGAL_TRANSITION', `period ${a.periodId} is not locked`);
    }
    assertReopenable(db, a.entityId, a.periodId, a.now); // asked again at the approval, by reopenPeriod
    if (db.prepare("SELECT 1 FROM reopen_request WHERE entity_id = ? AND period_id = ? AND status = 'OPEN'")
      .get(a.entityId, a.periodId)) {
      throw new ApiError(409, 'REOPEN_REQUEST_EXISTS', `period ${a.periodId} already has an open reopen request`);
    }
    const id = `ror_${randomBytes(8).toString('hex')}`;
    db.prepare(
      `INSERT INTO reopen_request (id, entity_id, period_id, status, reason_code, restatement_reason,
         affected_amount_estimate, requested_by_account, requested_by, requested_at)
       VALUES (?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?)`,
    ).run(id, a.entityId, a.periodId, a.reasonCode, a.restatementReason, a.affectedAmountEstimate,
          a.actor.accountId, a.actor.email, a.now);
    out = byId(db, id);
  })();
  return out;
}

/**
 * Approves and reopens in one transaction. Membership, the member count and the removed list are all read inside it:
 * whatever the signature check saw may have changed while it was awaited.
 */
export function approveReopenRequest(
  db: Db,
  a: { entityId: string; requestId: string; actor: Actor; now: number },
): { request: ReopenRequestRow; lock: PeriodLockRow } {
  let out!: { request: ReopenRequestRow; lock: PeriodLockRow };
  db.transaction(() => {
    const req = loadOpen(db, a.entityId, a.requestId);
    assertMember(db, a.entityId, a.actor.accountId);
    const separation = judgeSeparation({
      requesterAccountId: req.requestedByAccount, approverAccountId: a.actor.accountId,
      memberCount: countMembers(db, a.entityId),
    });
    if (separation === null) {
      throw new ApiError(409, 'REOPEN_NEEDS_OTHER_MEMBER', 'another member of the company must approve this request');
    }
    const lockedAt = getPeriodLock(db, a.entityId, req.periodId).lockedAt ?? 0;
    decide(db, req.id, {
      status: 'APPROVED', actor: a.actor, now: a.now, separation,
      membersRemoved: removedSince(db, a.entityId, lockedAt),
      membersJoined: joinedSinceLock(db, req, a.actor.email),
    });
    let lock: PeriodLockRow;
    try {
      lock = reopenPeriod(db, {
        entityId: a.entityId, periodId: req.periodId, restatementReason: req.restatementReason,
        reasonCode: req.reasonCode, affectedAmountEstimate: req.affectedAmountEstimate,
        requestedBy: req.requestedBy, approvedBy: a.actor.email, separation, reopenRequestId: req.id, now: a.now,
      });
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('ILLEGAL_TRANSITION')) {
        throw new ApiError(409, 'ILLEGAL_TRANSITION', e.message);
      }
      throw e;
    }
    out = { request: byId(db, req.id), lock };
  })();
  return out;
}

/** Ends a request without reopening: WITHDRAWN by its requester, DECLINED by any other member. */
export function closeReopenRequest(
  db: Db,
  a: { entityId: string; requestId: string; actor: Actor; now: number },
): ReopenRequestRow {
  let out!: ReopenRequestRow;
  db.transaction(() => {
    const req = loadOpen(db, a.entityId, a.requestId);
    assertMember(db, a.entityId, a.actor.accountId);
    decide(db, req.id, {
      status: req.requestedByAccount === a.actor.accountId ? 'WITHDRAWN' : 'DECLINED',
      actor: a.actor, now: a.now, separation: null, membersRemoved: null, membersJoined: null,
    });
    out = byId(db, req.id);
  })();
  return out;
}

/** Newest first. */
export function listReopenRequests(db: Db, entityId: string, periodId: string): ReopenRequestRow[] {
  return (db.prepare(
    'SELECT * FROM reopen_request WHERE entity_id = ? AND period_id = ? ORDER BY requested_at DESC, rowid DESC',
  ).all(entityId, periodId) as Record<string, unknown>[]).map(map);
}
