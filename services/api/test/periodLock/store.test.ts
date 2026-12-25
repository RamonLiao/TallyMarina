import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type Db } from '../../src/store/db.js';
import { getPeriodLock, lockPeriod, reopenPeriod } from '../../src/periodLock/store.js';
import { withPeriods } from '../helpers/periods.js';

const JULY = Date.UTC(2026, 6, 1); // June is over
let db: Db;
beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("INSERT INTO entities (id, display_name, chain_object_id, cap_object_id, original_package_id) VALUES ('e1','E1','0x1','0x2','0x3')").run();
  withPeriods(db, 'e1');
});

it('absent period defaults to OPEN with reopenCount 0', () => {
  const r = getPeriodLock(db, 'e1', '2026-06');
  expect(r.status).toBe('OPEN');
  expect(r.reopenCount).toBe(0);
  expect(r.reopenSeparation).toBeNull();
  expect(r.reopenRequestId).toBeNull();
});

it('lock persists status + immutable lights snapshot', () => {
  const r = lockPeriod(db, { entityId: 'e1', periodId: '2026-06', lightsSnapshot: '{"je":"green"}', lockedBy: 'demo-controller', now: JULY + 1000 });
  expect(r.status).toBe('LOCKED');
  expect(r.lockedAt).toBe(JULY + 1000);
  expect(r.lightsSnapshot).toBe('{"je":"green"}');
});

// WHY: locking an already-LOCKED period is an illegal transition; the CAS guard
// must reject it rather than silently overwrite the lock evidence.
it('lock on already-LOCKED throws ILLEGAL_TRANSITION', () => {
  lockPeriod(db, { entityId: 'e1', periodId: '2026-06', lightsSnapshot: '{}', lockedBy: 'x', now: JULY + 1 });
  expect(() => lockPeriod(db, { entityId: 'e1', periodId: '2026-06', lightsSnapshot: '{}', lockedBy: 'x', now: JULY + 2 })).toThrow(/ILLEGAL_TRANSITION/);
});

it('reopen flips to OPEN, bumps count, records restatement fields', () => {
  lockPeriod(db, { entityId: 'e1', periodId: '2026-06', lightsSnapshot: '{}', lockedBy: 'x', now: JULY + 1 });
  const r = reopenPeriod(db, { entityId: 'e1', periodId: '2026-06', restatementReason: 'fix fx', reasonCode: 'ERROR_CORRECTION', affectedAmountEstimate: '500', requestedBy: 'demo-controller', approvedBy: 'demo-controller', separation: 'SINGLE_MEMBER', reopenRequestId: 'ror_1', now: JULY + 2 });
  expect(r.status).toBe('OPEN');
  expect(r.reopenCount).toBe(1);
  expect(r.reasonCode).toBe('ERROR_CORRECTION');
  expect(r.reopenSeparation).toBe('SINGLE_MEMBER');
  expect(r.reopenRequestId).toBe('ror_1');
});

it('reopen on OPEN throws ILLEGAL_TRANSITION', () => {
  expect(() => reopenPeriod(db, { entityId: 'e1', periodId: '2026-06', restatementReason: 'x', reasonCode: 'OTHER', affectedAmountEstimate: null, requestedBy: 'a', approvedBy: 'b', separation: 'SEPARATED', reopenRequestId: 'ror_2', now: 1 })).toThrow(/ILLEGAL_TRANSITION/);
});

// WHY: period_lock has no foreign key to the period table, so a lock on a month that does not exist would just sit there.
it('refuses to lock a month the company does not have', () => {
  for (const periodId of ['2026-05', '2026-13']) {
    expect(() => lockPeriod(db, { entityId: 'e1', periodId, lightsSnapshot: '{}', lockedBy: 'x', now: 1 })).toThrow(/no period/);
  }
  expect(db.prepare('SELECT COUNT(*) AS n FROM period_lock').get()).toEqual({ n: 0 });
});
