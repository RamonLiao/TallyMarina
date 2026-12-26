import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type Db } from '../src/store/db.js';
import { ingestEvent, PeriodLockedError } from '../src/http/ingestEvent.js';
import { lockPeriod } from '../src/periodLock/store.js';
import { listPeriodRows } from '../src/period/store.js';
import { seedEntity } from './helpers.js';
import { withPeriods } from './helpers/periods.js';

const ENTITY_ID = 'acme-demo';

let db: Db;
beforeEach(() => {
  db = openDb(':memory:');
  seedEntity(db, ENTITY_ID);
  withPeriods(db, ENTITY_ID, { first: '2026-05' });
});

// WHY: this is the literal cross-month demo script — lock May, prove a May-dated
// ingest is rejected (409-equivalent PERIOD_LOCKED_FOR_DATE) while a June-dated
// ingest still succeeds (201-equivalent). If this regresses, the headline demo
// story is broken even though the underlying gate/period-attribution units pass.
describe('cross-month cutoff-reject demo script', () => {
  it('locks May, rejects a May-dated ingest, and still accepts a June-dated ingest', () => {
    const q1 = ingestEvent(db, ENTITY_ID, JSON.stringify({ eventTime: '2026-05-01T00:00:00Z' }), Date.now());
    expect(q1.periodId).toBe('2026-05');

    const q2 = ingestEvent(db, ENTITY_ID, JSON.stringify({ eventTime: '2026-06-01T00:00:00Z' }), Date.now());
    expect(q2.periodId).toBe('2026-06');

    const periods = listPeriodRows(db, ENTITY_ID).map((p) => p.periodId);
    expect(periods).toContain('2026-05');
    expect(periods).toContain('2026-06');

    lockPeriod(db, { entityId: ENTITY_ID, periodId: '2026-05', lightsSnapshot: '{}', lockedBy: 'tester', now: Date.now() });

    let err: unknown;
    try {
      ingestEvent(db, ENTITY_ID, JSON.stringify({ eventTime: '2026-05-15T00:00:00Z' }), Date.now());
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PeriodLockedError);
    expect((err as PeriodLockedError).periodId).toBe('2026-05');

    const q2Again = ingestEvent(db, ENTITY_ID, JSON.stringify({ eventTime: '2026-06-15T00:00:00Z' }), Date.now());
    expect(q2Again.periodId).toBe('2026-06');
  });
});
