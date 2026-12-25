import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type Db } from '../src/store/db.js';
import { ingestEvent, PeriodLockedError } from '../src/http/ingestEvent.js';
import { lockPeriod } from '../src/periodLock/store.js';
import { listPeriods } from '../src/store/periodQuery.js';
import { seedEntity } from './helpers.js';
import { withPeriods } from './helpers/periods.js';

const ENTITY_ID = 'acme-monkey';

let db: Db;
beforeEach(() => {
  db = openDb(':memory:');
  seedEntity(db, ENTITY_ID);
  withPeriods(db, ENTITY_ID, { first: '2016-01' });
});

describe('period attribution — monkey (adversarial)', () => {
  const monthOf = (eventTime: unknown, now = Date.now()): string =>
    ingestEvent(db, ENTITY_ID, JSON.stringify({ eventTime }), now).periodId;

  it('boundary instants ±1ms around a month edge never mis-bin', () => {
    expect(monthOf('2026-03-31T23:59:59.999Z')).toBe('2026-03');
    expect(monthOf('2026-04-01T00:00:00.000Z')).toBe('2026-04');
  });

  it('leap day and year-end bin correctly', () => {
    const in2028 = Date.parse('2028-03-01T00:00:00Z');
    expect(monthOf('2028-02-29T12:00:00Z', in2028)).toBe('2028-02');
    expect(monthOf('2026-12-31T23:59:59Z', in2028)).toBe('2026-12');
  });

  it('garbage / empty eventTime → INVALID_EVENT_TIME, never a null/silent bin', () => {
    for (const bad of ['', 'garbage', 'NaN', '2026-13-40T99:99Z']) {
      expect(() => monthOf(bad)).toThrow(/^INVALID_EVENT_TIME/);
    }
  });

  it('non-string eventTime (null, undefined, numeric) → INVALID_EVENT_TIME throws', () => {
    expect(() => monthOf(null)).toThrow(/^INVALID_EVENT_TIME/);
    expect(() => monthOf(undefined)).toThrow(/^INVALID_EVENT_TIME/);
    expect(() => monthOf(0)).toThrow(/^INVALID_EVENT_TIME/);
  });

  // A valid date, but no month of the company holds it: refused, never binned into a month that does not exist.
  it('far-future instant is refused by name, not misbinned', () => {
    expect(() => monthOf('9999-01-01T00:00:00Z')).toThrow(/9999-01 is not one of this company's months/);
  });

  it('timezone-offset ISO string is binned by its UTC instant, not its local wall-clock date', () => {
    // 2026-03-31T23:00 in UTC-2 == 2026-04-01T01:00Z — must fall in April for a UTC company, not March,
    // even though the string's local calendar date reads "March 31".
    expect(monthOf('2026-03-31T23:00:00-02:00')).toBe('2026-04');
    // Symmetric case: a positive offset can pull an early-April instant back into March.
    expect(monthOf('2026-04-01T00:30:00+02:00')).toBe('2026-03'); // == 2026-03-31T22:30Z
  });

  it('whitespace-padded date string fails loud instead of silently misparsing', () => {
    expect(() => monthOf(' 2026-04-01T00:00:00Z ')).toThrow(/^INVALID_EVENT_TIME/);
  });

  it('a Date object and its equivalent ISO string bin identically', () => {
    const asString = monthOf('2026-04-01T00:00:00.000Z');
    const asDate = monthOf(new Date('2026-04-01T00:00:00.000Z'));
    expect(asDate).toBe(asString);
    expect(asDate).toBe('2026-04');
  });

  it('no event slips into a locked period across many ingest attempts', () => {
    lockPeriod(db, { entityId: ENTITY_ID, periodId: '2026-01', lightsSnapshot: '{}', lockedBy: 'tester', now: Date.now() });

    let rejected = 0;
    for (let i = 0; i < 50; i++) {
      try {
        ingestEvent(db, ENTITY_ID, JSON.stringify({ eventTime: `2026-0${(i % 3) + 1}-15T00:00:00Z` }), Date.now());
      } catch (e) {
        if (e instanceof PeriodLockedError) rejected++;
      }
    }

    const inJan = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE entity_id = ? AND period_id = '2026-01'`).get(ENTITY_ID) as { n: number };
    expect(inJan.n).toBe(0); // January is locked: ZERO events ever landed there
    expect(rejected).toBeGreaterThan(0);

    const loggedRejections = db
      .prepare(`SELECT COUNT(*) AS n FROM rejected_event_log WHERE entity_id = ? AND period_id = '2026-01' AND reason = 'PERIOD_LOCKED_FOR_DATE'`)
      .get(ENTITY_ID) as { n: number };
    expect(loggedRejections.n).toBe(rejected); // every rejection is logged, none silently dropped
  });

  it('lock-then-ingest ordering: an ingest issued the instant after lock is still rejected (no race window)', () => {
    // Interleave real ingests into the target period both before and after the lock call
    // to make sure the CAS check inside ingestEvent, not test ordering, is what protects it.
    const beforeLock = ingestEvent(db, ENTITY_ID, JSON.stringify({ eventTime: '2026-01-10T00:00:00Z' }), Date.now());
    expect(beforeLock.periodId).toBe('2026-01');

    lockPeriod(db, { entityId: ENTITY_ID, periodId: '2026-01', lightsSnapshot: '{}', lockedBy: 'tester', now: Date.now() });

    expect(() => ingestEvent(db, ENTITY_ID, JSON.stringify({ eventTime: '2026-01-11T00:00:00Z' }), Date.now())).toThrow(PeriodLockedError);

    const inJan = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE entity_id = ? AND period_id = '2026-01'`).get(ENTITY_ID) as { n: number };
    expect(inJan.n).toBe(1); // only the pre-lock event, none post-lock
  });

  it('many distinct periods (40 months) enumerate without error via listPeriods', () => {
    for (let y = 2016; y < 2026; y++) {
      for (const m of ['02', '05', '08', '11']) {
        ingestEvent(db, ENTITY_ID, JSON.stringify({ eventTime: `${y}-${m}-01T00:00:00Z` }), Date.now());
      }
    }
    const n = db.prepare(`SELECT COUNT(DISTINCT period_id) AS n FROM events WHERE entity_id = ?`).get(ENTITY_ID) as { n: number };
    expect(n.n).toBe(40);

    const periods = listPeriods(db, ENTITY_ID);
    expect(periods).toHaveLength(40);
    expect(periods.every((p) => typeof p.periodId === 'string' && /^\d{4}-(02|05|08|11)$/.test(p.periodId))).toBe(true);
    expect(periods.every((p) => p.lockStatus === 'OPEN')).toBe(true);
  });
});
