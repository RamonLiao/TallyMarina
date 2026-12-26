import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type Db } from '../src/store/db.js';
import { insertEvent, listEvents } from '../src/store/eventStore.js';
import { seedEntity } from './helpers.js';

let db: Db;
beforeEach(() => {
  db = openDb(':memory:');
  seedEntity(db, 'acme');
});

describe('insertEvent period attribution', () => {
  it('stores period_id derived from raw_json.eventTime', () => {
    insertEvent(db, { id: 'e1', entityId: 'acme', rawJson: JSON.stringify({ eventTime: '2026-06-01T00:00:00Z' }) }, Date.now());
    insertEvent(db, { id: 'e2', entityId: 'acme', rawJson: JSON.stringify({ eventTime: '2026-08-01T00:00:00Z' }) }, Date.now());
    expect(listEvents(db, 'acme').map((e) => e.periodId)).toEqual(['2026-06', '2026-08']);
  });

  it('throws INVALID_EVENT_TIME on unparseable time', () => {
    expect(() =>
      insertEvent(db, { id: 'bad', entityId: 'acme', rawJson: JSON.stringify({ eventTime: 'nope' }) }, Date.now()),
    ).toThrow(/INVALID_EVENT_TIME/);
  });

  // The raw writer refuses on its own: a caller that skips the ingest gate still cannot store an event with no month.
  it('refuses an event outside the company\'s months', () => {
    expect(() =>
      insertEvent(db, { id: 'early', entityId: 'acme', rawJson: JSON.stringify({ eventTime: '2026-05-31T23:59:59Z' }) }, Date.now()),
    ).toThrow(/2026-05 is not one of this company's months/);
    expect(listEvents(db, 'acme')).toEqual([]);
  });
});
