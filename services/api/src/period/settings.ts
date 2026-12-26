// A company's period settings (design 1c §6): what they may be, and changing them while nothing depends on them yet.
import type { Db } from '../store/db.js';
import { ApiError } from '../http/errors.js';
import { isMisplacedOpeningLot, openingLotNotInFirstPeriod } from '../http/ingestEvent.js';
import { setEntityPeriodSettings } from '../store/entityStore.js';
import { listEvents } from '../store/eventStore.js';
import { undecideReconDispositions } from '../store/reconBreakStore.js';
import { hasPostings } from './active.js';
import { canonicalTimeZone, isMonthId, isTimeZone, localDate } from './calendar.js';
import { ensurePeriods, getPeriodSettings, listPeriodRows, type PeriodSettings } from './store.js';

export const DEFAULT_SETTINGS = { timezone: 'Asia/Taipei', fiscalYearStartMonth: 1 };
/** Every month from the first to the current one is a row, so there has to be an end to it: no digital asset is older. */
const EARLIEST_MONTH = '2009-01';

export type GivenSettings = { [K in keyof PeriodSettings]?: unknown };

const refuse = (field: keyof PeriodSettings, message: string): ApiError => new ApiError(400, 'VALIDATION', message, field);

/**
 * What was asked for, over `base` for what was left out. A value that is no setting is 400 and names the field.
 * With no first month on either side it is the current one, on the company's own clock.
 */
export function parsePeriodSettings(
  given: GivenSettings, base: Omit<PeriodSettings, 'firstPeriod'> & { firstPeriod?: string }, now: number,
): PeriodSettings {
  const { timezone: named = base.timezone, fiscalYearStartMonth = base.fiscalYearStartMonth } = given;
  if (!isTimeZone(named)) throw refuse('timezone', 'timezone must be an IANA name such as Asia/Taipei');
  const timezone = canonicalTimeZone(named);
  const current = localDate(now, timezone).slice(0, 7);
  const { firstPeriod = base.firstPeriod ?? current } = given;
  if (!isMonthId(firstPeriod)) throw refuse('firstPeriod', 'the first month must be written YYYY-MM');
  if (firstPeriod < EARLIEST_MONTH) throw refuse('firstPeriod', `the first month cannot be before ${EARLIEST_MONTH}`);
  if (firstPeriod > current) throw refuse('firstPeriod', `the first month ${firstPeriod} has not started: it is ${current} in ${timezone}`);
  if (typeof fiscalYearStartMonth !== 'number' || !Number.isInteger(fiscalYearStartMonth) || fiscalYearStartMonth < 1 || fiscalYearStartMonth > 12) {
    throw refuse('fiscalYearStartMonth', 'the fiscal year must start in a month from 1 to 12');
  }
  return { timezone, firstPeriod, fiscalYearStartMonth };
}

/**
 * Whether the settings can still change: nothing is posted, and no month was ever locked. A month that was reopened has
 * its lock's record, and maybe a snapshot, that name it; they must not be left pointing at a month that is gone.
 */
export function settingsEditable(db: Db, entityId: string): boolean {
  return !hasPostings(db, entityId)
    && db.prepare('SELECT 1 FROM period_lock WHERE entity_id = ? LIMIT 1').get(entityId) === undefined;
}

/** The months go by the new settings, and everything that names a month goes with them; or nothing changes at all. */
export function changePeriodSettings(db: Db, entityId: string, given: GivenSettings, actor: string, now: number): void {
  db.transaction(() => {
    if (!settingsEditable(db, entityId)) {
      throw new ApiError(409, 'PERIOD_SETTINGS_FIXED', 'the period settings are fixed once anything is posted, revalued or locked');
    }
    const before = getPeriodSettings(db, entityId);
    const after = parsePeriodSettings(given, before, now);
    if ((Object.keys(after) as (keyof PeriodSettings)[]).every((k) => after[k] === before[k])) return;

    const spans = () => new Map(listPeriodRows(db, entityId).map((p) => [p.periodId, `${p.startAt} ${p.endAt}`]));
    ensurePeriods(db, entityId, now);
    const had = spans();
    setEntityPeriodSettings(db, entityId, after);
    db.prepare('DELETE FROM accounting_period WHERE entity_id = ?').run(entityId);
    ensurePeriods(db, entityId, now);
    const has = spans();

    redateEvents(db, entityId, before, after, has);
    // A proposal is about one event and is filed under that event's month.
    db.prepare(
      `UPDATE triage_proposal SET period_id = (SELECT e.period_id FROM events e WHERE e.id = triage_proposal.event_id)
       WHERE entity_id = ?`,
    ).run(entityId);
    // A difference was explained for the time its month covered.
    for (const [periodId, span] of had) {
      if (has.get(periodId) !== span) undecideReconDispositions(db, entityId, periodId, 'ALL', { by: actor, at: now, note: 'period settings changed' });
    }
    db.prepare('INSERT INTO period_settings_log (entity_id, before, after, actor, at) VALUES (?, ?, ?, ?, ?)')
      .run(entityId, JSON.stringify(before), JSON.stringify(after), actor, new Date(now).toISOString());
  })();
}

/** Puts every stored event in the month its own time falls in now; throws when one has none there, or not the one it needs. */
function redateEvents(db: Db, entityId: string, before: PeriodSettings, after: PeriodSettings, months: ReadonlyMap<string, unknown>): void {
  const events = listEvents(db, entityId).map((ev) => {
    const { eventTime } = JSON.parse(ev.rawJson) as { eventTime: string };
    return { ...ev, was: ev.periodId, periodId: localDate(eventTime, after.timezone).slice(0, 7) };
  }).sort((a, b) => a.periodId.localeCompare(b.periodId));
  const earliest = events[0]?.periodId;
  if (earliest !== undefined && earliest < after.firstPeriod && after.firstPeriod !== before.firstPeriod) {
    throw refuse('firstPeriod', `the first month cannot be after ${earliest}, the month of the earliest stored transaction`);
  }
  const homeless = events.find((ev) => !months.has(ev.periodId));
  if (homeless) {
    throw new ApiError(409, 'PERIOD_NOT_FOUND',
      `a stored transaction would fall in ${homeless.periodId}, outside this company's months, which run from ${after.firstPeriod} to the current month`);
  }
  const misplaced = events.find((ev) => isMisplacedOpeningLot(db, ev));
  if (misplaced) throw openingLotNotInFirstPeriod(db, entityId, misplaced.periodId);
  const move = db.prepare('UPDATE events SET period_id = ? WHERE id = ?');
  for (const ev of events) if (ev.periodId !== ev.was) move.run(ev.periodId, ev.id);
}
