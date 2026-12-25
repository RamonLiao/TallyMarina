import type { Db } from '../../src/store/db.js';
import { setEntityPeriodSettings } from '../../src/store/entityStore.js';
import { activePeriodId, ensurePeriods } from '../../src/period/store.js';
import { lockPeriod } from '../../src/periodLock/store.js';

/** Period settings and month rows (first month to today) for a company a test created without `createEntity`. */
export function withPeriods(
  db: Db, entityId: string, o: { first?: string; timezone?: string; fiscalYearStartMonth?: number } = {},
): void {
  setEntityPeriodSettings(db, entityId, {
    timezone: o.timezone ?? 'UTC', firstPeriod: o.first ?? '2026-06', fiscalYearStartMonth: o.fiscalYearStartMonth ?? 1,
  });
  ensurePeriods(db, entityId, Date.now());
}

/** Locks every month up to and including `through`, in order: a month can be worked on only once the earlier ones are locked. */
export function lockThrough(db: Db, entityId: string, through: string): void {
  const now = Date.now();
  ensurePeriods(db, entityId, now);
  for (let id = activePeriodId(db, entityId, now); id <= through; id = activePeriodId(db, entityId, now)) {
    lockPeriod(db, { entityId, periodId: id, lightsSnapshot: '[]', lockedBy: 'test', now });
  }
}
