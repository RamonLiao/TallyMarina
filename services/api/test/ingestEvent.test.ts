import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type Db } from '../src/store/db.js';
import { ingestEvent, PeriodLockedError } from '../src/http/ingestEvent.js';
import { ApiError } from '../src/http/errors.js';
import { lockPeriod } from '../src/periodLock/store.js';
import { lockThrough, withPeriods } from './helpers/periods.js';

let db: Db;
beforeEach(() => {
  db = openDb(':memory:');
  db.prepare(
    "INSERT INTO entities (id, display_name, chain_object_id, cap_object_id, original_package_id) VALUES ('acme','ACME','0x1','0x2','0x3')",
  ).run();
  withPeriods(db, 'acme', { first: '2026-05' });
});

describe('ingestEvent gate', () => {
  it('inserts an event into an OPEN period', () => {
    const r = ingestEvent(db, 'acme', JSON.stringify({ eventTime: '2026-06-01T00:00:00Z' }), Date.now());
    expect(r.periodId).toBe('2026-06');
    const row = db.prepare(`SELECT period_id FROM events WHERE id=?`).get(r.eventId) as { period_id: string };
    expect(row.period_id).toBe('2026-06');
  });

  // WHY: a LOCKED period must be immutable — an ingest into it must be refused AND
  // recorded in the audit trail, never silently dropped.
  it('rejects + logs an event dated into a LOCKED period, without inserting', () => {
    lockPeriod(db, { entityId: 'acme', periodId: '2026-05', lightsSnapshot: '{}', lockedBy: 'tester', now: Date.now() });
    let err: any;
    try {
      ingestEvent(db, 'acme', JSON.stringify({ eventTime: '2026-05-01T00:00:00Z' }), Date.now());
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PeriodLockedError);
    expect(err.periodId).toBe('2026-05');
    const inserted = db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number };
    expect(inserted.n).toBe(0); // not inserted
    const logged = db.prepare(`SELECT period_id, event_time FROM rejected_event_log`).get() as { period_id: string; event_time: string };
    expect(logged.period_id).toBe('2026-05'); // logged, not silently dropped
    expect(logged.event_time).toBe('2026-05-01T00:00:00Z');
  });

  // WHY (T4 review gap): rawJson missing the eventTime key entirely must fail loud
  // with INVALID_EVENT_TIME, not silently coerce to some default period.
  it('throws INVALID_EVENT_TIME when rawJson has no eventTime key', () => {
    expect(() => ingestEvent(db, 'acme', JSON.stringify({ foo: 'bar' }), Date.now())).toThrow(/INVALID_EVENT_TIME/);
    const inserted = db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number };
    expect(inserted.n).toBe(0);
  });

  // WHY: the optional `id` param (Task 12) exists ONLY for the seeder. Every other caller must
  // let the gate mint a random uuid id. If someone deletes the `id ?? …` fallback (e.g. `id!`),
  // a no-id caller would insert `undefined`/NULL as the primary key — this pins that the default
  // is a real `evt-<uuid>`.
  it('mints an evt-<uuid> id when no id is supplied', () => {
    const r = ingestEvent(db, 'acme', JSON.stringify({ eventTime: '2026-06-01T00:00:00Z' }), Date.now());
    expect(r.eventId).toMatch(/^evt-[0-9a-f-]{36}$/);
  });

  // WHY: a caller-supplied id that collides must throw on the PRIMARY KEY, never silently
  // overwrite an existing event or auto-rename to route around immutability. The seeder relies
  // on this being loud — a duplicated fixture id is a fixture bug, not something to smooth over.
  it('a duplicate caller-supplied id throws (PK collision), never overwrites', () => {
    const raw = JSON.stringify({ eventTime: '2026-06-01T00:00:00Z' });
    ingestEvent(db, 'acme', raw, Date.now(), 'evt-fixed');
    expect(() => ingestEvent(db, 'acme', raw, Date.now(), 'evt-fixed')).toThrow(/UNIQUE constraint failed|PRIMARY KEY/);
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number }).n;
    expect(n).toBe(1); // second call did not insert a second row
  });

  // WHY (accounting spec §13.5, tasks/spec.md A6): a replay or re-import of the same source event must not
  // land twice. The identity is the one the rules engine keys a journal entry on (bookId, rawPayloadHash,
  // txDigest, eventIndex), so "the same event" means the same thing at the door and in the journal.
  describe('resubmission of the same event', () => {
    const ev = { eventTime: '2026-06-01T00:00:00Z', bookId: 'main', rawPayloadHash: 'h-1', txDigest: 'D-1', eventIndex: 0, quantityMinor: '5' };
    const count = (entity = 'acme') => (db.prepare(`SELECT COUNT(*) AS n FROM events WHERE entity_id = ?`).get(entity) as { n: number }).n;

    it('returns the event already stored instead of creating a second one, whatever the key order', () => {
      const first = ingestEvent(db, 'acme', JSON.stringify(ev), Date.now());
      expect(first.duplicate).toBeUndefined();
      const again = ingestEvent(db, 'acme', JSON.stringify(ev), Date.now());
      const reordered = ingestEvent(db, 'acme', JSON.stringify(Object.fromEntries(Object.entries(ev).reverse())), Date.now());
      expect([again, reordered]).toEqual([{ ...first, duplicate: true }, { ...first, duplicate: true }]);
      expect(count()).toBe(1);
    });

    it('is still answered after the period locks: nothing is written, so nothing is refused or logged', () => {
      const first = ingestEvent(db, 'acme', JSON.stringify(ev), Date.now());
      lockThrough(db, 'acme', '2026-06');
      expect(ingestEvent(db, 'acme', JSON.stringify(ev), Date.now())).toEqual({ ...first, duplicate: true });
      expect((db.prepare(`SELECT COUNT(*) AS n FROM rejected_event_log`).get() as { n: number }).n).toBe(0);
    });

    // WHY: swallowing an event that is not the same one loses real money movements silently.
    it('does not swallow a different event: another company, another leg, another payload, another book', () => {
      db.prepare("INSERT INTO entities (id, display_name, chain_object_id, cap_object_id, original_package_id) VALUES ('other','Other','0x4','0x5','0x6')").run();
      withPeriods(db, 'other');
      ingestEvent(db, 'acme', JSON.stringify(ev), Date.now());
      expect(ingestEvent(db, 'other', JSON.stringify(ev), Date.now()).duplicate).toBeUndefined();
      for (const change of [{ eventIndex: 1 }, { rawPayloadHash: 'h-2' }, { txDigest: 'D-2' }, { bookId: 'tax' }]) {
        expect(ingestEvent(db, 'acme', JSON.stringify({ ...ev, ...change }), Date.now()).duplicate).toBeUndefined();
      }
      expect([count(), count('other')]).toEqual([5, 1]);
    });

    // WHY: manual and opening entries may carry no chain identity. "Both missing" is not "both the same".
    it('never treats events without a complete identity as the same event', () => {
      for (const missing of ['bookId', 'rawPayloadHash', 'txDigest', 'eventIndex'] as const) {
        const { [missing]: _dropped, ...partial } = ev;
        ingestEvent(db, 'acme', JSON.stringify(partial), Date.now());
        expect(ingestEvent(db, 'acme', JSON.stringify(partial), Date.now()).duplicate).toBeUndefined();
      }
      for (const blank of [{ txDigest: '' }, { rawPayloadHash: '' }, { txDigest: null }, { eventIndex: '0' }, { eventIndex: null }]) {
        ingestEvent(db, 'acme', JSON.stringify({ ...ev, ...blank }), Date.now());
        expect(ingestEvent(db, 'acme', JSON.stringify({ ...ev, ...blank }), Date.now()).duplicate).toBeUndefined();
      }
      expect(count()).toBe(18);
    });

    // WHY: the seeder passes its own id and relies on a repeated fixture id being loud (test above).
    it('leaves a caller-supplied id to the primary key', () => {
      ingestEvent(db, 'acme', JSON.stringify(ev), Date.now(), 'evt-fixed');
      expect(() => ingestEvent(db, 'acme', JSON.stringify(ev), Date.now(), 'evt-fixed')).toThrow(/UNIQUE constraint failed|PRIMARY KEY/);
    });
  });

  // WHY: the door finds an already-stored event by having SQLite parse every event of the company, and SQLite's
  // JSON parser stops at 1000 levels of nesting where JSON.parse does not. One stored event it could not parse
  // made that lookup throw, so every later event of that company was answered 500.
  describe('an event nested deeper than the store can parse', () => {
    const nested = (levels: number): unknown => JSON.parse('['.repeat(levels) + ']'.repeat(levels));
    const identified = { eventTime: '2026-06-01T00:00:00Z', bookId: 'main', rawPayloadHash: 'h-1', txDigest: 'D-1', eventIndex: 0 };
    const count = () => (db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number }).n;

    it('is refused as a client error and not stored, and the company can still take its next event', () => {
      const deep = JSON.stringify({ ...identified, txDigest: 'D-deep', memo: nested(2000) });
      for (const id of [undefined, 'evt-seeded']) {
        let err: unknown;
        try { ingestEvent(db, 'acme', deep, Date.now(), id); } catch (e) { err = e; }
        expect(err).toBeInstanceOf(ApiError);
        expect(err).toMatchObject({ statusCode: 400, code: 'VALIDATION' });
      }
      expect(count()).toBe(0);
      expect(ingestEvent(db, 'acme', JSON.stringify(identified), Date.now()).periodId).toBe('2026-06');
      expect(count()).toBe(1);
    });

    // WHY: the refusal is for what the store cannot read, not for nesting as such.
    it('does not refuse ordinary nesting, and still recognises that event when it is sent again', () => {
      const ev = JSON.stringify({ ...identified, memo: nested(50) });
      const first = ingestEvent(db, 'acme', ev, Date.now());
      expect(ingestEvent(db, 'acme', ev, Date.now())).toEqual({ ...first, duplicate: true });
      expect(count()).toBe(1);
    });
  });
});
