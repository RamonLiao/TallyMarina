import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type Db } from '../../src/store/db.js';
import { insertEntity, setEntityPeriodSettings } from '../../src/store/entityStore.js';
import { createEntity } from '../../src/store/tenancyStore.js';
import { lockPeriod, reopenPeriod } from '../../src/periodLock/store.js';
import {
  getPeriodSettings, ensurePeriods, listPeriodRows, requirePeriod, periodOfInstant, activePeriodId,
} from '../../src/period/store.js';
import { ApiError } from '../../src/http/errors.js';

const at = (s: string) => Date.parse(s);
const NOW = at('2026-08-15T00:00:00Z');
let db: Db;

function company(id: string, firstPeriod: string, timezone = 'Asia/Taipei'): void {
  insertEntity(db, { id, displayName: id, chainObjectId: null, originalPackageId: null });
  setEntityPeriodSettings(db, id, { timezone, firstPeriod, fiscalYearStartMonth: 1 });
}
const ids = (entityId: string) => listPeriodRows(db, entityId).map((r) => r.periodId);
const lock = (entityId: string, periodId: string) =>
  lockPeriod(db, { entityId, periodId, lightsSnapshot: '{}', lockedBy: 'a@x.test', now: NOW });
const thrown = (f: () => unknown): [number, string] => {
  try { f(); } catch (e) {
    if (e instanceof ApiError) return [e.statusCode, e.code];
    throw e;
  }
  throw new Error('did not throw');
};

beforeEach(() => {
  db = openDb(':memory:');
  company('a', '2026-05');
});

describe('getPeriodSettings', () => {
  it('reads what was stored', () => {
    expect(getPeriodSettings(db, 'a')).toEqual({ timezone: 'Asia/Taipei', firstPeriod: '2026-05', fiscalYearStartMonth: 1 });
  });

  it('throws for a company with no first month rather than guessing one', () => {
    insertEntity(db, { id: 'bare', displayName: 'bare', chainObjectId: null, originalPackageId: null });
    expect(() => getPeriodSettings(db, 'bare')).toThrow(/PERIOD_SETTINGS_MISSING/);
    expect(() => ensurePeriods(db, 'bare', NOW)).toThrow(/PERIOD_SETTINGS_MISSING/);
  });
});

describe('ensurePeriods', () => {
  it('runs without a gap from the first month to the current local month', () => {
    ensurePeriods(db, 'a', NOW);
    expect(ids('a')).toEqual(['2026-05', '2026-06', '2026-07', '2026-08']);
    expect(listPeriodRows(db, 'a')[1]).toEqual({
      entityId: 'a', periodId: '2026-06', startDate: '2026-06-01', endDate: '2026-06-30',
      startAt: '2026-05-31T16:00:00.000Z', endAt: '2026-06-30T16:00:00.000Z',
    });
  });

  it('changes nothing the second time', () => {
    ensurePeriods(db, 'a', NOW);
    const before = listPeriodRows(db, 'a');
    const changes = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    const n = changes();
    ensurePeriods(db, 'a', NOW);
    expect(changes()).toBe(n);
    expect(listPeriodRows(db, 'a')).toEqual(before);
  });

  it('adds only the new month when the month turns', () => {
    ensurePeriods(db, 'a', NOW);
    ensurePeriods(db, 'a', at('2026-09-02T00:00:00Z'));
    expect(ids('a')).toEqual(['2026-05', '2026-06', '2026-07', '2026-08', '2026-09']);
  });

  it('takes the current month from the company clock, not UTC', () => {
    company('tw', '2026-06');
    company('utc', '2026-06', 'UTC');
    const now = at('2026-06-30T16:00:00Z');
    ensurePeriods(db, 'tw', now);
    ensurePeriods(db, 'utc', now);
    expect(ids('tw')).toEqual(['2026-06', '2026-07']);
    expect(ids('utc')).toEqual(['2026-06']);
  });
});

describe('requirePeriod', () => {
  beforeEach(() => {
    ensurePeriods(db, 'a', NOW);
    company('b', '2026-01');
    ensurePeriods(db, 'b', NOW);
  });

  it('returns the row', () => {
    expect(requirePeriod(db, 'a', '2026-06').startDate).toBe('2026-06-01');
  });

  it.each([[undefined], [null], [''], [202606], [['2026-06']]])('400 for %j', (v) => {
    expect(thrown(() => requirePeriod(db, 'a', v))).toEqual([400, 'PERIOD_ID_REQUIRED']);
  });

  it.each([['2026-09'], ['2026-13'], ['2026-Q2'], ['nope']])('404 for unknown month %s', (v) => {
    expect(thrown(() => requirePeriod(db, 'a', v))).toEqual([404, 'PERIOD_NOT_FOUND']);
  });

  it("404 for a month only another company has", () => {
    expect(requirePeriod(db, 'b', '2026-02').entityId).toBe('b');
    expect(thrown(() => requirePeriod(db, 'a', '2026-02'))).toEqual([404, 'PERIOD_NOT_FOUND']);
  });
});

describe('periodOfInstant', () => {
  it('files an instant by the company clock, creating rows up to now', () => {
    expect(periodOfInstant(db, 'a', '2026-06-30T15:59:59.999Z', NOW)?.periodId).toBe('2026-06');
    expect(periodOfInstant(db, 'a', '2026-06-30T16:00:00Z', NOW)?.periodId).toBe('2026-07');
    expect(periodOfInstant(db, 'a', '2026-06-30T23:00:00+08:00', NOW)?.periodId).toBe('2026-06');
  });

  it('is null before the first month and after the current one', () => {
    expect(periodOfInstant(db, 'a', '2026-04-30T15:59:59.999Z', NOW)).toBeNull();
    expect(periodOfInstant(db, 'a', '2026-08-31T16:00:00Z', NOW)).toBeNull();
  });

  it('is null for a later month even if a row for it already exists', () => {
    ensurePeriods(db, 'a', at('2026-09-15T00:00:00Z'));
    expect(periodOfInstant(db, 'a', '2026-09-10T00:00:00Z', NOW)).toBeNull();
  });

  it('refuses a time with no offset', () => {
    expect(() => periodOfInstant(db, 'a', '2026-06-15T00:00:00', NOW)).toThrow(/INVALID_INSTANT/);
  });
});

describe('activePeriodId', () => {
  it('is the earliest month that is not locked', () => {
    expect(activePeriodId(db, 'a', NOW)).toBe('2026-05');
    lock('a', '2026-05');
    expect(activePeriodId(db, 'a', NOW)).toBe('2026-06');
    expect(thrown(() => lock('a', '2026-07'))).toEqual([409, 'PERIOD_NOT_ACTIVE']); // nothing moves it past June
    expect(activePeriodId(db, 'a', NOW)).toBe('2026-06');
  });

  it('goes back to a reopened month', () => {
    ensurePeriods(db, 'a', NOW);
    lock('a', '2026-05');
    reopenPeriod(db, {
      entityId: 'a', periodId: '2026-05', restatementReason: 'r', reasonCode: 'ERROR_CORRECTION',
      affectedAmountEstimate: null, requestedBy: 'a@x.test', approvedBy: 'b@x.test',
      separation: 'SEPARATED', reopenRequestId: 'rq', now: NOW,
    });
    expect(activePeriodId(db, 'a', NOW)).toBe('2026-05');
  });

  it("ignores another company's locks", () => {
    company('b', '2026-05');
    ensurePeriods(db, 'b', NOW);
    lock('b', '2026-05');
    expect(activePeriodId(db, 'a', NOW)).toBe('2026-05');
  });
});

describe('createEntity', () => {
  const creator = { accountId: 'acct', email: 'a@x.test' };
  const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  beforeEach(() => {
    db.prepare("INSERT INTO account (id, email, created_at) VALUES ('acct', 'a@x.test', '2026-01-01')").run();
  });

  it('writes the default settings and the month of creation in the company timezone', () => {
    const e = createEntity(db, 'New Co', creator, at('2026-06-30T16:00:00Z'));
    expect(getPeriodSettings(db, e.id)).toEqual({ timezone: 'Asia/Taipei', firstPeriod: '2026-07', fiscalYearStartMonth: 1 });
    expect(ids(e.id)).toEqual(['2026-07']);
  });

  it('creates nothing if the period rows cannot be written', () => {
    db.exec("CREATE TRIGGER no_periods BEFORE INSERT ON accounting_period BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const before = count('entities');
    expect(() => createEntity(db, 'New Co', creator, NOW)).toThrow(/boom/);
    expect(count('entities')).toBe(before);
    expect(count('membership')).toBe(0);
  });
});
