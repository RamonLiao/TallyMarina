// Accounting periods as rows (design 1c §5). `accounting_period` is the only authority on which periods a
// company has: nothing falls back to a default period.
import type { Db } from '../store/db.js';
import { ApiError } from '../http/errors.js';
import { isDate, isMonthId, localDate, monthBounds, nextMonth } from './calendar.js';

export interface PeriodRow {
  entityId: string; periodId: string;
  startDate: string; endDate: string; startAt: string; endAt: string;
}

export interface PeriodSettings { timezone: string; firstPeriod: string; fiscalYearStartMonth: number }

const COLUMNS = `entity_id AS entityId, period_id AS periodId, start_date AS startDate, end_date AS endDate,
  start_at AS startAt, end_at AS endAt`;

export function getPeriodSettings(db: Db, entityId: string): PeriodSettings {
  const r = db.prepare(
    `SELECT timezone, first_period AS firstPeriod, fiscal_year_start_month AS fiscalYearStartMonth
     FROM entities WHERE id = ?`,
  ).get(entityId) as (Omit<PeriodSettings, 'firstPeriod'> & { firstPeriod: string | null }) | undefined;
  if (!r || r.firstPeriod === null) throw new Error(`PERIOD_SETTINGS_MISSING: entity ${entityId}`);
  return { ...r, firstPeriod: r.firstPeriod };
}

const currentMonth = (now: number, timezone: string): string => localDate(now, timezone).slice(0, 7);

/** Fills in every month from the company's first to the current local one. Existing rows are left alone. */
export function ensurePeriods(db: Db, entityId: string, now: number): void {
  db.transaction(() => {
    const { timezone, firstPeriod } = getPeriodSettings(db, entityId);
    const last = currentMonth(now, timezone);
    const have = new Set(listPeriodRows(db, entityId).map((r) => r.periodId));
    const insert = db.prepare(
      `INSERT INTO accounting_period (entity_id, period_id, start_date, end_date, start_at, end_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (let id = firstPeriod; id <= last; id = nextMonth(id)) {
      if (have.has(id)) continue;
      const b = monthBounds(id, timezone);
      insert.run(entityId, id, b.startDate, b.endDate, b.startAt, b.endAt);
    }
  })();
}

export function listPeriodRows(db: Db, entityId: string): PeriodRow[] {
  return db.prepare(`SELECT ${COLUMNS} FROM accounting_period WHERE entity_id = ? ORDER BY period_id`)
    .all(entityId) as PeriodRow[];
}

/**
 * The company's row for a period id taken from a request: 400 when none was given, 404 when it is not one of
 * this company's months. It reads only what is there; `ensurePeriods` is what creates a new month.
 */
export function requirePeriod(db: Db, entityId: string, periodId: unknown): PeriodRow {
  if (typeof periodId !== 'string' || periodId === '') {
    throw new ApiError(400, 'PERIOD_ID_REQUIRED', 'periodId is required');
  }
  const row = db.prepare(`SELECT ${COLUMNS} FROM accounting_period WHERE entity_id = ? AND period_id = ?`)
    .get(entityId, periodId) as PeriodRow | undefined;
  if (!row) throw new ApiError(404, 'PERIOD_NOT_FOUND', `no period ${periodId}`);
  return row;
}

/**
 * The months a report covers, both ends included, from what a request asked for. The company's own months are the
 * limit: a start before the first one counts from the first one, but the end has to be there.
 */
export function requireRange(db: Db, entityId: string, from: unknown, to: unknown): { from: string; to: string } {
  if ([from, to].some((v) => typeof v !== 'string' || v === '')) {
    throw new ApiError(400, 'PERIOD_ID_REQUIRED', 'from and to are required');
  }
  const last = requirePeriod(db, entityId, to).periodId;
  const { firstPeriod } = getPeriodSettings(db, entityId);
  const start = requirePeriod(db, entityId, isMonthId(from) && from < firstPeriod ? firstPeriod : from).periodId;
  if (start > last) throw new ApiError(400, 'VALIDATION', `from ${start} is after to ${last}`);
  return { from: start, to: last };
}

/** Whether any month from `from` to `to` is not locked, so that its figures can still change. */
export function hasOpenMonth(db: Db, entityId: string, from: string, to: string): boolean {
  return db.prepare(
    `SELECT 1 FROM accounting_period p
     LEFT JOIN period_lock l ON l.entity_id = p.entity_id AND l.period_id = p.period_id AND l.status = 'LOCKED'
     WHERE p.entity_id = ? AND p.period_id BETWEEN ? AND ? AND l.period_id IS NULL LIMIT 1`,
  ).get(entityId, from, to) !== undefined;
}

/** The company's month holding a local date ('YYYY-MM-DD'), or null when it has none or the date does not exist. */
export function periodHoldingDate(db: Db, entityId: string, date: string): PeriodRow | null {
  if (!isDate(date)) return null;
  return (db.prepare(`SELECT ${COLUMNS} FROM accounting_period WHERE entity_id = ? AND ? BETWEEN start_date AND end_date`)
    .get(entityId, date) as PeriodRow | undefined) ?? null;
}

/** The month an instant falls in, or null before the company's first month and after its current one. */
export function periodOfInstant(db: Db, entityId: string, iso: string, now: number): PeriodRow | null {
  const { timezone, firstPeriod } = getPeriodSettings(db, entityId);
  const id = localDate(iso, timezone).slice(0, 7);
  if (id < firstPeriod || id > currentMonth(now, timezone)) return null;
  ensurePeriods(db, entityId, now);
  return requirePeriod(db, entityId, id);
}

/** The one month that can be posted to, revalued and locked: the earliest that is not locked. */
export function activePeriodId(db: Db, entityId: string, now: number): string {
  ensurePeriods(db, entityId, now);
  const r = db.prepare(
    `SELECT p.period_id AS id FROM accounting_period p
     LEFT JOIN period_lock l ON l.entity_id = p.entity_id AND l.period_id = p.period_id AND l.status = 'LOCKED'
     WHERE p.entity_id = ? AND l.period_id IS NULL ORDER BY p.period_id LIMIT 1`,
  ).get(entityId) as { id: string } | undefined;
  // Unreachable while every lock goes through `lockPeriod`: it refuses a month that has not ended, so the current one is open.
  if (!r) throw new Error(`NO_ACTIVE_PERIOD: entity ${entityId}`);
  return r.id;
}
