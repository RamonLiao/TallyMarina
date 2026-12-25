import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type Db } from '../../src/store/db.js';
import { addMember, removeMember } from '../../src/store/tenancyStore.js';
import { acceptInvitationsForEmail, createInvitation } from '../../src/store/invitationStore.js';
import { getPeriodLock, lockPeriod, reopenPeriod } from '../../src/periodLock/store.js';
import {
  approveReopenRequest, closeReopenRequest, countMembers, createReopenRequest, listReopenRequests,
} from '../../src/periodLock/reopenRequests.js';
import { ApiError, entityNotFound } from '../../src/http/errors.js';
import { withPeriods } from '../helpers/periods.js';

const A = { accountId: 'acc_a', email: 'a@x.test' };
const B = { accountId: 'acc_b', email: 'b@x.test' };
const C = { accountId: 'acc_c', email: 'c@x.test' };
/** Milliseconds after June ended: a month cannot be locked before that. */
const at = (ms: number) => Date.UTC(2026, 6, 1) + ms;
let db: Db;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("INSERT INTO entities (id, display_name) VALUES ('e1', 'E1'), ('e2', 'E2')").run();
  withPeriods(db, 'e1');
  withPeriods(db, 'e2');
  for (const a of [A, B, C]) {
    db.prepare("INSERT INTO account (id, email, created_at) VALUES (?, ?, '2026-01-01T00:00:00.000Z')").run(a.accountId, a.email);
  }
  addMember(db, 'e1', A.accountId, 1);
});

const join = (who = B, entityId = 'e1') => addMember(db, entityId, who.accountId, 1);
/** A join the way it really happens: only an accepted invitation writes the membership log. */
const accept = (who: typeof A, now: number, entityId = 'e1') => {
  createInvitation(db, entityId, who.email, 'seed@x.test', at(now));
  acceptInvitationsForEmail(db, who.accountId, who.email, at(now));
};
const lock = (now = 1000, entityId = 'e1') =>
  lockPeriod(db, { entityId, periodId: '2026-06', lightsSnapshot: '{}', lockedBy: A.email, now: at(now) });
const request = (actor = A, now = 2000, entityId = 'e1') => createReopenRequest(db, {
  entityId, periodId: '2026-06', reasonCode: 'ERROR_CORRECTION', restatementReason: 'misposted lot',
  affectedAmountEstimate: '150000', actor, now: at(now),
});
const approve = (requestId: string, actor = B, now = 3000) => approveReopenRequest(db, { entityId: 'e1', requestId, actor, now: at(now) });
const close = (requestId: string, actor = A, now = 3000) => closeReopenRequest(db, { entityId: 'e1', requestId, actor, now: at(now) });
const period = () => getPeriodLock(db, 'e1', '2026-06');
const stored = () => listReopenRequests(db, 'e1', '2026-06');

function refused(fn: () => unknown): { statusCode: number; code: string; message: string } {
  try { fn(); } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    const { statusCode, code, message } = e as ApiError;
    return { statusCode, code, message };
  }
  throw new Error('expected a refusal');
}

describe('reopen requests', () => {
  // WHY: this is the separation of duties itself — a second person exists, so the requester may not approve.
  it('two members: the requester cannot approve their own request', () => {
    join(); lock();
    const r = request();
    expect(r.id).toMatch(/^ror_[0-9a-f]{16}$/);
    expect(refused(() => approve(r.id, A))).toMatchObject({ statusCode: 409, code: 'REOPEN_NEEDS_OTHER_MEMBER' });
    expect(period()).toMatchObject({ status: 'LOCKED', reopenCount: 0 });
    expect(stored()).toEqual([r]);
    expect(r).toMatchObject({ status: 'OPEN', separation: null, decidedByAccount: null, membersRemovedSinceLock: null });
  });

  // WHY: the audit trail must name both people and say they were different ones.
  it('two members: the other member approves, recorded as SEPARATED', () => {
    join(); lock();
    const r = request();
    const out = approve(r.id);
    expect(out.request).toEqual({
      ...r, status: 'APPROVED', decidedByAccount: B.accountId, decidedBy: B.email, decidedAt: at(3000),
      separation: 'SEPARATED', membersRemovedSinceLock: [], membersJoinedSinceLock: [],
    });
    expect(out.lock).toEqual(period());
    expect(period()).toMatchObject({
      status: 'OPEN', reopenCount: 1, reopenedAt: at(3000), restatementReason: 'misposted lot', reasonCode: 'ERROR_CORRECTION',
      affectedAmountEstimate: '150000', requestedBy: A.email, approvedBy: B.email,
      reopenSeparation: 'SEPARATED', reopenRequestId: r.id,
    });
  });

  // WHY: a one-person company must not be locked out, but the record must not look reviewed.
  it('one member: own approval is recorded as SINGLE_MEMBER', () => {
    lock();
    const out = approve(request().id, A);
    expect(out.request).toMatchObject({ status: 'APPROVED', separation: 'SINGLE_MEMBER', membersRemovedSinceLock: [] });
    expect(out.lock).toMatchObject({ status: 'OPEN', reopenSeparation: 'SINGLE_MEMBER' });
  });

  // WHY: the company is judged as it is at approval time, not at request time.
  it('a member who joins after the request takes away self-approval', () => {
    lock();
    const r = request();
    join();
    expect(refused(() => approve(r.id, A)).code).toBe('REOPEN_NEEDS_OTHER_MEMBER');
    expect(approve(r.id, B).request.separation).toBe('SEPARATED');
  });

  // WHY: an invitee who never logged in cannot approve anything; counting them would lock the company out.
  it('an open invitation does not count as a member', () => {
    createInvitation(db, 'e1', B.email, A.email, 1);
    expect(countMembers(db, 'e1')).toBe(1);
    lock();
    expect(approve(request().id, A).request.separation).toBe('SINGLE_MEMBER');
  });

  // WHY: removing the colleague and then self-approving must leave a visible trace.
  it('a member removed after the lock is listed on a single-member approval', () => {
    join(); lock(1000);
    removeMember(db, 'e1', B.accountId, A.email, at(1000));
    expect(approve(request().id, A).request).toMatchObject({ separation: 'SINGLE_MEMBER', membersRemovedSinceLock: ['b@x.test'] });
    expect(stored()[0]!.membersRemovedSinceLock).toEqual(['b@x.test']);
  });

  // WHY: both the headcount and the departures belong to one company; another company's people must not count.
  it("another company's members and departures do not reach a single-member approval", () => {
    join(A, 'e2'); join(B, 'e2'); join(C, 'e2');
    lock(1000);
    removeMember(db, 'e2', B.accountId, A.email, at(1500));
    expect(approve(request().id, A).request).toMatchObject({ separation: 'SINGLE_MEMBER', membersRemovedSinceLock: [] });
  });

  // WHY: the list is about the current lock only; older departures would accuse the wrong approval.
  it('departures before the current lock are not listed', () => {
    join(); join(C);
    removeMember(db, 'e1', C.accountId, A.email, at(500));
    lock(1000);
    removeMember(db, 'e1', B.accountId, B.email, at(1500)); // leaves under lock 1
    expect(approve(request().id, A).request.membersRemovedSinceLock).toEqual(['b@x.test']);
    lock(4000);
    expect(approve(request(A, 5000).id, A, 6000).request.membersRemovedSinceLock).toEqual([]);
  });

  // WHY: a departed requester does not block the company, and the departure stays visible (once) even when separated.
  it('the requester is removed and another member approves', () => {
    join(); lock(1000);
    const r = request();
    removeMember(db, 'e1', A.accountId, B.email, at(2500));
    join(A);
    removeMember(db, 'e1', A.accountId, B.email, at(2600));
    expect(approve(r.id).request).toMatchObject({ separation: 'SEPARATED', membersRemovedSinceLock: ['a@x.test'] });
  });

  // WHY: signature checks are awaited, so the approver can be removed before the write happens.
  it('an approver who is no longer a member changes nothing', () => {
    join(); lock();
    const r = request();
    removeMember(db, 'e1', B.accountId, A.email, at(2500));
    const gone = entityNotFound('e1');
    const shape = { statusCode: 404, code: gone.code, message: gone.message };
    expect(refused(() => approve(r.id))).toEqual(shape);
    expect(refused(() => close(r.id, B))).toEqual(shape);
    expect(refused(() => request(B))).toEqual(shape);
    expect(stored()).toEqual([r]);
    expect(period()).toMatchObject({ status: 'LOCKED', reopenCount: 0 });
  });

  // WHY: only a locked period can be asked to reopen, and two pending requests would split what gets signed.
  it('create needs a LOCKED period and no other open request', () => {
    expect(refused(() => request())).toMatchObject({ statusCode: 409, code: 'ILLEGAL_TRANSITION' });
    lock();
    request();
    expect(refused(() => request())).toMatchObject({ statusCode: 409, code: 'REOPEN_REQUEST_EXISTS' });
    expect(stored()).toHaveLength(1);
  });

  // WHY: ending a request must not reopen anything, must not claim who left, and must not block the next one.
  it('closing is WITHDRAWN for the requester and DECLINED for anyone else', () => {
    join(); lock();
    const withdrawn = close(request(A, 2000).id, A);
    const declined = close(request(A, 2001).id, B);
    expect(withdrawn).toMatchObject({ status: 'WITHDRAWN', decidedByAccount: A.accountId, decidedBy: A.email, decidedAt: at(3000) });
    expect(declined).toMatchObject({ status: 'DECLINED', decidedByAccount: B.accountId, decidedBy: B.email });
    for (const r of [withdrawn, declined]) expect(r).toMatchObject({ separation: null, membersRemovedSinceLock: null });
    expect(period()).toMatchObject({ status: 'LOCKED', reopenCount: 0 });
    expect(request(A, 2002).status).toBe('OPEN');
  });

  // WHY: a replayed or late decision must not reopen twice or rewrite who decided.
  it('a decided request cannot be approved or closed again', () => {
    join(); lock();
    const approved = request();
    approve(approved.id);
    lock(4000);
    const declined = request(A, 5000);
    close(declined.id, B);
    const before = stored();
    for (const id of [approved.id, declined.id]) {
      expect(refused(() => approve(id))).toMatchObject({ statusCode: 409, code: 'REOPEN_REQUEST_CLOSED' });
      expect(refused(() => close(id))).toMatchObject({ statusCode: 409, code: 'REOPEN_REQUEST_CLOSED' });
    }
    expect(stored()).toEqual(before);
    expect(period()).toMatchObject({ status: 'LOCKED', reopenCount: 1 });
  });

  // WHY: a different answer for another company's id would confirm that the id exists.
  it("another company's request id looks like an unknown id", () => {
    join(A, 'e2'); lock(1000, 'e2'); lock();
    const foreign = request(A, 2000, 'e2');
    const notFound = (id: string) => ({ statusCode: 404, code: 'REOPEN_REQUEST_NOT_FOUND', message: `no reopen request ${id}` });
    for (const id of [foreign.id, 'ror_0000000000000000']) {
      expect(refused(() => approve(id, A))).toEqual(notFound(id));
      expect(refused(() => close(id, A))).toEqual(notFound(id));
    }
    expect(listReopenRequests(db, 'e2', '2026-06')).toEqual([foreign]);
    expect(getPeriodLock(db, 'e2', '2026-06').status).toBe('LOCKED');
  });

  // WHY: a period that is no longer locked must not leave the request marked APPROVED.
  it('approving when the period is already open rolls back', () => {
    join(); lock();
    const r = request();
    reopenPeriod(db, {
      entityId: 'e1', periodId: '2026-06', restatementReason: 'x', reasonCode: 'OTHER', affectedAmountEstimate: null,
      requestedBy: A.email, approvedBy: B.email, separation: 'SEPARATED', reopenRequestId: 'ror_other', now: at(2500),
    });
    expect(refused(() => approve(r.id))).toMatchObject({ statusCode: 409, code: 'ILLEGAL_TRANSITION' });
    expect(stored()).toEqual([r]);
    expect(period().reopenCount).toBe(1);
  });

  // WHY: every reopen keeps its own record; the next one must not overwrite it.
  it('two full cycles are both kept, newest first', () => {
    join(); lock(1000);
    const first = approve(request(A, 2000).id).request;
    lock(4000);
    const second = approve(request(B, 5000).id, A, 6000).request;
    expect(stored()).toEqual([second, first]);
    expect(period()).toMatchObject({ reopenCount: 2, reopenRequestId: second.id });
  });
});

describe('who joined after the lock', () => {
  const joinedOn = (requester = A, approver = B, approvedAt = 3000) =>
    approve(request(requester).id, approver, approvedAt).request.membersJoinedSinceLock;

  // WHY: a second account invited after the lock makes a self-approved reopen look reviewed.
  it('an approver who joined after the lock is named', () => {
    lock(); accept(B, 1500);
    const out = approve(request().id).request;
    expect(out).toMatchObject({ separation: 'SEPARATED', membersJoinedSinceLock: ['b@x.test'] });
    expect(stored()[0]!.membersJoinedSinceLock).toEqual(['b@x.test']);
  });

  // WHY: the second account may just as well be the one asking.
  it('a requester who joined after the lock is named', () => {
    lock(); accept(B, 1500);
    expect(joinedOn(B, A)).toEqual(['b@x.test']);
  });

  // WHY: leaving before the approval deletes the membership row; only the log still knows.
  it('a requester who joined and left before the approval is named', () => {
    lock(); accept(B, 1500);
    const r = request(B);
    removeMember(db, 'e1', B.accountId, A.email, at(2500));
    expect(approve(r.id, A).request).toMatchObject({
      membersJoinedSinceLock: ['b@x.test'], membersRemovedSinceLock: ['b@x.test'],
    });
  });

  it("a join in the lock's own millisecond counts", () => {
    lock(1000); accept(B, 1000);
    expect(joinedOn()).toEqual(['b@x.test']);
  });

  it('someone who left and came back is named once', () => {
    join(); lock(1000);
    removeMember(db, 'e1', B.accountId, A.email, at(1200));
    accept(B, 1300);
    removeMember(db, 'e1', B.accountId, A.email, at(1400));
    accept(B, 1500);
    expect(joinedOn()).toEqual(['b@x.test']);
  });

  it('members from before the lock are not named', () => {
    accept(B, 500); lock(1000);
    expect(joinedOn()).toEqual([]);
  });

  // WHY: only the two people who made this decision are disclosed.
  it('a newcomer who took no part is not named', () => {
    join(); lock(); accept(C, 1500);
    expect(joinedOn()).toEqual([]);
  });

  it('a join in another company is not named', () => {
    join(); lock(); accept(B, 1500, 'e2');
    expect(joinedOn()).toEqual([]);
  });

  it('a join under an earlier lock is not named', () => {
    lock(1000); accept(B, 1500);
    expect(joinedOn()).toEqual(['b@x.test']);
    lock(4000);
    expect(joinedOn(A, B, 6000)).toEqual([]);
  });

  // WHY: null means nobody checked; it must not read as "checked, nobody".
  it('OPEN, WITHDRAWN and DECLINED requests record nothing', () => {
    lock(); accept(B, 1500);
    const open = request(A, 2000);
    expect(open.membersJoinedSinceLock).toBeNull();
    expect(close(open.id, A).membersJoinedSinceLock).toBeNull();
    expect(close(request(A, 2001).id, B).membersJoinedSinceLock).toBeNull();
  });
});
