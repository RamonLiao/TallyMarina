/**
 * Monkey tests: one month is worked on at a time (design 1c §4, the five attack vectors of §10).
 * WHY: a posting, a revaluation or a lock in the wrong month gives wrong books with nothing on screen to say so, and a
 * month that can never be closed stops the company for good. So hostile requests are aimed at the rules one by one, and
 * then a fixed random sequence of everything a user can do is run. What each request must be answered is worked out first,
 * from the stored rows and the rules of the design and not by the product's own functions; so a lock that should have been
 * refused, a refusal nothing explains and a write into a locked month all fail. After every step:
 *   (1) the locked months are the first ones, and nothing but the month after them takes a posting, revaluation or lock;
 *   (2) a locked month's events, prices, entries, lot movements and valuations are those it was locked with;
 *   (3) no month later than the active one has anything posted;
 *   (4) every month's trial balance is the sum of its journal entries, the roll-forward ties out, the lots held are carried
 *       at what the ledger says, and no fiscal year offsets more gas than it spent;
 *   (5) no request answers 5xx;
 * and every 75 steps and at the end the active month is really closed, by steps the product allows. FLOORS at the bottom
 * lists the states the walk must have been in: it fails when it no longer gets there.
 */
import { describe, it, expect } from 'vitest';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { buildTestApp, addTestMember, type TestApp } from './helpers/app.js';
import { C, monthsOf, SUI } from './helpers/month.js';
import { registerTestAsset } from './helpers/registerTestAsset.js';
import { withPeriods } from './helpers/periods.js';
import { canonicalCoinType } from '../src/assets/normalize.js';
import { insertEntity } from '../src/store/entityStore.js';
import { SESSION_ABSOLUTE_MS } from '../src/auth/session.js';
import { encodeReconBreakId } from '../src/reconciliation/breakId.js';
import type { GeminiClient } from '../src/ai/geminiClient.js';
import type { Db } from '../src/store/db.js';

const USDC = canonicalCoinType('0xbeef::usdc::USDC');
// Whole SUI: with prices in cents, a smaller quantity can be worth a fraction of a cent, which the engine refuses.
const UNIT = 1_000_000_000n;

/**
 * A fixed sequence of numbers (LCG), so that a failure can be run again. `Math.imul`, because the plain product passes
 * 2^53 and loses its low digits: the sequence then repeats itself, from some seeds after a few hundred numbers.
 */
function numbers(seed: number) {
  const next = (max: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((seed / 2147483648) * max);
  };
  return { next, pick: <T>(xs: readonly T[]): T => xs[next(xs.length)]!, chance: (percent: number) => next(100) < percent };
}

type Json = Record<string, any>;
const code = (r: LightMyRequestResponse): string | undefined => (r.json() as Json).error?.code;

/** Books written by a posting, a revaluation or a lock. */
const BOOKS = ['journal_entries', 'lot_movement', 'lot_valuation', 'revaluation_run'] as const;
const booksOf = (db: Db, periodId?: string): string => JSON.stringify(BOOKS.map((t) => db.prepare(
  `SELECT * FROM ${t} WHERE entity_id = ?${periodId ? ' AND period_id = ?' : ''} ORDER BY rowid`,
).all(...(periodId ? [C, periodId] : [C]))));
const everything = (db: Db): string => booksOf(db) + JSON.stringify(['events', 'period_lock', 'accounting_period', 'entities', 'reopen_request', 'price_points']
  .map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
const lockedMonths = (db: Db): string[] => (db.prepare(
  "SELECT period_id AS p FROM period_lock WHERE entity_id = ? AND status = 'LOCKED' ORDER BY period_id",
).all(C) as Array<{ p: string }>).map((r) => r.p);

let serial = 0;
function rawEvent(eventTime: string, over: Record<string, unknown> = {}): Json {
  serial += 1;
  return {
    schemaVersion: 'v1', eventId: `raw-${serial}`, eventType: 'DIGITAL_ASSET_RECEIPT', eventGroupId: null,
    entityId: C, bookId: 'main', wallet: '0xw', counterparty: null, coinType: SUI, assetDecimals: 9,
    quantityMinor: '1000000000', eventTime, economicPurpose: 'RECEIVABLE_SETTLEMENT', ownershipChange: true,
    considerationAsset: null, considerationQtyMinor: null, considerationDecimals: null,
    rawPayloadHash: `h-${serial}`, txDigest: `D-${serial}`, eventIndex: 0, ...over,
  };
}

// ── the five attack vectors ─────────────────────────────────────────────────────────────────────────────────────

async function company(o: { first?: string; timezone?: string; now?: string } = {}, client?: GeminiClient) {
  const app = await buildTestApp(false, client);
  app._auth.setNow(Date.parse(o.now ?? '2026-08-15T12:00:00Z'));
  const c = monthsOf(app, { first: o.first ?? '2026-05', ...(o.timezone ? { timezone: o.timezone } : {}) });
  return { app, db: app._db, c };
}
async function answered(r: Promise<LightMyRequestResponse>, status: number, errorCode?: string): Promise<Json> {
  const got = await r;
  expect([got.statusCode, errorCode === undefined ? undefined : code(got)], got.body).toEqual([status, errorCode]);
  return got.json() as Json;
}

describe('attack 1: jumping and racing months', () => {
  it('a later month takes no posting, revaluation or lock while an earlier one is open', async () => {
    const { db, c } = await company();
    await c.price('2026-06-10');
    await c.receipt('2026-06-10T00:00:00Z');
    await c.classify();
    const before = booksOf(db);
    for (const periodId of ['2026-06', '2026-07', '2026-08']) {
      for (const send of [c.runRules, c.revalue, c.lock]) await answered(send(periodId), 409, 'PERIOD_NOT_ACTIVE');
    }
    expect(booksOf(db)).toBe(before);
    expect(lockedMonths(db)).toEqual([]);
  });

  it.each([0, 1, 2])('May’s lock, June’s lock and June’s posting sent together (order %i)', async (turn) => {
    const { db, c } = await company();
    await c.price('2026-06-10');
    await c.receipt('2026-06-10T00:00:00Z');
    await c.classify();
    const sends = [() => c.lock('2026-05'), () => c.lock('2026-06'), () => c.runRules('2026-06')];
    const all = await Promise.all([...sends.slice(turn), ...sends.slice(0, turn)].map((s) => s()));
    for (const r of all) expect(r.statusCode, r.body).toBeLessThan(500);
    // Whatever got through, got through in order.
    expect(['2026-05', '2026-06'].slice(0, lockedMonths(db).length)).toEqual(lockedMonths(db));
    const juneBooked = db.prepare("SELECT 1 FROM journal_entries WHERE entity_id = ? AND period_id = '2026-06'").get(C) !== undefined;
    if (juneBooked) expect(lockedMonths(db)).toContain('2026-05');
    // June has an event that is not booked until it is posted: it must not be locked over it.
    if (!juneBooked) expect(lockedMonths(db)).not.toContain('2026-06');
  });
});

describe('attack 2: a period id that is not one of the company’s months', () => {
  const FAKE: Array<[string, unknown]> = [
    ['month 13', '2026-13'], ['another company’s month', '2025-01'], ['a month not reached yet', '2026-09'],
    ['empty', ''], ['an array', ['2026-05', '2026-06']], ['a number', 202605], ['an object', { periodId: '2026-05' }],
    ['a trailing space', '2026-05 '], ['the old quarter', '2026-Q2'],
  ];
  it.each(FAKE)('%s is refused by every route that takes one, and nothing is written', async (_name, id) => {
    const { app, db, c } = await company();
    insertEntity(db, { id: 'd', displayName: 'd', chainObjectId: null, originalPackageId: null });
    withPeriods(db, 'd', { first: '2025-01', now: app._auth.now() });
    addTestMember(db, 'd');
    const before = everything(db);
    const refused = async (opts: InjectOptions) => {
      const r = await app.inject(opts);
      expect([400, 404], `${opts.method} ${String(opts.url)} ${r.body}`).toContain(r.statusCode);
      expect(['PERIOD_ID_REQUIRED', 'PERIOD_NOT_FOUND', 'VALIDATION'], r.body).toContain(code(r));
    };
    for (const path of ['run-rules', 'revaluation/run', 'period/lock', 'snapshot']) {
      await refused({ method: 'POST', url: `/entities/${C}/${path}`, payload: { periodId: id } });
    }
    await refused({
      method: 'POST', url: `/entities/${C}/period/reopen-requests`,
      payload: { periodId: id, restatementReason: 'r', reasonCode: 'ERROR_CORRECTION' },
    });
    const query = (key: string) => Array.isArray(id)
      ? id.map((v) => `${key}=${encodeURIComponent(String(v))}`).join('&')
      : `${key}=${encodeURIComponent(typeof id === 'object' ? JSON.stringify(id) : String(id))}`;
    for (const path of ['close-cockpit', 'close-readiness', 'reconciliation', 'exceptions', 'lots']) {
      await refused({ method: 'GET', url: `/entities/${C}/${path}?${query('periodId')}` });
    }
    for (const path of ['trial-balance', 'roll-forward']) {
      await refused({ method: 'GET', url: `/entities/${C}/${path}?${query('from')}&${query('to')}` });
    }
    expect(everything(db)).toBe(before);
    await answered(c.lock('2026-05'), 200); // the company still works
  });
});

describe('attack 3: the instants where a month turns', () => {
  const monthOf = async (c: Awaited<ReturnType<typeof company>>['c'], eventTime: string) =>
    (await answered(c.post('events', { event: rawEvent(eventTime) }), 201)).periodId as string;

  // New York: clocks go forward on 8 March and back on 1 November 2026, so a month does not start at the same UTC hour.
  it.each([
    ['one millisecond before June starts', '2026-06-01T03:59:59.999Z', '2026-05'],
    ['the first instant of June', '2026-06-01T04:00:00.000Z', '2026-06'],
    ['one millisecond before March (winter time)', '2026-03-01T04:59:59.999Z', '2026-02'],
    ['the first instant of March (winter time)', '2026-03-01T05:00:00.000Z', '2026-03'],
    ['one millisecond before April (summer time)', '2026-04-01T03:59:59.999Z', '2026-03'],
    ['the first instant of April (summer time)', '2026-04-01T04:00:00.000Z', '2026-04'],
    ['one millisecond before November', '2026-11-01T03:59:59.999Z', '2026-10'],
    ['one millisecond before December (winter again)', '2026-12-01T04:59:59.999Z', '2026-11'],
    ['the first instant of December', '2026-12-01T05:00:00.000Z', '2026-12'],
    ['June in Taipei, still May in New York', '2026-06-01T00:30:00+08:00', '2026-05'],
    ['June at +14:00, still May in New York', '2026-06-01T09:00:00+14:00', '2026-05'],
    ['May at -12:00, already June in New York', '2026-05-31T23:30:00-12:00', '2026-06'],
  ])('%s', async (_name, eventTime, month) => {
    const { c } = await company({ first: '2026-01', timezone: 'America/New_York', now: '2026-12-05T12:00:00Z' });
    expect(await monthOf(c, eventTime)).toBe(month);
  });

  it('a month can be locked from the first instant after it, not a millisecond before', async () => {
    const { app, c } = await company({ first: '2026-05', timezone: 'America/New_York' });
    app._auth.setNow(Date.parse('2026-06-01T03:59:59.999Z'));
    await answered(c.lock('2026-05'), 409, 'PERIOD_NOT_ENDED');
    app._auth.setNow(Date.parse('2026-06-01T04:00:00.000Z'));
    await answered(c.lock('2026-05'), 200);
  });
});

describe('attack 4: changing the settings after something depends on them', () => {
  const CHANGES = [{ timezone: 'Asia/Taipei' }, { firstPeriod: '2026-04' }, { fiscalYearStartMonth: 4 }];
  const patch = (app: TestApp, payload: Json) => app.inject({ method: 'PATCH', url: `/entities/${C}/period-settings`, payload });

  it.each(CHANGES)('after a posting, %o is refused and nothing moves', async (change) => {
    const { app, db, c } = await company();
    await c.price('2026-05-31');
    await c.receipt('2026-05-31T20:00:00Z'); // June in Taipei
    await c.classify();
    await answered(c.runRules('2026-05'), 200);
    const before = everything(db);
    await answered(patch(app, change), 409, 'PERIOD_SETTINGS_FIXED');
    expect(everything(db)).toBe(before);
  });

  it.each(CHANGES)('after a lock with nothing posted, and after its reopening, %o is refused', async (change) => {
    const { app, db, c } = await company();
    await answered(c.lock('2026-05'), 200);
    await answered(patch(app, change), 409, 'PERIOD_SETTINGS_FIXED');
    const { request } = await answered(c.requestReopen('2026-05'), 201);
    await answered(c.approveReopen(request.id), 200);
    const before = everything(db);
    await answered(patch(app, change), 409, 'PERIOD_SETTINGS_FIXED');
    expect(everything(db)).toBe(before);
  });
});

describe('attack 5: something is posted between a reopen request and its approval', () => {
  it.each(['posting', 'revaluation'])('a %s in the active month makes the approval fail', async (what) => {
    const { app, db, c } = await company();
    await c.price('2026-05-10');
    await c.receipt('2026-05-10T00:00:00Z');
    await c.classify();
    await answered(c.runRules('2026-05'), 200);
    await c.price('2026-05-31');
    await answered(c.revalue('2026-05'), 201);
    for (const b of ((await answered(app.inject({ method: 'GET', url: `/entities/${C}/reconciliation?periodId=2026-05` }), 200)).rows as Json[]).filter((r) => r.material)) {
      await answered(c.post(`recon-breaks/${encodeURIComponent(encodeReconBreakId(b.wallet, b.coinType))}/disposition`,
        { state: 'resolved', reasonCode: 'timing', periodId: '2026-05' }), 200);
    }
    await answered(c.lock('2026-05'), 200);
    const { request } = await answered(c.requestReopen('2026-05'), 201);
    if (what === 'posting') {
      await c.price('2026-06-10');
      await c.receipt('2026-06-10T00:00:00Z');
      await c.classify();
      await answered(c.runRules('2026-06'), 200);
    } else {
      await c.price('2026-06-30', '0.50');
      await answered(c.revalue('2026-06'), 201);
    }
    const may = booksOf(db, '2026-05');
    await answered(c.approveReopen(request.id), 409, 'LATER_PERIOD_POSTED');
    expect(lockedMonths(db)).toEqual(['2026-05']);
    expect(booksOf(db, '2026-05')).toBe(may);
  });
});

// ── the random sequence ─────────────────────────────────────────────────────────────────────────────────────────

const ZONES = ['UTC', 'Asia/Taipei', 'America/New_York', 'Pacific/Auckland'];
const DAY = 86_400_000;
const STEPS = 300;
const IDLE = 'idle';

type Basis = 'IFRS_COST' | 'GAAP_FV';
interface Settings { timezone: string; firstPeriod: string; fiscalYearStartMonth: number }
interface Periods { settings: Settings; activePeriodId: string; periods: Array<{ periodId: string; status: string }> }
interface Line { account: string; side: 'DEBIT' | 'CREDIT'; amountMinor: string; origCoinType: string | null; origQtyMinor: string | null }
interface Entry { month: string; wallet: string; opening: boolean; lines: Line[] }

// The rules below are written again here, from the design, on the stored rows: asking the product what is right would
// prove nothing about the product.

const days = new Map<string, Intl.DateTimeFormat>();
/** 'YYYY-MM-DD' on the wall calendar of a timezone. */
function localDay(at: number, timeZone: string): string {
  if (!days.has(timeZone)) days.set(timeZone, new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }));
  return days.get(timeZone)!.format(at);
}
const monthPlus = (month: string, n: number): string =>
  new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 1 + n, 1)).toISOString().slice(0, 7);
const lastDay = (month: string): string => new Date(Date.parse(`${monthPlus(month, 1)}-01`) - DAY).toISOString().slice(0, 10);

const isOpening = (type: string | null, raw: Json): boolean => (type ?? raw.eventType) === 'OPENING_LOT';
const entriesOf = (db: Db): Entry[] => (db.prepare(
  `SELECT j.period_id AS month, j.je_json AS je, e.raw_json AS raw, e.final_event_type AS type
   FROM journal_entries j JOIN events e ON e.id = j.event_id WHERE j.entity_id = ?`,
).all(C) as Array<{ month: string; je: string; raw: string; type: string | null }>).map((r) => {
  const raw = JSON.parse(r.raw) as Json;
  return { month: r.month, wallet: raw.wallet as string, opening: isOpening(r.type, raw), lines: (JSON.parse(r.je) as Json).lines as Line[] };
});
const netOf = (l: Line): bigint => (l.side === 'DEBIT' ? 1n : -1n) * BigInt(l.amountMinor);

/** The lots with units left at the end of a month. */
function lotsAt(db: Db, through: string): Map<string, { coin: string; qty: bigint; cost: bigint }> {
  const lots = new Map<string, { coin: string; qty: bigint; cost: bigint }>();
  for (const m of db.prepare(
    'SELECT lot_id AS lot, coin_type AS coin, delta_qty_minor AS q, delta_cost_minor AS c FROM lot_movement WHERE entity_id = ? AND period_id <= ? ORDER BY rowid',
  ).all(C, through) as Array<{ lot: string; coin: string; q: string; c: string }>) {
    const lot = lots.get(m.lot) ?? { coin: m.coin, qty: 0n, cost: 0n };
    lots.set(m.lot, { coin: m.coin, qty: lot.qty + BigInt(m.q), cost: lot.cost + BigInt(m.c) });
  }
  return new Map([...lots].filter(([, l]) => l.qty !== 0n));
}

/** Everything stored about one month that a lock is meant to fix. */
const copyOf = (db: Db, month: string): Record<string, unknown[]> => ({
  events: db.prepare('SELECT * FROM events WHERE entity_id = ? AND period_id = ? ORDER BY rowid').all(C, month),
  prices: db.prepare('SELECT * FROM price_points WHERE entity_id = ? AND substr(as_of, 1, 7) = ? ORDER BY rowid').all(C, month),
  ...Object.fromEntries(BOOKS.map((t) => [t, db.prepare(`SELECT * FROM ${t} WHERE entity_id = ? AND period_id = ? ORDER BY rowid`).all(C, month)])),
});

/** What is left out of an unclean close. */
const PHASES = ['classify', 'review', 'post', 'settle', 'revalue', 'reconcile'] as const;
type Phase = (typeof PHASES)[number];

async function monkey(basis: Basis, seed: number, steps: number = STEPS) {
  const rng = numbers(seed);
  serial = 0;
  const client: GeminiClient = {
    async generateJson(_model: string, prompt: string) {
      const read = (key: string) => new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`).exec(prompt)?.[1];
      // By the event, not by the next number: events are classified in the order of their ids, which are random.
      const sure = Number(read('eventId')!.slice('raw-'.length)) % 4 !== 0;
      return {
        eventType: read('eventType')!, economicPurpose: read('economicPurpose')!, counterparty: null,
        confidence: sure ? 0.92 : 0.5, reasoning: 'r',
      } as never;
    },
  };
  const app = await buildTestApp(false, client);
  const db = app._db;
  let clock = 0;
  const trail: string[] = [];
  let step = 0;
  const context = () => `${basis}, seed ${seed}, step ${step}\n${trail.slice(-40).join('\n')}`;
  const tally: Record<string, number> = {};
  const count = (key: string, by = 1) => { tally[key] = (tally[key] ?? 0) + by; };

  /** The clock moves by days; the test's session is kept alive across it. */
  const setClock = (at: number) => {
    clock = at;
    app._auth.setNow(at);
    db.prepare('UPDATE session SET last_seen_at = ?, expires_at = ?').run(at, at + SESSION_ABSOLUTE_MS);
    trail.push(`#${step} clock -> ${new Date(at).toISOString()}`);
  };
  setClock(Date.parse('2026-02-20T12:00:00Z'));
  monthsOf(app, { first: '2026-01', timezone: 'America/New_York' });
  registerTestAsset(db, C, USDC, 0);

  /** Sends a request whose answer is known beforehand: 'ok', or the code it must be refused with. */
  async function send(method: 'GET' | 'POST' | 'PATCH', url: string, want: string | readonly string[], payload?: Json): Promise<{ told: string; body: Json }> {
    const r = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    const told = r.statusCode < 300 ? 'ok' : code(r) ?? String(r.statusCode);
    if (method !== 'GET') trail.push(`#${step} ${method} ${url} ${JSON.stringify(payload ?? {})} -> ${r.statusCode} ${told}`);
    expect(r.statusCode, `5xx: ${method} ${url} ${r.body}\n${context()}`).toBeLessThan(500);
    expect([want].flat(), `${method} ${url} answered ${r.statusCode} ${r.body}\n${context()}`).toContain(told);
    if (told !== 'ok') count(`refused ${told}`);
    return { told, body: r.json() as Json };
  }
  const post = (path: string, want: string | readonly string[], payload: Json = {}) => send('POST', `/entities/${C}/${path}`, want, payload);
  const get = async (path: string): Promise<Json> => (await send('GET', `/entities/${C}/${path}`, 'ok')).body;

  if (basis === 'GAAP_FV') {
    await send('PATCH', '/policy/policy-set', 'ok', { entity: C, reason: 'r', changes: { accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: true, [USDC]: true } } });
  }

  // ── what the rules say, read from the stored rows ──
  let settings = (await get('periods') as unknown as Periods).settings;
  const today = () => localDay(clock, settings.timezone);
  const months = (): string[] => {
    const all: string[] = [];
    for (let m = settings.firstPeriod; m <= today().slice(0, 7); m = monthPlus(m, 1)) all.push(m);
    return all;
  };
  const isLocked = (month: string) => lockedMonths(db).includes(month);
  const activeMonth = (): string => { const locked = lockedMonths(db); return months().find((m) => !locked.includes(m))!; };
  const hasBooks = (month: string) => BOOKS.some((t) => db.prepare(`SELECT 1 FROM ${t} WHERE entity_id = ? AND period_id = ? LIMIT 1`).get(C, month) !== undefined);
  const priceRow = (coin: string, asOf: string) => (db.prepare(
    'SELECT max(rowid) AS r FROM price_points WHERE entity_id = ? AND coin_type = ? AND as_of = ?',
  ).get(C, coin, asOf) as { r: number | null }).r;

  /** What a revaluation of the month would be made from: the lots held at its end and their latest prices there. */
  const valuationInput = (month: string) => {
    const lots = lotsAt(db, month);
    const coins = [...new Set([...lots.values()].map((l) => l.coin))].sort();
    return {
      held: lots.size > 0,
      unpriced: coins.some((c) => priceRow(c, lastDay(month)) === null),
      input: JSON.stringify([[...lots].map(([id, l]) => `${id} ${l.qty}`).sort(), coins.map((c) => priceRow(c, lastDay(month)))]),
    };
  };
  /** By month, the input of its latest revaluation. */
  const valued = new Map<string, string>();

  /** What still stands in the way of locking a month (design §4, §8). */
  const holding = (month: string): string[] => {
    const decided = (category: string, id: string) => (db.prepare(
      'SELECT state FROM exception_disposition WHERE category = ? AND event_id = ?',
    ).get(category, id) as { state: string } | undefined)?.state;
    const out: string[] = [];
    for (const e of db.prepare('SELECT id, status FROM events WHERE entity_id = ? AND period_id = ? ORDER BY rowid').all(C, month) as Array<{ id: string; status: string }>) {
      if (e.status === 'INGESTED') out.push('unclassified');
      if (e.status === 'NEEDS_REVIEW' && decided('CLASSIFY_REVIEW', e.id) !== 'dismissed') out.push('in review');
      if (['AUTO', 'APPROVED'].includes(e.status) && !['dismissed', 'resolved'].includes(decided('RULES_FAILED', e.id) ?? '')) out.push('unposted');
    }
    const moved = new Set(entriesOf(db).filter((e) => e.month === month && !e.opening)
      .flatMap((e) => e.lines.filter((l) => l.origCoinType && l.origQtyMinor && l.origQtyMinor !== '0').map((l) => `${e.wallet}|${l.origCoinType}`)));
    const explained = new Set((db.prepare(
      "SELECT wallet, coin_type AS coin FROM recon_break_disposition WHERE entity_id = ? AND period_id = ? AND state IN ('resolved', 'dismissed')",
    ).all(C, month) as Array<{ wallet: string; coin: string }>).map((d) => `${d.wallet}|${d.coin}`));
    if ([...moved].some((key) => !explained.has(key))) out.push('unreconciled');
    const { held, input } = valuationInput(month);
    if (held && valued.get(month) !== input) out.push('unvalued');
    return out;
  };

  const workAnswer = (month: string): string => (isLocked(month) ? 'PERIOD_LOCKED' : month !== activeMonth() ? 'PERIOD_NOT_ACTIVE' : 'ok');
  const lockAnswer = (month: string): string => {
    if (isLocked(month)) return 'ILLEGAL_TRANSITION';
    if (month !== activeMonth()) return 'PERIOD_NOT_ACTIVE';
    if (today().slice(0, 7) <= month) return 'PERIOD_NOT_ENDED';
    return holding(month).length > 0 ? 'LIGHTS_NOT_GREEN' : 'ok';
  };
  const reopenAnswer = (month: string): string => {
    if (!isLocked(month)) return 'ILLEGAL_TRANSITION';
    const active = activeMonth();
    return monthPlus(month, 1) !== active || hasBooks(active) ? 'LATER_PERIOD_POSTED' : 'ok';
  };

  // ── what a user can do. A step with nothing to work on is IDLE, and another is chosen ──
  /** The events as they came in: ids are random, so anything picked by the numbers is put in this order first. */
  const arrival = new Map<string, number>();
  const byArrival = <T>(xs: T[], id: (x: T) => string): T[] => [...xs].sort((a, b) => arrival.get(id(a))! - arrival.get(id(b))!);

  const price = async (coinType: string, asOf: string): Promise<string> => {
    const cents = 50 + rng.next(200);
    return (await post('prices', isLocked(asOf.slice(0, 7)) ? 'PERIOD_LOCKED' : 'ok',
      { coinType, asOf, price: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}` })).told;
  };
  const priceBoth = async (asOf: string) => { await price(SUI, asOf); await price(USDC, asOf); };

  const instants = new Set<number>();
  /** An instant in the month, now and then half a day around its start; never later than now, and never the same twice. */
  const instantIn = (month: string): number => {
    const start = Date.parse(`${month}-01`);
    const end = Math.min(Date.parse(`${monthPlus(month, 1)}-01`), clock);
    let t = rng.chance(8) ? start + (rng.pick([-1, 0, 1]) * DAY) / 2 : start + rng.next(Math.max(end - start, 1));
    t = Math.min(t, clock);
    while (instants.has(t)) t -= 1;
    instants.add(t);
    return t;
  };

  async function ingest(into?: string): Promise<string> {
    const active = activeMonth();
    const starting = active === settings.firstPeriod;
    const kind = into === undefined && rng.chance(starting ? 40 : 3) ? 'opening'
      : rng.pick(['receipt', 'receipt', 'receipt', 'sale', 'sale', 'sale', 'sale', 'payment', 'move', 'gas', 'gas', 'rebate'] as const);
    const where = rng.next(100);
    const month = into ?? (kind === 'opening' && rng.chance(80) ? settings.firstPeriod
      : where < 60 ? active : rng.pick(months().filter((m) => where >= 80 || m >= active)));
    const t = instantIn(month);
    const wallet = rng.chance(75) ? '0xw' : '0xw2';
    const units = (max: number) => String(BigInt(1 + rng.next(max)) * UNIT);
    const held = 1 + rng.next(60);
    const over: Json = {
      receipt: { quantityMinor: units(30) },
      sale: {
        eventType: 'SPOT_TRADE_SWAP', economicPurpose: 'SPOT_TRADE_SWAP', quantityMinor: units(10),
        considerationAsset: USDC, considerationQtyMinor: String(1 + rng.next(9)), considerationDecimals: 0,
      },
      payment: { eventType: 'DIGITAL_ASSET_PAYMENT', economicPurpose: 'VENDOR_PAYMENT', quantityMinor: units(5) },
      move: {
        eventType: 'INTERNAL_TRANSFER', economicPurpose: 'INTERNAL_TRANSFER', counterparty: wallet === '0xw' ? '0xw2' : '0xw',
        ownershipChange: false, quantityMinor: units(5),
      },
      gas: { eventType: 'GAS_FEE', economicPurpose: 'NETWORK_FEE', quantityMinor: units(3) },
      rebate: { eventType: 'GAS_FEE', economicPurpose: 'NETWORK_FEE_REBATE', quantityMinor: units(4) },
      opening: { eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', quantityMinor: String(BigInt(held) * UNIT), openingCostMinor: String(rng.chance(10) ? 0 : held * (50 + rng.next(200))) },
    }[kind];
    const day = localDay(t, settings.timezone);
    const falls = day.slice(0, 7);
    const want = falls < settings.firstPeriod ? 'PERIOD_NOT_FOUND' : isLocked(falls) ? 'PERIOD_LOCKED_FOR_DATE'
      : kind === 'opening' && falls !== settings.firstPeriod ? 'OPENING_LOT_NOT_IN_FIRST_PERIOD' : 'ok';
    const { told, body } = await post('events', want, { event: rawEvent(new Date(t).toISOString(), { wallet, ...over }) });
    if (told === 'ok') {
      expect(body.periodId, context()).toBe(falls);
      arrival.set(body.eventId, serial);
      count(`event ${kind}`);
      if (rng.chance(90)) await priceBoth(day); // now and then an event has no price and cannot post
    }
    return told;
  }

  const decide = async (id: string, want: string): Promise<string> => {
    const { j } = db.prepare('SELECT raw_json AS j FROM events WHERE id = ?').get(id) as { j: string };
    const raw = JSON.parse(j) as Json;
    return (await send('POST', `/reviews/${id}/decide`, want, { finalEventType: raw.eventType, finalPurpose: raw.economicPurpose })).told;
  };
  const dismiss = async (exceptionId: string, month: string) => {
    const { told } = await send('POST', `/exceptions/${encodeURIComponent(exceptionId)}/disposition`,
      month > activeMonth() ? 'PERIOD_NOT_ACTIVE' : 'ok', { state: 'dismissed', reasonCode: 'RECLASSIFIED', periodId: month });
    if (told === 'ok') count('dismissed');
  };
  const waiting = async (month?: string) => byArrival(
    (await get(`review-queue${month ? `?periodId=${month}` : ''}`)).events as Array<{ id: string }>, (e) => e.id);
  const undecided = async (month: string) => byArrival(
    ((await get(`exceptions?periodId=${month}`)).exceptions as Json[])
      .filter((e) => e.category !== 'LOW_CONFIDENCE_AUTO' && !['dismissed', 'resolved'].includes(e.disposition?.state)), (e) => e.eventId);

  const anyWith = (month: string | null, ...statuses: string[]) => db.prepare(
    `SELECT 1 FROM events WHERE entity_id = ? AND period_id = ifnull(?, period_id) AND status IN (${statuses.map(() => '?').join(',')}) LIMIT 1`,
  ).get(C, month, ...statuses) !== undefined;
  async function classify(): Promise<unknown> {
    return anyWith(null, 'INGESTED') ? post('ingest', 'ok') : IDLE;
  }
  async function reviewOne(): Promise<unknown> {
    const events = await waiting();
    if (events.length === 0) return IDLE;
    await decide(rng.pick(events).id, 'ok');
    return count('decided');
  }
  async function dismissOne(month: string): Promise<unknown> {
    const open = await undecided(month);
    return open.length > 0 ? dismiss(rng.pick(open).exceptionId, month) : IDLE;
  }
  async function reconcile(month: string, all: boolean): Promise<unknown> {
    const open = ((await get(`reconciliation?periodId=${month}`)).rows as Json[])
      .filter((b) => b.material && !['dismissed', 'resolved'].includes(b.disposition?.state))
      .map((b) => encodeReconBreakId(b.wallet, b.coinType)).sort();
    if (open.length === 0) return IDLE;
    for (const id of all ? open : [rng.pick(open)]) {
      await post(`recon-breaks/${encodeURIComponent(id)}/disposition`, 'ok', { state: 'resolved', reasonCode: 'timing', periodId: month });
      count('reconciled');
    }
    return undefined;
  }
  /** The events already counted as posted from a valued lot. */
  const fromValued = new Set<string>();
  /**
   * Counts, by kind, what has been posted from a valued lot since the last look: the units' release from that lot is a
   * valuation row whose id ends in the reason and the event's id. A TRANSFER_IN row alone would not tell: a move out of a
   * lot with nothing to release writes one too, when the lot it arrives in is valued.
   */
  const countValued = () => {
    for (const e of db.prepare(
      `SELECT DISTINCT e.id AS id, ifnull(e.final_event_type, json_extract(e.raw_json, '$.eventType')) AS type
       FROM events e JOIN lot_valuation v ON v.entity_id = e.entity_id AND v.reason = 'DISPOSAL_RELEASE'
         AND substr(v.id, -length('-DISPOSAL_RELEASE-' || e.id)) = '-DISPOSAL_RELEASE-' || e.id
       WHERE e.entity_id = ?`,
    ).all(C) as Array<{ id: string; type: string }>) {
      const what = VALUED[e.type];
      if (what === undefined || fromValued.has(e.id)) continue;
      fromValued.add(e.id);
      count(what);
    }
  };
  /** How many entries it posted. */
  async function runRules(month: string): Promise<number> {
    const { told, body } = await post('run-rules', workAnswer(month), { periodId: month });
    if (told !== 'ok') return 0;
    count('posted', body.posted);
    countValued();
    return body.posted as number;
  }
  async function postOne(month: string): Promise<unknown> {
    return month === activeMonth() && !anyWith(month, 'AUTO', 'APPROVED') ? IDLE : runRules(month);
  }
  async function revalue(month: string, reprice = true): Promise<void> {
    if (reprice) await priceBoth(lastDay(month));
    const { unpriced, input } = valuationInput(month);
    const work = workAnswer(month);
    const { told } = await post('revaluation/run',
      work !== 'ok' ? work : unpriced ? 'PRICE_MISSING' : valued.get(month) === input ? 'REVAL_ALREADY_CURRENT' : 'ok', { periodId: month });
    if (told === 'ok') { valued.set(month, input); count('revalued'); }
  }

  /** By locked month, what was stored about it when it was locked. */
  const copies = new Map<string, Record<string, unknown[]>>();
  /** A lock is refused exactly while something holds the month, so both answers are checked. */
  async function lock(month: string, how: string, mayReopen = true): Promise<void> {
    const want = lockAnswer(month);
    const left = want === 'LIGHTS_NOT_GREEN' ? holding(month) : [];
    trail.push(`#${step} ${how} lock of ${month}, held by [${left.join(', ')}]`);
    const watched = month === activeMonth();
    const unfinished = watched ? holding(month).filter((h) => ['unclassified', 'in review', 'unposted'].includes(h)) : [];
    const lights = watched ? (await get(`close-cockpit?periodId=${month}`)).lights as Json[] : [];
    await post('period/lock', want, { periodId: month });
    // What the person locking was shown: the journal's own light is red over any event that is not done with.
    if (watched) {
      expect(lights.find((l) => l.key === 'je')?.status, `journal light of ${month}, left: [${unfinished.join(', ')}]\n${context()}`)
        .toBe(unfinished.length > 0 ? 'red' : 'green');
    }
    if (left.length > 0) {
      count(`${how} lock refused`);
      const reasons = new Set(left);
      if (reasons.size === 1) count(`lock refused only for ${left[0]}`); // nothing else would have stopped it
    }
    if (want !== 'ok') return;
    copies.set(month, copyOf(db, month));
    count('locked');
    count(`${how} lock locked`);
    if (!mayReopen) return;
    // Right after a lock nothing is booked in the next month, which is when a reopen can still be had.
    if (rng.chance(60)) await requestReopen(month, rng.chance(15));
    else if (rng.chance(40)) await requestReopen(rng.pick(lockedMonths(db)), false);
  }

  const endMonth = (month: string) => {
    const ended = Date.parse(lastDay(month)) + 2 * DAY; // past local midnight in every zone used here
    if (clock < ended) setClock(ended);
  };
  /** The steps the product allows for finishing the active month, except the one left out. */
  async function finish(month: string, leaveOut?: Phase): Promise<void> {
    endMonth(month);
    if (leaveOut !== 'classify') await post('ingest', 'ok');
    if (leaveOut !== 'review') {
      for (const { id } of await waiting(month)) {
        if (rng.chance(20)) await dismiss(`CLASSIFY_REVIEW:${id}`, month); // a duplicate: it stays in review for good
        else if (await decide(id, 'ok') === 'ok') count('decided');
      }
    }
    for (const { j } of db.prepare('SELECT raw_json AS j FROM events WHERE entity_id = ? AND period_id = ? ORDER BY rowid').all(C, month) as Array<{ j: string }>) {
      const raw = JSON.parse(j) as Json;
      if (raw.eventType === 'REVALUATION_RUN') continue;
      const asOf = localDay(Date.parse(raw.eventTime), settings.timezone);
      for (const coin of [SUI, USDC]) if (priceRow(coin, asOf) === null) await price(coin, asOf);
    }
    // Until nothing more posts: a sale dated before the units it takes finds them only in the next run.
    if (leaveOut !== 'post') while (await runRules(month) > 0);
    if (leaveOut !== 'settle') {
      for (const e of await undecided(month)) if (e.category === 'RULES_FAILED') await dismiss(e.exceptionId, month);
    }
    if (leaveOut !== 'revalue') await revalue(month);
    if (leaveOut !== 'reconcile') await reconcile(month, true);
  }
  /** The active month is closed by the steps the product allows. Failing to is a finding: the company would be stuck. */
  async function close(mayReopen = true): Promise<string> {
    const month = activeMonth();
    await finish(month);
    expect(holding(month), `${month} still cannot be closed\n${context()}`).toEqual([]);
    await lock(month, 'closing', mayReopen);
    return month;
  }
  /** A close that must end with the month locked, whatever state the walk has left the books in. */
  async function mustClose(what: 'forced' | 'final'): Promise<void> {
    const month = await close(false);
    expect(isLocked(month), `the ${what} close did not lock ${month}\n${context()}`).toBe(true);
    count(`${what} close`);
  }
  /** The same with one thing left undone, or with an event that comes in at the last moment. */
  async function uncleanClose(): Promise<void> {
    const month = activeMonth();
    const left = rng.pick([...PHASES, 'late event', 'late event'] as const);
    await finish(month, left === 'late event' ? undefined : left);
    if (left === 'late event') {
      await ingest(month);
      if (rng.chance(65)) await post('ingest', 'ok');
    }
    await lock(month, 'unclean');
  }
  /** Somebody locks the month as soon as it is over without looking at what is open, at most with its revaluation run. */
  async function earlyLock(): Promise<void> {
    const month = activeMonth();
    endMonth(month);
    if (rng.chance(50)) await revalue(month);
    await lock(month, 'early');
  }

  const requests: Array<{ id: string; month: string; step: number }> = [];
  async function approve(request: (typeof requests)[number]): Promise<void> {
    const { month } = request;
    const want = reopenAnswer(month);
    const late = request.step < step ? 'later' : 'immediate';
    await post(`period/reopen-requests/${request.id}/approve`, want);
    if (want === 'ok') {
      copies.delete(month);
      count(`${late} approval reopened`);
      return;
    }
    if (monthPlus(month, 1) === activeMonth()) count(`${late} approval refused over a new posting`);
    else count(`${late} approval refused, a month was locked since`);
    if (rng.chance(50)) requests.push(request); // still open: it may be tried again
  }
  async function requestReopen(month: string, approveNow: boolean): Promise<void> {
    const open = db.prepare("SELECT 1 FROM reopen_request WHERE entity_id = ? AND period_id = ? AND status = 'OPEN'").get(C, month) !== undefined;
    const possible = reopenAnswer(month);
    const { told, body } = await post('period/reopen-requests', possible === 'ok' && open ? 'REOPEN_REQUEST_EXISTS' : possible,
      { periodId: month, restatementReason: 'late invoice', reasonCode: 'ERROR_CORRECTION' });
    if (told === 'LATER_PERIOD_POSTED' && !hasBooks(activeMonth())) count('reopen of an earlier month refused, nothing posted');
    if (told !== 'ok') return;
    const request = { id: body.request.id as string, month, step };
    if (approveNow) await approve(request);
    else requests.push(request);
  }
  async function askReopen(): Promise<void> {
    const locked = lockedMonths(db);
    await requestReopen(locked.length > 0 && rng.chance(90) ? (rng.chance(50) ? locked.at(-1)! : rng.pick(locked)) : rng.pick(months()), false);
  }
  async function approveWaiting(): Promise<unknown> {
    return requests.length > 0 ? approve(requests.shift()!) : IDLE;
  }

  /** Something new for a month that is locked. */
  async function writeIntoLocked(): Promise<unknown> {
    const locked = lockedMonths(db);
    if (locked.length === 0) return IDLE;
    const month = rng.pick(locked);
    const inReview = byArrival(db.prepare(
      "SELECT e.id FROM events e JOIN period_lock l ON l.entity_id = e.entity_id AND l.period_id = e.period_id AND l.status = 'LOCKED' WHERE e.entity_id = ? AND e.status = 'NEEDS_REVIEW'",
    ).all(C) as Array<{ id: string }>, (e) => e.id);
    const kind = rng.pick(['event', 'price', ...(inReview.length > 0 ? ['type decision'] as const : [])] as const);
    if (kind === 'event') { if (await ingest(month) === 'PERIOD_LOCKED_FOR_DATE') count('locked month refused event'); }
    if (kind === 'price') { if (await price(SUI, rng.chance(50) ? lastDay(month) : `${month}-15`) === 'PERIOD_LOCKED') count('locked month refused price'); }
    if (kind === 'type decision') { if (await decide(rng.pick(inReview).id, 'PERIOD_LOCKED') === 'PERIOD_LOCKED') count('locked month refused type decision'); }
    return undefined;
  }
  /** What is open in a month whose turn has not come may be seen, not decided. */
  async function decideLater(): Promise<unknown> {
    for (const month of months().filter((m) => m > activeMonth())) {
      const open = await undecided(month);
      if (open.length === 0) continue;
      await dismiss(rng.pick(open).exceptionId, month);
      return count('later month refused decision');
    }
    return IDLE;
  }

  /** By hours, days or to a month's edge; now and then by weeks, so that the books fall behind and later months fill up. */
  const moveClock = () => {
    const next = Date.parse(`${monthPlus(today().slice(0, 7), 1)}-01`);
    const to = rng.pick([
      clock + rng.next(DAY), clock + (1 + rng.next(12)) * DAY, clock + (20 + rng.next(40)) * DAY, next + rng.pick([-1, 0]) * DAY / 2,
    ]);
    setClock(Math.max(to, clock));
  };
  async function changeSettings(): Promise<void> {
    const change = rng.pick([
      { timezone: rng.pick(ZONES) }, { fiscalYearStartMonth: rng.pick([1, 4, 7]) }, { firstPeriod: monthPlus(today().slice(0, 7), -rng.next(4)) },
    ]);
    const fixed = months().some(hasBooks) || db.prepare('SELECT 1 FROM period_lock WHERE entity_id = ?').get(C) !== undefined;
    const { told, body } = await send('PATCH', `/entities/${C}/period-settings`,
      fixed ? 'PERIOD_SETTINGS_FIXED' : ['ok', 'VALIDATION', 'PERIOD_NOT_FOUND', 'OPENING_LOT_NOT_IN_FIRST_PERIOD'], change);
    if (told === 'ok') { settings = (body as unknown as Periods).settings; count('settings changed'); }
  }

  // ── what must hold after every step ──
  async function check(): Promise<void> {
    const ids = months();
    const active = activeMonth();
    const locked = lockedMonths(db);
    // (1) the locked months are the first ones, and the one after them is the only one being worked on
    expect(locked, `locked months are not the first ones\n${context()}`).toEqual(ids.slice(0, locked.length));
    const listed = await get('periods') as unknown as Periods;
    expect(listed.periods.map((p) => [p.periodId, p.status]), context())
      .toEqual(ids.map((id, i) => [id, i < locked.length ? 'LOCKED' : i === locked.length ? 'ACTIVE' : 'FUTURE']));
    expect(listed.activePeriodId, context()).toBe(active);
    // (2) a locked month is what it was when it was locked
    expect([...copies.keys()].sort(), `locked months and the copies taken at their locks\n${context()}`).toEqual(locked);
    for (const [month, copy] of copies) {
      const stored = copyOf(db, month);
      for (const what of Object.keys(copy)) expect(stored[what], `${what} of the locked month ${month} changed\n${context()}`).toEqual(copy[what]);
    }
    // (3) nothing is booked after the active month
    for (const table of BOOKS) {
      const later = db.prepare(`SELECT DISTINCT period_id AS p FROM ${table} WHERE entity_id = ? AND period_id > ?`).all(C, active);
      expect(later, `${table} has rows after the active month ${active}\n${context()}`).toEqual([]);
    }
    // (4) the reports: every month's trial balance is the journal's own sums, and the lots are carried at what the ledger says
    const entries = entriesOf(db);
    const credited = new Set((db.prepare("SELECT name FROM accounts WHERE entity_id = ? AND class IN ('liability', 'equity', 'income')").all(C) as Array<{ name: string }>).map((a) => a.name));
    for (const id of ids) {
      const sums = new Map<string, { opening: bigint; debit: bigint; credit: bigint }>();
      for (const e of entries) {
        if (e.month > id) continue;
        for (const l of e.lines) {
          const s = sums.get(l.account) ?? { opening: 0n, debit: 0n, credit: 0n };
          sums.set(l.account, s);
          if (e.month < id || e.opening) s.opening += netOf(l); // an opening lot is what the company had before
          else if (l.side === 'DEBIT') s.debit += BigInt(l.amountMinor);
          else s.credit += BigInt(l.amountMinor);
        }
      }
      const tb = await get(`trial-balance?from=${id}&to=${id}`);
      const shown = (tb.rows as Json[]).map((r) => [r.account, r.openingMinor, r.debitMinor, r.creditMinor, r.closingMinor]);
      const summed = [...sums].map(([account, s]) => {
        const sign = credited.has(account) ? -1n : 1n;
        return [account, String(sign * s.opening), String(s.debit), String(s.credit), String(sign * (s.opening + s.debit - s.credit))];
      });
      expect(shown.sort(), `trial balance of ${id} is not the sum of its journal entries\n${context()}`).toEqual(summed.sort());
      const all = [...sums.values()];
      expect(all.reduce((t, s) => t + s.debit - s.credit, 0n), `${id} does not balance\n${context()}`).toBe(0n);
      expect(tb.tieOut.balanced, `trial balance of ${id}: ${JSON.stringify(tb.tieOut)}\n${context()}`).toBe(true);
      const rf = await get(`roll-forward?from=${id}&to=${id}`);
      expect(rf.identitiesOk, `roll-forward ${id}: ${JSON.stringify(rf)}\n${context()}`).toBe(true);
      expect(rf.notApplicable, context()).toBe(basis === 'IFRS_COST');
    }
    const ledger = new Map<string, bigint>();
    const gas = new Map<number, bigint>();
    for (const e of entries) {
      const year = Number(e.month.slice(0, 4)) - (Number(e.month.slice(5)) < settings.fiscalYearStartMonth ? 1 : 0);
      for (const l of e.lines) {
        if (l.account === 'DigitalAssets') ledger.set(l.origCoinType!, (ledger.get(l.origCoinType!) ?? 0n) + netOf(l));
        if (l.account === 'GasFeeExpense') gas.set(year, (gas.get(year) ?? 0n) + netOf(l));
      }
    }
    const lots = lotsAt(db, ids.at(-1)!);
    const carried = new Map<string, bigint>();
    for (const [id, lot] of lots) {
      expect(lot.qty > 0n && lot.cost >= 0n, `lot ${id} holds ${lot.qty} at ${lot.cost}\n${context()}`).toBe(true);
      const revalued = (db.prepare('SELECT delta_minor AS d FROM lot_valuation WHERE entity_id = ? AND lot_id = ? AND superseded_by IS NULL').all(C, id) as Array<{ d: string }>)
        .reduce((s, v) => s + BigInt(v.d), 0n);
      carried.set(lot.coin, (carried.get(lot.coin) ?? 0n) + lot.cost + revalued);
    }
    for (const coin of new Set([...ledger.keys(), ...carried.keys()])) {
      expect(carried.get(coin) ?? 0n, `lots and ledger disagree on ${coin}\n${context()}`).toBe(ledger.get(coin) ?? 0n);
    }
    for (const [year, spent] of gas) expect(spent >= 0n, `fiscal year ${year} offsets more gas than it spent: ${spent}\n${context()}`).toBe(true);
    // (1) again, from outside: a month other than the active one takes nothing
    const others = ids.filter((id) => id !== active);
    const all = step % 25 === 0;
    for (const id of all ? others : others.length > 0 ? [rng.pick(others)] : []) {
      for (const path of all ? ['run-rules', 'revaluation/run', 'period/lock'] : [rng.pick(['run-rules', 'revaluation/run', 'period/lock'])]) {
        const before = booksOf(db);
        await post(path, path === 'period/lock' ? lockAnswer(id) : workAnswer(id), { periodId: id });
        expect(booksOf(db), context()).toBe(before);
      }
    }
  }

  const anyMonth = () => (rng.chance(75) ? activeMonth() : rng.pick(months()));
  const STEP_KINDS: Array<[string, number, () => Promise<unknown>]> = [
    ['ingest', 28, () => ingest()],
    ['classify', 8, classify],
    ['decide', 8, reviewOne],
    ['post', 8, () => postOne(anyMonth())],
    ['revalue', 6, () => revalue(anyMonth(), rng.chance(70))],
    ['dismiss', 4, () => dismissOne(anyMonth())],
    ['reconcile', 5, () => reconcile(anyMonth(), rng.chance(50))],
    ['lock', 4, () => lock(anyMonth(), 'plain')],
    ['early lock', 10, earlyLock],
    ['unclean close', 11, uncleanClose],
    ['close', 3, () => close()],
    ['ask reopen', 4, askReopen],
    ['approve reopen', 24, approveWaiting],
    ['write into locked', 6, writeIntoLocked],
    ['decide later month', 8, decideLater],
    ['settings', 2, changeSettings],
    ['clock', 11, async () => moveClock()],
  ];
  // The first steps only bring data in and move the settings around: once anything is booked the settings are fixed.
  const EARLY = new Set(['ingest', 'classify', 'decide', 'settings', 'clock']);
  const choose = () => {
    const open = step > 20 ? STEP_KINDS
      : STEP_KINDS.filter(([kind]) => EARLY.has(kind)).map(([kind, weight, run]) => [kind, kind === 'settings' ? 15 : weight, run] as (typeof STEP_KINDS)[number]);
    let n = rng.next(open.reduce((s, [, w]) => s + w, 0));
    return open.find(([, w]) => (n -= w) < 0)!;
  };

  /** Everything but the clock: whether a step did anything. */
  const stored = () => everything(db) + JSON.stringify(['exception_disposition', 'recon_break_disposition'].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  for (step = 1; step <= steps; step++) {
    const [data, at] = [stored(), clock];
    for (let done = false; !done;) {
      const [kind, , run] = choose();
      done = await run() !== IDLE;
      if (done) count(`step ${kind}`);
    }
    if (stored() !== data || clock !== at) count('steps that changed something');
    await check();
    if (step % 75 === 0) { await mustClose('forced'); await check(); }
  }
  await mustClose('final');
  await check();
  count('opening lots posted', (db.prepare(
    "SELECT count(DISTINCT e.id) AS n FROM events e JOIN lot_movement m ON m.event_id = e.id WHERE e.entity_id = ? AND e.final_event_type = 'OPENING_LOT'",
  ).get(C) as { n: number }).n);
  count('rebates posted', (db.prepare(
    "SELECT count(DISTINCT e.id) AS n FROM events e JOIN journal_entries j ON j.event_id = e.id WHERE e.entity_id = ? AND json_extract(e.raw_json, '$.economicPurpose') = 'NETWORK_FEE_REBATE'",
  ).get(C) as { n: number }).n);
  // A sale out of a lot whose value was changed by a revaluation takes its share of the change along.
  count('sales out of revalued lots', (db.prepare(
    "SELECT count(DISTINCT je_id) AS n FROM lot_valuation WHERE entity_id = ? AND reason = 'DISPOSAL_RELEASE'",
  ).get(C) as { n: number }).n);
  await app.close();
  return { tally, months: months().length, locked: lockedMonths(db).length };
}

/** The events that were refused while they drew on a valued lot (design 1c-B2), and what each is counted as. */
const VALUED: Record<string, string | undefined> = { GAS_FEE: 'valued gas', DIGITAL_ASSET_PAYMENT: 'valued payment', INTERNAL_TRANSFER: 'valued move' };

/** The states the walk is for, and how often it must at least reach each. A walk that stops reaching one proves nothing about it. */
const FLOORS: ReadonlyArray<[string, number]> = [
  ['steps that changed something', 150], ['posted', 20], ['revalued', 5], ['decided', 3], ['dismissed', 3], ['reconciled', 3],
  ['settings changed', 1], ['opening lots posted', 1], ['rebates posted', 1], ['sales out of revalued lots', 1],
  ['forced close', 4], ['final close', 1],
  ['unclean lock refused', 1], ['lock refused only for unclassified', 1], ['lock refused only for in review', 1], ['lock refused only for unposted', 1],
  ['later approval reopened', 1], ['later approval refused over a new posting', 1], ['reopen of an earlier month refused, nothing posted', 1],
  ['locked month refused event', 1], ['locked month refused price', 1], ['locked month refused type decision', 1], ['later month refused decision', 1],
];

describe(`monkey: ${STEPS} random steps over several months`, () => {
  const tallies: Array<Record<string, number>> = [];
  it.each([['IFRS_COST', 20261228], ['GAAP_FV', 1225]] as const)('%s, seed %i', async (basis, seed) => {
    const { tally, months, locked } = await monkey(basis, seed);
    console.log(`[monkey.periods] ${basis} seed ${seed}: ${months} months, ${locked} locked ${JSON.stringify(tally)}`);
    tallies.push(tally);
    // A lock outside the full closing sequence that found nothing in its way.
    expect(['plain', 'early', 'unclean'].reduce((n, how) => n + (tally[`${how} lock locked`] ?? 0), 0), 'random locks that locked').toBeGreaterThanOrEqual(1);
    for (const [what, least] of FLOORS) expect(tally[what] ?? 0, what).toBeGreaterThanOrEqual(least);
  }, 120_000);

  // Over both walks together: one basis need not meet all three. That nothing was refused for a valued lot shows nothing,
  // as the reason is gone; only an event posted from one does.
  it('gas, payments and moves were posted from valued lots', () => {
    for (const what of Object.values(VALUED) as string[]) {
      expect(tallies.reduce((n, t) => n + (t[what] ?? 0), 0), what).toBeGreaterThan(0);
    }
  });
});
