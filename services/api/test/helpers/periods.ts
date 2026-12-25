import type { Db } from '../../src/store/db.js';
import { setEntityPeriodSettings } from '../../src/store/entityStore.js';
import { ensurePeriods } from '../../src/period/store.js';

/** Period settings and month rows (first month to today) for a company a test created without `createEntity`. */
export function withPeriods(
  db: Db, entityId: string, o: { first?: string; timezone?: string; fiscalYearStartMonth?: number } = {},
): void {
  setEntityPeriodSettings(db, entityId, {
    timezone: o.timezone ?? 'UTC', firstPeriod: o.first ?? '2026-06', fiscalYearStartMonth: o.fiscalYearStartMonth ?? 1,
  });
  ensurePeriods(db, entityId, Date.now());
}
