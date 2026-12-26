import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { InjectOptions } from 'fastify';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSessionApp, buildTestApp, needsReviewClient, addTestMember, type TestApp } from '../helpers/app.js';
import { lockThrough, withPeriods } from '../helpers/periods.js';
import { registerTestAsset } from '../helpers/registerTestAsset.js';
import { insertEntity } from '../../src/store/entityStore.js';
import { getEvent } from '../../src/store/eventStore.js';
import { lockPeriod } from '../../src/periodLock/store.js';
import { startTriageScheduler } from '../../src/triage/scheduler.js';
import { canonicalCoinType } from '../../src/assets/normalize.js';
import { encodeReconBreakId } from '../../src/reconciliation/breakId.js';

// The price route stores the long form, and the engine matches spellings exactly.
const SUI = canonicalCoinType('0x2::sui::SUI');
let app: TestApp;

function company(id: string, o: { first?: string; timezone?: string } = {}): void {
  insertEntity(app._db, { id, displayName: id, chainObjectId: null, originalPackageId: null });
  withPeriods(app._db, id, o);
  registerTestAsset(app._db, id, SUI, 9);
  addTestMember(app._db, id);
}

let n = 0;
function event(entityId: string, eventTime: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  n += 1;
  return {
    schemaVersion: 'v1', eventId: `raw-${n}`, eventType: 'DIGITAL_ASSET_RECEIPT', eventGroupId: null,
    entityId, bookId: 'main', wallet: '0xw', counterparty: null, coinType: SUI, assetDecimals: 9,
    quantityMinor: '1000000000', eventTime, economicPurpose: 'RECEIVABLE_SETTLEMENT', ownershipChange: true,
    considerationAsset: null, considerationQtyMinor: null, considerationDecimals: null,
    rawPayloadHash: `h-${n}`, txDigest: `D-${n}`, eventIndex: 0, ...over,
  };
}
const openingLot = (entityId: string, eventTime: string) =>
  event(entityId, eventTime, { eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', openingCostMinor: '500' });

const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url, payload });
const ingest = (entityId: string, e: unknown) => post(`/entities/${entityId}/events`, { event: e });
const code = (r: { json(): unknown }) => (r.json() as { error?: { code: string } }).error?.code;
const storedEvents = (entityId: string) =>
  app._db.prepare('SELECT id FROM events WHERE entity_id = ?').all(entityId).length;
const rejections = (entityId: string) =>
  app._db.prepare('SELECT period_id AS periodId, reason FROM rejected_event_log WHERE entity_id = ?').all(entityId);

async function price(entityId: string, asOf: string, amount: string): Promise<void> {
  const r = await post(`/entities/${entityId}/prices`, { coinType: SUI, asOf, price: amount });
  expect(r.statusCode).toBe(201);
}

beforeEach(async () => { app = await buildTestApp(false); });

describe('C1: the month and the price follow the company\'s own calendar', () => {
  // 16:30 UTC on 30 June is 00:30 on 1 July in Taipei. Reading the date off the UTC string books July's receipt at
  // June's price. Both days have a price, so a wrong date gives a wrong amount rather than an error.
  it.each([
    { timezone: 'Asia/Taipei', month: '2026-07', amount: '200' },
    { timezone: 'UTC', month: '2026-06', amount: '100' },
  ])('$timezone: 2026-06-30T16:30:00Z belongs to $month', async ({ timezone, month, amount }) => {
    company('c', { timezone });
    await price('c', '2026-06-30', '1.00');
    await price('c', '2026-07-01', '2.00');
    const r = await ingest('c', event('c', '2026-06-30T16:30:00Z'));
    expect(r.json()).toMatchObject({ periodId: month });
    await post('/entities/c/ingest', {});
    if (month === '2026-07') lockThrough(app._db, 'c', '2026-06');
    const run = (await post('/entities/c/run-rules', { periodId: month })).json() as
      { posted: number; journal: { je: { lines: { side: string; amountMinor: string }[] } }[] };
    expect(run.posted).toBe(1);
    expect(run.journal[0]!.je.lines.find((l) => l.side === 'DEBIT')!.amountMinor).toBe(amount);
  });

  // The exception queue asks the engine the same question as run-rules, so it must look at the same day's price.
  it('does not report a missing price when the local day has one', async () => {
    company('c', { timezone: 'Asia/Taipei' });
    await price('c', '2026-07-01', '2.00');
    await ingest('c', event('c', '2026-06-30T16:30:00Z'));
    await post('/entities/c/ingest', {});
    const r = await app.inject({ method: 'GET', url: '/entities/c/exceptions?periodId=2026-07' });
    expect((r.json() as { exceptions: unknown[] }).exceptions).toEqual([]);
  });

  // The recompute behind the holdings page prices the event again; a different day would show as drift.
  it('replays a posted event at the price it was posted with', async () => {
    company('c', { timezone: 'Asia/Taipei' });
    await price('c', '2026-07-01', '2.00');
    await ingest('c', event('c', '2026-06-30T16:30:00Z'));
    await post('/entities/c/ingest', {});
    lockThrough(app._db, 'c', '2026-06');
    await post('/entities/c/run-rules', { periodId: '2026-07' });
    const lots = (await app.inject({ method: 'GET', url: '/entities/c/lots?periodId=2026-07' })).json() as
      { simulationGaps: string[]; groups: { lots: { drift: unknown }[] }[] };
    expect(lots.simulationGaps).toEqual([]);
    expect(lots.groups[0]!.lots.map((l) => l.drift)).toEqual([null]);
  });
});

describe('event times are stored in UTC', () => {
  const stored = (id: string) => app._db.prepare(
    "SELECT json_extract(raw_json, '$.eventTime') AS utc, event_time_original AS original FROM events WHERE id = ?",
  ).get(id);

  it('keeps the original string beside the UTC one', async () => {
    company('c');
    const { eventId } = (await ingest('c', event('c', '2026-06-02T01:00:00+08:00'))).json() as { eventId: string };
    expect(stored(eventId)).toEqual({ utc: '2026-06-01T17:00:00.000Z', original: '2026-06-02T01:00:00+08:00' });
  });

  // First in, first out follows the order of events. As written, the later one (20:00Z) sorts before the earlier one.
  it('posts in the order the events happened, not the order their strings sort in', async () => {
    company('c');
    await price('c', '2026-06-01', '1.00');
    const first = (await ingest('c', event('c', '2026-06-02T01:00:00+08:00'))).json() as { eventId: string };
    const second = (await ingest('c', event('c', '2026-06-01T20:00:00Z'))).json() as { eventId: string };
    await post('/entities/c/ingest', {});
    await post('/entities/c/run-rules', { periodId: '2026-06' });
    const order = app._db.prepare("SELECT event_id AS id FROM lot_movement WHERE entity_id = 'c' ORDER BY lot_seq").all();
    expect(order).toEqual([{ id: first.eventId }, { id: second.eventId }]);
  });

  it.each([
    ['2026-06-02T01:00:00'], ['2026-06-02'], ['2026-02-30T00:00:00Z'], ['2026-04-31T12:00:00+08:00'], ['2026-06-31T00:00:00Z'],
  ])('refuses %s with 400 VALIDATION and stores nothing', async (time) => {
    company('c', { first: '2026-01' });
    const r = await ingest('c', event('c', time));
    expect([r.statusCode, code(r)]).toEqual([400, 'VALIDATION']);
    expect(storedEvents('c')).toBe(0);
  });
});

describe('an event with no month', () => {
  it.each([
    ['before the first month', '2026-05-31T23:59:59.999Z', '2026-05'],
    ['after the current month', '2027-01-01T00:00:00Z', '2027-01'],
  ])('%s is refused, logged, and told the first month', async (_name, time, month) => {
    company('c');
    const r = await ingest('c', event('c', time));
    expect([r.statusCode, code(r)]).toEqual([409, 'PERIOD_NOT_FOUND']);
    expect((r.json() as { error: { message: string } }).error.message).toContain('2026-06');
    expect(storedEvents('c')).toBe(0);
    expect(rejections('c')).toEqual([{ periodId: month, reason: 'PERIOD_NOT_FOUND' }]);
  });
});

describe('an opening lot belongs to the first month', () => {
  it('is refused in a later month when it arrives', async () => {
    company('c');
    const r = await ingest('c', openingLot('c', '2026-07-01T00:00:00Z'));
    expect([r.statusCode, code(r)]).toEqual([409, 'OPENING_LOT_NOT_IN_FIRST_PERIOD']);
    expect(storedEvents('c')).toBe(0);
    expect(rejections('c')).toEqual([{ periodId: '2026-07', reason: 'OPENING_LOT_NOT_IN_FIRST_PERIOD' }]);
  });

  it('is accepted in the first month', async () => {
    company('c');
    expect((await ingest('c', openingLot('c', '2026-06-30T23:59:59Z'))).statusCode).toBe(201);
  });

  it.each([
    ['2026-07-01T00:00:00Z', 409, 'OPENING_LOT_NOT_IN_FIRST_PERIOD', 'NEEDS_REVIEW'],
    ['2026-06-15T00:00:00Z', 200, undefined, 'APPROVED'],
  ])('a review that turns the event of %s into one answers %i', async (time, status, errorCode, eventStatus) => {
    app = await buildTestApp(false, needsReviewClient);
    company('c');
    const { eventId } = (await ingest('c', event('c', time))).json() as { eventId: string };
    await post('/entities/c/ingest', {});
    const r = await post(`/reviews/${eventId}/decide`, { finalEventType: 'OPENING_LOT', finalPurpose: 'OPENING_BALANCE' });
    expect([r.statusCode, code(r)]).toEqual([status, errorCode]);
    expect(getEvent(app._db, eventId)!.status).toBe(eventStatus);
  });

  // The first month can move while an approved lot waits to be posted. Posted then, it would sit in a later month's
  // opening balance. Both ways an event becomes an opening lot are covered: it arrived as one, or a review made it one.
  it.each([
    ['arrived as one', (c: string) => openingLot(c, '2026-06-10T00:00:00Z')],
    ['was made one by a review', (c: string) => event(c, '2026-06-10T00:00:00Z', { openingCostMinor: '500' })],
  ])('is not posted once the first month has moved away from it: the event %s', async (_name, make) => {
    app = await buildTestApp(false, needsReviewClient);
    company('c');
    await price('c', '2026-06-20', '1.00');
    const { eventId: lot } = (await ingest('c', make('c'))).json() as { eventId: string };
    const { eventId: receipt } = (await ingest('c', event('c', '2026-06-20T00:00:00Z'))).json() as { eventId: string };
    await post('/entities/c/ingest', {});
    if (getEvent(app._db, lot)!.status === 'NEEDS_REVIEW') {
      await post(`/reviews/${lot}/decide`, { finalEventType: 'OPENING_LOT', finalPurpose: 'OPENING_BALANCE' });
    }
    await post(`/reviews/${receipt}/decide`, { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'RECEIVABLE_SETTLEMENT' });
    expect([lot, receipt].map((id) => getEvent(app._db, id)!.status)).toEqual(['APPROVED', 'APPROVED']);
    const moveFirstMonth = (to: string) => app._db.prepare("UPDATE entities SET first_period = ? WHERE id = 'c'").run(to);
    const run = async () => (await post('/entities/c/run-rules', { periodId: '2026-06' })).json() as object;
    const written = () => ['journal_entries', 'lot_movement'].map((t) =>
      (app._db.prepare(`SELECT event_id AS id FROM ${t} WHERE entity_id = 'c' ORDER BY rowid`).all() as { id: string }[]).map((r) => r.id));

    moveFirstMonth('2026-05');
    lockThrough(app._db, 'c', '2026-05');
    expect(await run()).toMatchObject({ posted: 1, skipped: 1 }); // the receipt beside it still posts
    expect(written()).toEqual([[receipt], [receipt]]);
    expect(getEvent(app._db, lot)!.status).toBe('APPROVED');
    const queue = (await app.inject({ method: 'GET', url: '/entities/c/exceptions?periodId=2026-06' })).json() as
      { exceptions: { eventId: string; category: string; reason: string }[] };
    expect(queue.exceptions).toEqual([
      expect.objectContaining({ eventId: lot, category: 'RULES_FAILED', reason: 'OPENING_LOT_NOT_IN_FIRST_PERIOD' }),
    ]);

    // Nothing else was wrong with it: with the first month back, it posts.
    moveFirstMonth('2026-06');
    expect(await run()).toMatchObject({ posted: 1, skipped: 0 });
    expect(written()).toEqual([[receipt, lot], [receipt, lot]]);
  });
});

describe('the period list', () => {
  it('creates the current month when it is read, so a new month needs no event to exist', async () => {
    company('c');
    app._db.prepare("DELETE FROM accounting_period WHERE entity_id = 'c' AND period_id = '2026-12'").run();
    const december = () => app.inject({ method: 'GET', url: '/entities/c/trial-balance?from=2026-12&to=2026-12' });
    expect((await december()).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/entities/c/periods' })).statusCode).toBe(200);
    expect((await december()).statusCode).toBe(200);
  });
});

describe('triage follows the active month', () => {
  const run = (body: Record<string, unknown>) => post('/entities/c/triage/run', body);

  it('a round with no period is about the earliest month that is not locked', async () => {
    company('c');
    lockPeriod(app._db, { entityId: 'c', periodId: '2026-06', lightsSnapshot: '[]', lockedBy: 'x', now: Date.UTC(2026, 7, 1) });
    const seen: string[] = [];
    app = buildSessionApp({
      db: app._db,
      triageRunner: { isRunning: () => false, runOnce: async (_e, periodId) => { seen.push(periodId); return {} as never; } },
    });
    expect((await run({})).statusCode).toBe(200);
    expect((await run({ periodId: '2026-07' })).statusCode).toBe(200);
    expect(await run({ periodId: '2026-08' }).then((r) => [r.statusCode, code(r)])).toEqual([409, 'PERIOD_NOT_ACTIVE']);
    expect(seen).toEqual(['2026-07', '2026-07']);
  });

  it('the scheduler asks for the month on every tick, and a failed lookup does not stop it', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const months = ['2026-06', null, '2026-07'];
      const seen: string[] = [];
      const stop = startTriageScheduler(
        { isRunning: () => false, runOnce: async (_e, periodId) => { seen.push(periodId); return {} as never; } }, 10, 'c',
        () => { const m = months.shift(); if (!m) throw new Error('lookup failed'); return m; },
      );
      await vi.advanceTimersByTimeAsync(30);
      stop();
      expect(seen).toEqual(['2026-06', '2026-07']);
      expect(log).toHaveBeenCalledWith('triage scheduler: lookup failed');
    } finally { vi.useRealTimers(); log.mockRestore(); }
  });
});

describe('every endpoint that takes a period', () => {
  type Period = { periodId?: unknown };
  const get = (path: string) => (p: Period): InjectOptions => ({
    method: 'GET', url: path.replace(':id', 'c'),
    query: p.periodId === undefined ? {} : { periodId: p.periodId as string },
  });
  const send = (path: string, body: Record<string, unknown> = {}) => (p: Period): InjectOptions => ({
    method: 'POST', url: path.replace(':id', 'c'), payload: { ...body, ...p },
  });
  const breakId = encodeURIComponent(encodeReconBreakId('0xw', SUI));

  const TABLE: Record<string, (p: Period) => InjectOptions> = {
    'GET /entities/:id/revaluation/preview': get('/entities/:id/revaluation/preview'),
    'POST /entities/:id/revaluation/run': send('/entities/:id/revaluation/run'),
    'POST /entities/:id/run-rules': send('/entities/:id/run-rules'),
    'GET /entities/:id/exceptions': get('/entities/:id/exceptions'),
    'GET /entities/:id/close-readiness': get('/entities/:id/close-readiness'),
    'GET /entities/:id/lots': get('/entities/:id/lots'),
    'GET /entities/:id/close-cockpit': get('/entities/:id/close-cockpit'),
    'POST /entities/:id/period/lock': send('/entities/:id/period/lock'),
    'POST /exceptions/:exceptionId/disposition': send('/exceptions/CLASSIFY_REVIEW%3Aev/disposition',
      { state: 'deferred', reasonCode: 'PENDING_DOC' }),
    'POST /entities/:id/snapshot': send('/entities/:id/snapshot'),
    'GET /entities/:id/reconciliation': get('/entities/:id/reconciliation'),
    'POST /entities/:id/recon-breaks/:breakId/disposition': send(`/entities/:id/recon-breaks/${breakId}/disposition`,
      { state: 'deferred', reasonCode: 'timing' }),
    'GET /entities/:id/period/reopen-requests': get('/entities/:id/period/reopen-requests'),
    'POST /entities/:id/period/reopen-requests': send('/entities/:id/period/reopen-requests',
      { restatementReason: 'r', reasonCode: 'ERROR_CORRECTION' }),
  };
  // Report over the months `from` to `to`.
  const RANGES = ['GET /entities/:id/trial-balance', 'GET /entities/:id/roll-forward'];
  // Every month, unless one is asked for.
  const OPTIONAL = ['GET /entities/:id/events', 'GET /entities/:id/journal', 'GET /entities/:id/review-queue'];
  // Mention a period but never ask the caller for one.
  const NOT_ASKED: Record<string, string> = {
    'GET /policy/active': 'answers with the active month',
    'PATCH /policy/policy-set': 'takes effect from the active month',
    'POST /entities/:id/events': 'the event\'s own time decides the month',
    'POST /reviews/:eventId/decide': 'uses the month the event is in',
    'POST /entities/:id/triage/run': 'defaults to the active month; a later one has to wait',
    'POST /entities/:id/prices': 'the price\'s own date decides the month',
    'GET /entities/:id/triage/proposals': 'lists every month',
    'POST /triage/proposals/:id/accept': 'uses the month the proposal is about',
    'POST /triage/proposals/:id/reject': 'uses the month the proposal is about',
    'GET /entities/:id/anchors': 'lists every month',
    'GET /entities/:id/periods': 'is the list of months',
    'PATCH /entities/:id/period-settings': 'decides which months there are',
  };

  beforeEach(() => {
    company('c');
    company('other', { first: '2026-05' });
    app._db.prepare(
      "INSERT INTO events (id, entity_id, raw_json, status, period_id) VALUES ('ev', 'c', '{}', 'NEEDS_REVIEW', '2026-06')",
    ).run();
  });

  it.each(Object.keys(TABLE))('%s has no default and knows only this company\'s months', async (route) => {
    const ask = async (p: Period) => {
      const r = await app.inject(TABLE[route]!(p));
      return [r.statusCode, code(r)];
    };
    expect(await ask({})).toEqual([400, 'PERIOD_ID_REQUIRED']);
    expect(await ask({ periodId: '' })).toEqual([400, 'PERIOD_ID_REQUIRED']);
    expect((await ask({ periodId: ['2026-06', '2026-07'] }))[0]).toBe(400);
    expect(await ask({ periodId: '2026-13' })).toEqual([404, 'PERIOD_NOT_FOUND']);
    expect(await ask({ periodId: '2026-05' })).toEqual([404, 'PERIOD_NOT_FOUND']); // the other company's
  });

  const url = (route: string) => route.replace('GET ', '').replace(':id', 'c');

  it.each(RANGES)('%s has no default range and knows only this company\'s months', async (route) => {
    const ask = async (query: Record<string, string | string[]>) => {
      const r = await app.inject({ method: 'GET', url: url(route), query });
      return [r.statusCode, code(r)];
    };
    for (const query of [{}, { from: '2026-06' }, { to: '2026-06' }, { from: '', to: '2026-06' }, { from: '2026-06', to: '' }, { periodId: '2026-06' }]) {
      expect(await ask(query as Record<string, string>), JSON.stringify(query)).toEqual([400, 'PERIOD_ID_REQUIRED']);
    }
    expect((await ask({ from: ['2026-06', '2026-07'], to: '2026-07' }))[0]).toBe(400);
    expect((await ask({ from: '2026-06', to: ['2026-06', '2026-07'] }))[0]).toBe(400);
    expect(await ask({ from: '2026-13', to: '2026-06' })).toEqual([404, 'PERIOD_NOT_FOUND']);
    expect(await ask({ from: '2026-06', to: '2026-13' })).toEqual([404, 'PERIOD_NOT_FOUND']);
    expect(await ask({ from: '2026-05', to: '2026-05' })).toEqual([404, 'PERIOD_NOT_FOUND']); // the other company's
  });

  it.each(OPTIONAL)('%s knows only this company\'s months, and lists every one when none is asked for', async (route) => {
    const ask = async (query: Record<string, string | string[]>) => {
      const r = await app.inject({ method: 'GET', url: url(route), query });
      return [r.statusCode, code(r)];
    };
    expect(await ask({})).toEqual([200, undefined]);
    expect(await ask({ periodId: '2026-06' })).toEqual([200, undefined]);
    expect(await ask({ periodId: '2026-13' })).toEqual([404, 'PERIOD_NOT_FOUND']);
    expect(await ask({ periodId: '2026-05' })).toEqual([404, 'PERIOD_NOT_FOUND']); // the other company's
    expect(await ask({ periodId: '' })).toEqual([400, 'PERIOD_ID_REQUIRED']); // asked for, but not said which
    expect((await ask({ periodId: ['2026-06', '2026-07'] }))[0]).toBe(400);
  });

  /**
   * Every registered route whose source mentions a period id or the ends of a range, and every route of periodRoutes.ts,
   * read from the files that register routes.
   */
  function routesNamingAPeriod(): string[] {
    const src = join(__dirname, '../../src');
    const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
    const found: string[] = [];
    for (const f of files) {
      const text = readFileSync(join(src, f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
      const base = /const base = '([^']+)'/.exec(text)?.[1] ?? '';
      for (const block of text.split(/(?=\bapp\.(?:get|post|put|patch|delete)\b)/).slice(1)) {
        const m = /^app\.(\w+)(?:<[\s\S]*?>)?\(\s*(?:'([^']+)'|`\$\{base\}([^`]*)`|(base))/.exec(block);
        if (!m) throw new Error(`cannot read the route registered in ${f}: ${block.slice(0, 80)}`);
        if (f.endsWith('periodRoutes.ts') || /periodId|requireRange|\b(?:from|to)\?:|\bquery\.(?:from|to)\b/i.test(block)) found.push(`${m[1]!.toUpperCase()} ${m[2] ?? base + (m[3] ?? '')}`);
      }
    }
    return found.sort();
  }

  // A new endpoint that takes a period must be added to the table above, or explained below it.
  it('the table is complete', () => {
    expect(routesNamingAPeriod()).toEqual([...Object.keys(TABLE), ...RANGES, ...OPTIONAL, ...Object.keys(NOT_ASKED)].sort());
  });
});
