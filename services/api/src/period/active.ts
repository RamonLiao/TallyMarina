// One month is worked on at a time (design 1c §4): the earliest that is not locked takes the postings, revaluations and
// the lock. Every function here is called inside the transaction of the write it guards, so that nothing can change
// between the check and the write.
import type { Db } from '../store/db.js';
import { ApiError } from '../http/errors.js';
import { nextMonth } from './calendar.js';
import { activePeriodId, requirePeriod } from './store.js';

/** Posting, revaluation and lock are for the active month only. */
export function assertActivePeriod(db: Db, entityId: string, periodId: string, now: number): void {
  if (db.prepare("SELECT 1 FROM period_lock WHERE entity_id = ? AND period_id = ? AND status = 'LOCKED'").get(entityId, periodId)) {
    throw new ApiError(409, 'PERIOD_LOCKED', `period ${periodId} is locked; reopen it first`);
  }
  const active = activePeriodId(db, entityId, now);
  if (periodId !== active) {
    throw new ApiError(409, 'PERIOD_NOT_ACTIVE', `lock ${active} first: ${periodId} can be posted, revalued and locked only after it`);
  }
}

/** A month can be locked only once it is over in the company's timezone, so the current month is always open. */
export function assertPeriodEnded(db: Db, entityId: string, periodId: string, now: number): void {
  const { endDate, endAt } = requirePeriod(db, entityId, periodId);
  if (now < Date.parse(endAt)) {
    throw new ApiError(409, 'PERIOD_NOT_ENDED', `period ${periodId} runs to the end of ${endDate}; it can be locked after that`);
  }
}

/** Whether the company, or one of its months, has any journal entry, lot movement or revaluation run. */
export function hasPostings(db: Db, entityId: string, periodId?: string): boolean {
  return ['journal_entries', 'lot_movement', 'revaluation_run'].some((table) => periodId === undefined
    ? db.prepare(`SELECT 1 FROM ${table} WHERE entity_id = ? LIMIT 1`).get(entityId) !== undefined
    : db.prepare(`SELECT 1 FROM ${table} WHERE entity_id = ? AND period_id = ? LIMIT 1`).get(entityId, periodId) !== undefined);
}

/** A locked month opens again only while it is the one right before the active month and nothing is posted there yet. */
export function assertReopenable(db: Db, entityId: string, periodId: string, now: number): void {
  const active = activePeriodId(db, entityId, now);
  if (nextMonth(periodId) !== active) {
    throw new ApiError(409, 'LATER_PERIOD_POSTED', `period ${periodId} cannot be reopened: only the month right before ${active} can`);
  }
  if (hasPostings(db, entityId, active)) {
    throw new ApiError(409, 'LATER_PERIOD_POSTED', `period ${periodId} cannot be reopened: ${active} already has postings`);
  }
}
