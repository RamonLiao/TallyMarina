import type { Db } from '../../src/store/db.js';
import { setEntityPeriodSettings } from '../../src/store/entityStore.js';
import { activePeriodId, ensurePeriods } from '../../src/period/store.js';
import { ensurePolicySeed } from '../../src/store/policyStore.js';
import { lockPeriod } from '../../src/periodLock/store.js';
import { TEST_NOW } from './auth.js';

/** Period settings, month rows (first month to the test clock's, or to `now`) and the seed policy for a company a test created without `createEntity`. */
export function withPeriods(
  db: Db, entityId: string, o: { first?: string; timezone?: string; fiscalYearStartMonth?: number; now?: number } = {},
): void {
  setEntityPeriodSettings(db, entityId, {
    timezone: o.timezone ?? 'UTC', firstPeriod: o.first ?? '2026-06', fiscalYearStartMonth: o.fiscalYearStartMonth ?? 1,
  });
  ensurePeriods(db, entityId, o.now ?? TEST_NOW);
  ensurePolicySeed(db); // a month is locked under a policy
}

/** Marks one month locked, whatever its turn: a snapshot can only be of a locked month. */
export function markLocked(db: Db, entityId: string, periodId: string): void {
  db.prepare("INSERT OR IGNORE INTO period_lock (entity_id, period_id, status) VALUES (?, ?, 'LOCKED')").run(entityId, periodId);
}

/** Locks every month up to and including `through`, in order: a month can be worked on only once the earlier ones are locked. */
export function lockThrough(db: Db, entityId: string, through: string, now: number = TEST_NOW): void {
  ensurePeriods(db, entityId, now);
  for (let id = activePeriodId(db, entityId, now); id <= through; id = activePeriodId(db, entityId, now)) {
    lockPeriod(db, { entityId, periodId: id, lightsSnapshot: '[]', lockedBy: 'test', now });
  }
}
