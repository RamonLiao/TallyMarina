/**
 * Monkey tests: one month is worked on at a time (design 1c §4, the five attack vectors of §10).
 * WHY: a posting, a revaluation or a lock in the wrong month gives wrong books with nothing on screen to say so, and a
 * month that can never be closed stops the company for good. So hostile requests are aimed at the rules one by one, and
 * then a fixed random sequence of everything a user can do is run, checking after every step that:
 *   (1) the locked months are the first ones, and nothing but the month after them takes a posting, revaluation or lock;
 *   (2) nothing in a locked month changes, and a month is locked only with every event posted or decided;
 *   (3) no month later than the active one has anything posted;
 *   (4) every month's trial balance balances, the roll-forward ties out, and the lots held are carried at what the
 *       ledger says, and no fiscal year offsets more gas than it spent;
 *   (5) no request answers 5xx;
 * and, now and then and at the end, that the active month really can be closed by steps the product allows.
 */
import { describe, it, expect } from 'vitest';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { buildTestApp, addTestMember, type TestApp } from './helpers/app.js';
import { TEST_NOW } from './helpers/auth.js';
import { C, monthsOf, SUI } from './helpers/month.js';
import { registerTestAsset } from './helpers/registerTestAsset.js';
import { withPeriods } from './helpers/periods.js';
import { canonicalCoinType } from '../src/assets/normalize.js';
import { insertEntity } from '../src/store/entityStore.js';
import { localDate } from '../src/period/calendar.js';
import { foldAllRemainingLots } from '../src/store/lotMovementStore.js';
import { foldValuationStates } from '../src/store/revaluationStore.js';
import { getDisposition } from '../src/store/dispositionStore.js';
import { SESSION_ABSOLUTE_MS } from '../src/auth/session.js';
import { encodeReconBreakId } from '../src/reconciliation/breakId.js';
import type { GeminiClient } from '../src/ai/geminiClient.js';
import type { Db } from '../src/store/db.js';

const USDC = canonicalCoinType('0xbeef::usdc::USDC');
// Whole SUI: with prices in cents, a smaller quantity can be worth a fraction of a cent, which the engine refuses.
const UNIT = 1_000_000_000n;

/** A fixed sequence of numbers (LCG), so that a failure can be run again. */
function numbers(seed: number) {
  const next = (max: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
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

/** Every refusal a random step may meet. Anything else is a finding. */
const ALLOWED = new Set([
  'PERIOD_NOT_ENDED', 'PERIOD_NOT_ACTIVE', 'PERIOD_LOCKED', 'PERIOD_LOCKED_FOR_DATE', 'LATER_PERIOD_POSTED',
  'LIGHTS_NOT_GREEN', 'ILLEGAL_TRANSITION', 'PERIOD_SETTINGS_FIXED', 'PERIOD_NOT_FOUND', 'VALIDATION',
  'OPENING_LOT_NOT_IN_FIRST_PERIOD', 'REVAL_STALE', 'REVAL_ALREADY_CURRENT', 'PRICE_MISSING', 'REOPEN_REQUEST_EXISTS',
  'REOPEN_REQUEST_NOT_OPEN',
]);

const ZONES = ['UTC', 'Asia/Taipei', 'America/New_York', 'Pacific/Auckland'];
const DAY = 86_400_000;
const STEPS = 300;
const FINAL_CLOCK = TEST_NOW;

interface Month { periodId: string; startDate: string; endDate: string; status: 'LOCKED' | 'ACTIVE' | 'FUTURE' }
interface Periods { settings: { timezone: string; firstPeriod: string; fiscalYearStartMonth: number; editable: boolean }; activePeriodId: string; periods: Month[] }
type Basis = 'IFRS_COST' | 'GAAP_FV';

async function monkey(basis: Basis, seed: number, steps: number = STEPS) {
  const rng = numbers(seed);
  const client: GeminiClient = {
    async generateJson(_model: string, prompt: string) {
      const read = (key: string) => new RegExp(`"${key}"\\s*:\\s*"([A-Za-z_]+)"`).exec(prompt)?.[1];
      return {
        eventType: read('eventType') ?? 'DIGITAL_ASSET_RECEIPT', economicPurpose: read('economicPurpose') ?? 'X',
        counterparty: null, confidence: rng.chance(75) ? 0.92 : 0.5, reasoning: 'r',
      } as never;
    },
  };
  const app = await buildTestApp(false, client);
  const db = app._db;
  /** The clock moves by days; the test's session is kept alive across it. */
  const setClock = (at: number) => {
    app._auth.setNow(at);
    db.prepare('UPDATE session SET last_seen_at = ?, expires_at = ?').run(at, at + SESSION_ABSOLUTE_MS);
  };
  setClock(Date.parse('2026-02-20T12:00:00Z'));
  monthsOf(app, { first: '2026-01', timezone: 'America/New_York' });
  registerTestAsset(db, C, USDC, 0);

  const trail: string[] = [];
  let step = 0;
  const context = () => `${basis}, seed ${seed}, step ${step}\n${trail.slice(-40).join('\n')}`;
  const tally: Record<string, number> = {};
  const count = (key: string, by = 1) => { tally[key] = (tally[key] ?? 0) + by; };

  async function send(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Json): Promise<LightMyRequestResponse> {
    const r = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    if (method !== 'GET') trail.push(`#${step} ${method} ${url} ${JSON.stringify(payload ?? {})} -> ${r.statusCode} ${code(r) ?? ''}`);
    expect(r.statusCode, `5xx: ${method} ${url} ${r.body}\n${context()}`).toBeLessThan(500);
    if (r.statusCode >= 400) {
      expect(ALLOWED.has(code(r) ?? ''), `unexpected refusal ${r.statusCode} ${r.body}\n${context()}`).toBe(true);
      count(`refused ${code(r)}`);
    }
    return r;
  }
  const post = (path: string, payload: Json = {}) => send('POST', `/entities/${C}/${path}`, payload);
  const get = async (path: string): Promise<Json> => {
    const r = await send('GET', `/entities/${C}/${path}`);
    expect(r.statusCode, `GET ${path} ${r.body}\n${context()}`).toBe(200);
    return r.json() as Json;
  };
  const periods = async () => await get('periods') as unknown as Periods;

  if (basis === 'GAAP_FV') {
    const r = await send('PATCH', '/policy/policy-set', { entity: C, reason: 'r', changes: { accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: true, [USDC]: true } } });
    expect(r.statusCode, r.body).toBe(200);
  }

  let now = await periods();
  const requests: string[] = [];
  const tz = () => now.settings.timezone;
  const dateOf = (instant: number) => localDate(new Date(instant).toISOString(), tz());

  const price = async (coinType: string, asOf: string) => {
    const cents = 50 + rng.next(200);
    await post('prices', { coinType, asOf, price: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}` });
  };
  const priceBoth = async (asOf: string) => { await price(SUI, asOf); await price(USDC, asOf); };

  /** An instant in one of the company's months: mostly the active one, sometimes on a boundary, a locked or a later one. */
  const eventInstant = (): number => {
    const month = rng.chance(70) ? now.periods.find((p) => p.status === 'ACTIVE')! : rng.pick(now.periods);
    const start = Date.parse(`${month.startDate}T00:00:00Z`);
    const days = Number(month.endDate.slice(8));
    const t = rng.chance(5) ? start + rng.pick([-1, 0, 1]) * DAY / 2 : start + rng.next(days) * DAY + rng.next(DAY);
    return Math.min(t, app._auth.now());
  };

  async function ingest(): Promise<void> {
    const t = eventInstant();
    const wallet = rng.chance(75) ? '0xw' : '0xw2';
    const units = (max: number) => String(BigInt(1 + rng.next(max)) * UNIT);
    const kind = rng.pick(['receipt', 'receipt', 'receipt', 'sale', 'sale', 'payment', 'move', 'gas', 'gas', 'rebate', 'opening'] as const);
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
      opening: { eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', quantityMinor: units(100), openingCostMinor: String(rng.next(2000)) },
    }[kind];
    const r = await post('events', { event: rawEvent(new Date(t).toISOString(), { wallet, ...over }) });
    if (r.statusCode === 201) {
      count(`event ${kind}`);
      if (rng.chance(90)) await priceBoth(dateOf(t)); // now and then an event has no price and cannot post
    }
  }

  async function decide(periodId?: string): Promise<void> {
    const waiting = (await get(`review-queue${periodId ? `?periodId=${periodId}` : ''}`)).events as Json[];
    if (waiting.length === 0) return;
    for (const ev of periodId ? waiting : [rng.pick(waiting)]) {
      const raw = JSON.parse((db.prepare('SELECT raw_json AS j FROM events WHERE id = ?').get(ev.id) as { j: string }).j) as Json;
      const r = await send('POST', `/reviews/${ev.id}/decide`, { finalEventType: raw.eventType, finalPurpose: raw.economicPurpose });
      if (r.statusCode === 200) count('decided');
    }
  }

  async function dismiss(periodId: string, all: boolean): Promise<void> {
    const open = ((await get(`exceptions?periodId=${periodId}`)).exceptions as Json[])
      .filter((e) => e.category !== 'LOW_CONFIDENCE_AUTO' && !['dismissed', 'resolved'].includes(e.disposition?.state));
    if (open.length === 0) return;
    for (const e of all ? open : [rng.pick(open)]) {
      const r = await send('POST', `/exceptions/${encodeURIComponent(e.exceptionId)}/disposition`,
        { state: 'dismissed', reasonCode: 'RECLASSIFIED', periodId });
      if (r.statusCode === 200) count('dismissed');
    }
  }

  async function reconcile(periodId: string, all: boolean): Promise<void> {
    const open = ((await get(`reconciliation?periodId=${periodId}`)).rows as Json[])
      .filter((b) => b.material && !['dismissed', 'resolved'].includes(b.disposition?.state));
    if (open.length === 0) return;
    for (const b of all ? open : [rng.pick(open)]) {
      const r = await post(`recon-breaks/${encodeURIComponent(encodeReconBreakId(b.wallet, b.coinType))}/disposition`,
        { state: 'resolved', reasonCode: 'timing', periodId });
      if (r.statusCode === 200) count('reconciled');
    }
  }

  async function runRules(periodId: string): Promise<LightMyRequestResponse> {
    const r = await post('run-rules', { periodId });
    if (r.statusCode === 200) count('posted', (r.json() as { posted: number }).posted);
    return r;
  }
  async function revalue(periodId: string): Promise<LightMyRequestResponse> {
    const month = now.periods.find((p) => p.periodId === periodId);
    if (month) await priceBoth(month.endDate);
    const r = await post('revaluation/run', { periodId });
    if (r.statusCode === 201) count('revalued');
    return r;
  }

  /** At the moment of a lock: nothing in the month is left to be done. */
  const lockedCleanly = async (periodId: string) => {
    const rows = db.prepare('SELECT id, status FROM events WHERE entity_id = ? AND period_id = ?').all(C, periodId) as Array<{ id: string; status: string }>;
    const left = rows.filter((e) => e.status === 'INGESTED'
      || (e.status === 'NEEDS_REVIEW' && getDisposition(db, 'CLASSIFY_REVIEW', e.id)?.state !== 'dismissed')
      || (['AUTO', 'APPROVED'].includes(e.status) && !['dismissed', 'resolved'].includes(getDisposition(db, 'RULES_FAILED', e.id)?.state ?? '')));
    expect(left, `${periodId} was locked over unfinished events\n${context()}`).toEqual([]);
  };
  async function lock(periodId: string): Promise<LightMyRequestResponse> {
    const r = await post('period/lock', { periodId });
    if (r.statusCode === 200) { count('locked'); await lockedCleanly(periodId); }
    return r;
  }

  /**
   * The active month is closed by the steps the product allows. Failing to is a finding: the company would be stuck.
   * In a hurry, nothing is posted first: the lock may then be refused, and must be if anything is left unbooked.
   */
  async function close(hurried = false): Promise<void> {
    now = await periods();
    const periodId = now.activePeriodId;
    const month = now.periods.find((p) => p.periodId === periodId)!;
    const ended = Date.parse(`${month.endDate}T00:00:00Z`) + 2 * DAY; // past local midnight in every zone used here
    if (app._auth.now() < ended) {
      if (ended > FINAL_CLOCK) return; // the test's clock has run out: the month has not ended
      setClock(ended);
      trail.push(`#${step} clock -> ${new Date(ended).toISOString()}`);
      now = await periods();
    }
    await post('ingest');
    await decide(periodId);
    // What is still waiting for review cannot be approved (a misplaced opening lot): it is dismissed.
    await dismiss(periodId, true);
    for (const ev of db.prepare('SELECT raw_json AS j FROM events WHERE entity_id = ? AND period_id = ?').all(C, periodId) as Array<{ j: string }>) {
      const asOf = localDate((JSON.parse(ev.j) as Json).eventTime, tz());
      for (const coin of [SUI, USDC]) {
        if (!db.prepare('SELECT 1 FROM price_points WHERE entity_id = ? AND coin_type = ? AND as_of = ?').get(C, coin, asOf)) await price(coin, asOf);
      }
    }
    if (!hurried) {
      if ((await runRules(periodId)).statusCode === 409) { // REVAL_STALE: the month has to be revalued first
        await revalue(periodId);
        await runRules(periodId);
      }
      await dismiss(periodId, true);
    }
    await revalue(periodId);
    await reconcile(periodId, true);
    const r = await lock(periodId);
    if (hurried) return;
    expect(r.statusCode, `the active month ${periodId} cannot be closed: ${r.body}\n${context()}`).toBe(200);
    count('closed');
    // Right after a close nothing is booked in the next month, which is when a reopen can still be had.
    if (rng.chance(25)) await requestReopen(periodId, true);
  }

  const snapshots = new Map<string, string>();
  async function check(): Promise<void> {
    now = await periods();
    const ids = now.periods.map((p) => p.periodId);
    const locked = lockedMonths(db);
    // (1) the locked months are the first ones and exactly one month is active: the one after them
    expect(locked, `locked months are not the first ones\n${context()}`).toEqual(ids.slice(0, locked.length));
    expect(now.periods.map((p) => p.status), context())
      .toEqual(ids.map((_, i) => (i < locked.length ? 'LOCKED' : i === locked.length ? 'ACTIVE' : 'FUTURE')));
    expect(now.activePeriodId, context()).toBe(ids[locked.length]);
    // (2) a locked month's books are what they were when it was locked
    for (const id of [...snapshots.keys()]) if (!locked.includes(id)) snapshots.delete(id);
    for (const id of locked) {
      const books = booksOf(db, id);
      if (!snapshots.has(id)) snapshots.set(id, books);
      expect(books, `locked month ${id} changed\n${context()}`).toBe(snapshots.get(id));
    }
    // (3) nothing is booked after the active month
    for (const table of BOOKS) {
      const later = db.prepare(`SELECT DISTINCT period_id AS p FROM ${table} WHERE entity_id = ? AND period_id > ?`).all(C, now.activePeriodId);
      expect(later, `${table} has rows after the active month ${now.activePeriodId}\n${context()}`).toEqual([]);
    }
    // (4) the reports
    for (const id of ids) {
      const tb = await get(`trial-balance?from=${id}&to=${id}`);
      expect(tb.tieOut.failures, `trial balance ${id}\n${context()}`).toEqual([]);
      expect(tb.tieOut.balanced).toBe(true);
      const rf = await get(`roll-forward?from=${id}&to=${id}`);
      expect(rf.identitiesOk, `roll-forward ${id}: ${JSON.stringify(rf)}\n${context()}`).toBe(true);
      expect(rf.notApplicable, context()).toBe(basis === 'IFRS_COST');
    }
    const ledger = new Map<string, bigint>();
    const gas = new Map<number, bigint>();
    const fyStart = now.settings.fiscalYearStartMonth;
    for (const row of db.prepare('SELECT je_json AS j, period_id AS p FROM journal_entries WHERE entity_id = ?').all(C) as Array<{ j: string; p: string }>) {
      const year = Number(row.p.slice(0, 4)) - (Number(row.p.slice(5)) < fyStart ? 1 : 0);
      for (const l of (JSON.parse(row.j) as Json).lines as Json[]) {
        const net = l.side === 'DEBIT' ? BigInt(l.amountMinor) : -BigInt(l.amountMinor);
        if (l.account === 'DigitalAssets') ledger.set(l.origCoinType, (ledger.get(l.origCoinType) ?? 0n) + net);
        if (l.account === 'GasFeeExpense') gas.set(year, (gas.get(year) ?? 0n) + net);
      }
    }
    const lots = foldAllRemainingLots(db, C);
    const valued = foldValuationStates(db, C, lots.map((l) => l.lotId), basis);
    const carried = new Map<string, bigint>();
    for (const l of lots) {
      carried.set(l.coinType, (carried.get(l.coinType) ?? 0n) + BigInt(l.costMinor) + BigInt(valued[l.lotId]?.cumulativeDeltaMinor ?? '0'));
    }
    for (const coin of new Set([...ledger.keys(), ...carried.keys()])) {
      expect(carried.get(coin) ?? 0n, `lots and ledger disagree on ${coin}\n${context()}`).toBe(ledger.get(coin) ?? 0n);
    }
    for (const [year, spent] of gas) expect(spent >= 0n, `fiscal year ${year} offsets more gas than it spent: ${spent}\n${context()}`).toBe(true);
    // (1) again, from outside: a month other than the active one takes nothing
    const others = ids.filter((id) => id !== now.activePeriodId);
    const probed = step % 25 === 0 ? others : others.length > 0 ? [rng.pick(others)] : [];
    for (const id of probed) {
      for (const path of step % 25 === 0 ? ['run-rules', 'revaluation/run', 'period/lock'] : [rng.pick(['run-rules', 'revaluation/run', 'period/lock'])]) {
        const before = booksOf(db);
        const r = await post(path, { periodId: id });
        expect(r.statusCode, `${path} ${id} while ${now.activePeriodId} is active\n${context()}`).toBe(409);
        expect(booksOf(db)).toBe(before);
      }
    }
  }

  const moveClock = () => {
    const at = app._auth.now();
    const nextStart = Date.parse(`${dateOf(at).slice(0, 7)}-01T00:00:00Z`) + 31 * DAY;
    const to = rng.pick([
      at + rng.next(DAY), at + (1 + rng.next(12)) * DAY, at + (1 + rng.next(12)) * DAY,
      Date.parse(`${dateOf(nextStart).slice(0, 7)}-01T00:00:00Z`) + rng.pick([-1, 0]) * DAY / 2,
    ]);
    setClock(Math.min(Math.max(to, at), FINAL_CLOCK));
    trail.push(`#${step} clock -> ${new Date(app._auth.now()).toISOString()}`);
  };

  async function changeSettings(): Promise<void> {
    const back = (n: number) => {
      const [y, m] = dateOf(app._auth.now()).split('-').map(Number) as [number, number];
      return new Date(Date.UTC(y, m - 1 - n, 1)).toISOString().slice(0, 7);
    };
    const change = rng.pick([
      { timezone: rng.pick(ZONES) }, { fiscalYearStartMonth: rng.pick([1, 4, 7]) }, { firstPeriod: back(rng.next(4)) },
    ]);
    const r = await send('PATCH', `/entities/${C}/period-settings`, change);
    if (r.statusCode === 200) count('settings changed');
  }

  const approve = async (id: string) => {
    const r = await post(`period/reopen-requests/${id}/approve`);
    if (r.statusCode === 200) count('reopened');
  };
  async function requestReopen(periodId: string, approveNow: boolean): Promise<void> {
    const r = await post('period/reopen-requests', { periodId, restatementReason: 'late invoice', reasonCode: 'ERROR_CORRECTION' });
    if (r.statusCode !== 201) return;
    const { id } = (r.json() as { request: { id: string } }).request;
    if (approveNow) await approve(id);
    else requests.push(id);
  }

  /** Asks for a reopen, or approves one asked for earlier: what was posted in between is what decides it. */
  async function reopen(): Promise<void> {
    if (requests.length > 0 && rng.chance(50)) return approve(requests.shift()!);
    const locked = lockedMonths(db);
    const periodId = locked.length > 0 && rng.chance(85) ? locked[locked.length - 1]! : rng.pick(now.periods).periodId;
    await requestReopen(periodId, rng.chance(50));
  }

  const anyMonth = () => (rng.chance(75) ? now.activePeriodId : rng.pick(now.periods).periodId);
  const STEP_KINDS: Array<[string, number, () => Promise<unknown>]> = [
    ['ingest', 30, ingest],
    ['classify', 8, () => post('ingest')],
    ['decide', 8, () => decide()],
    ['post', 12, () => runRules(anyMonth())],
    ['revalue', 8, () => revalue(anyMonth())],
    ['dismiss', 6, () => dismiss(anyMonth(), false)],
    ['reconcile', 6, () => reconcile(anyMonth(), rng.chance(50))],
    ['lock', 5, () => lock(anyMonth())],
    ['reopen', 8, reopen],
    ['settings', 3, changeSettings],
    ['clock', 8, async () => moveClock()],
    ['close', 5, () => close()],
    ['hurried close', 4, () => close(true)],
  ];
  // The first steps only bring data in and move the settings around: once anything is booked the settings are fixed.
  const EARLY = new Set(['ingest', 'classify', 'decide', 'settings', 'clock']);
  const choose = () => {
    const open = step > 20 ? STEP_KINDS
      : STEP_KINDS.filter(([kind]) => EARLY.has(kind)).map(([kind, weight, run]) => [kind, kind === 'settings' ? 15 : weight, run] as (typeof STEP_KINDS)[number]);
    let n = rng.next(open.reduce((s, [, w]) => s + w, 0));
    return open.find(([, w]) => (n -= w) < 0)!;
  };

  for (step = 1; step <= steps; step++) {
    const [kind, , run] = choose();
    count(`step ${kind}`);
    await run();
    await check();
    if (step % 75 === 0) { await close(); await check(); }
  }
  await close();
  await check();
  await app.close();
  return { tally, months: now.periods.length, locked: lockedMonths(db).length };
}

describe(`monkey: ${STEPS} random steps over several months`, () => {
  it.each([['IFRS_COST', 20261225], ['GAAP_FV', 1225]] as const)('%s, seed %i', async (basis, seed) => {
    const { tally, months, locked } = await monkey(basis, seed);
    console.log(`[monkey.periods] ${basis} seed ${seed}: ${months} months, ${locked} locked ${JSON.stringify(tally)}`);
    // Guard against a run that never got anywhere.
    for (const [what, least] of [['posted', 20], ['revalued', 5], ['locked', 4], ['reopened', 1], ['decided', 3], ['dismissed', 3], ['reconciled', 3], ['settings changed', 1]] as const) {
      expect(tally[what] ?? 0, what).toBeGreaterThanOrEqual(least);
    }
  }, 120_000);
});
