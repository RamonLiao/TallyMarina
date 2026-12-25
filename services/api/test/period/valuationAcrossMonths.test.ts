/**
 * Design 1c §8.1: valuation over several months.
 * WHY: a write-down belongs to the units it was made on. If it stays behind when they are sold, the next month reads the
 * units that are left as over-impaired and books a reversal gain nobody earned; and a row of another basis left over from
 * an earlier month cannot be read at all. Every expected amount here comes from `Model` below: plain arithmetic on a list
 * of lots that shares no code with the product.
 */
import { describe, it, expect, vi } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import type { Db } from '../../src/store/db.js';
import { buildTestApp, type TestApp } from '../helpers/app.js';
import { answer, C, monthsOf, SUI, type Months } from '../helpers/month.js';
import { lockThrough } from '../helpers/periods.js';
import { registerTestAsset } from '../helpers/registerTestAsset.js';
import { canonicalCoinType } from '../../src/assets/normalize.js';
import { insertEntity } from '../../src/store/entityStore.js';
import { getEvent, setAiSuggestion } from '../../src/store/eventStore.js';
import { lotsForEvent } from '../../src/http/lotsForEvent.js';
import { executeRun } from '../../src/revaluation/orchestrate.js';
import { getActivePolicy, insertPolicyVersion } from '../../src/store/policyStore.js';
import { foldAllRemainingLots } from '../../src/store/lotMovementStore.js';
import { foldValuationStates, insertRun, insertValuation, supersedeValuationsOfRun } from '../../src/store/revaluationStore.js';
import { openDb } from '../../src/store/db.js';

const USDC = canonicalCoinType('0xbeef::usdc::USDC');
const UNIT = 1_000_000_000n; // one SUI
const WALLET_B = '0xw2';
const MONTHS = ['2026-05', '2026-06', '2026-07'] as const;
const LAST_DAY: Record<string, string> = { '2026-05': '2026-05-31', '2026-06': '2026-06-30', '2026-07': '2026-07-31' };

type Basis = 'IFRS_COST' | 'GAAP_COST' | 'GAAP_FV';
const BASES: Basis[] = ['IFRS_COST', 'GAAP_COST', 'GAAP_FV'];
const POLICY: Record<Basis, Record<string, unknown> | null> = {
  IFRS_COST: null, // the seed policy
  GAAP_COST: { accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: false } },
  GAAP_FV: { accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: true } },
};

const ok = async (r: Promise<LightMyRequestResponse>, status = 200) => {
  const got = await r;
  expect(got.statusCode, got.body).toBe(status);
  return got;
};
const cents = (n: number): string => `${Math.floor(n / 100)}.${String(n % 100).padStart(2, '0')}`;

const sale = (units: number, wallet: string) => ({
  eventType: 'SPOT_TRADE_SWAP', economicPurpose: 'SPOT_TRADE_SWAP', wallet, quantityMinor: String(BigInt(units) * UNIT),
  considerationAsset: USDC, considerationQtyMinor: '5', considerationDecimals: 0,
});
const transfer = (units: number) => ({
  eventType: 'INTERNAL_TRANSFER', economicPurpose: 'INTERNAL_TRANSFER', counterparty: WALLET_B, ownershipChange: false,
  quantityMinor: String(BigInt(units) * UNIT),
});

/** One company over May, June and July 2026, worked on through its routes. */
class Company {
  private second = 0;
  private constructor(readonly app: TestApp, readonly db: Db, readonly c: Months, public basis: Basis) {}

  static async open(basis: Basis = 'IFRS_COST'): Promise<Company> {
    const app = await buildTestApp(false);
    const it = new Company(app, app._db, monthsOf(app, { first: '2026-05' }), basis);
    registerTestAsset(it.db, C, USDC, 0);
    if (POLICY[basis]) await ok(it.policy(POLICY[basis]!));
    return it;
  }
  policy(changes: Record<string, unknown>) {
    return this.app.inject({ method: 'PATCH', url: '/policy/policy-set', payload: { entity: C, reason: 'r', changes } });
  }
  /** Each event comes a second after the one before. */
  at(month: string): string {
    return new Date(Date.parse(`${month}-10T00:00:00Z`) + 1000 * this.second++).toISOString();
  }
  /** An event waiting to be posted. */
  async queue(eventTime: string, over: Record<string, unknown>): Promise<string> {
    const id = await this.c.arrive(eventTime, over);
    setAiSuggestion(this.db, id, {
      aiEventType: 'seed', aiPurpose: 'seed', aiCounterparty: null, aiConfidence: 0.9, aiReasoning: 'seed', nextStatus: 'AUTO',
    });
    return id;
  }
  private async post(month: string, eventTime: string, over: Record<string, unknown>): Promise<void> {
    const id = await this.queue(eventTime, over);
    expect((await ok(this.c.runRules(month))).json()).toMatchObject({ skipped: 0 });
    expect(this.status(id)).toBe('POSTED');
  }
  async reasons(month: string): Promise<Array<[string, string]>> {
    const { exceptions } = (await ok(this.app.inject({ method: 'GET', url: `/entities/${C}/exceptions?periodId=${month}` }))).json() as { exceptions: Array<{ eventId: string; reason: string }> };
    return exceptions.map((e) => [e.eventId, e.reason]);
  }
  /** Lets another writer in just before the first transaction for which `when` holds, counting them from 1. */
  letIn(when: (nth: number) => boolean, write: () => void): { landed: boolean } {
    const real = this.db.transaction.bind(this.db);
    const state = { landed: false };
    let started = 0;
    vi.spyOn(this.db, 'transaction').mockImplementation(((fn: (...a: unknown[]) => unknown) => {
      const t = real(fn);
      return (...args: unknown[]) => {
        if (!state.landed && !this.db.inTransaction && when(++started)) { state.landed = true; write(); }
        return t(...args);
      };
    }) as never);
    return state;
  }
  status(id: string): string {
    return (this.db.prepare('SELECT status FROM events WHERE id = ?').get(id) as { status: string }).status;
  }
  opening(units: number, cost: number): Promise<void> {
    return this.post('2026-05', '2026-05-01T00:00:00Z', {
      eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', quantityMinor: String(BigInt(units) * UNIT), openingCostMinor: String(cost),
    });
  }
  async buy(month: string, units: number, price: number): Promise<void> {
    await this.c.price(`${month}-10`, cents(price));
    await this.post(month, this.at(month), { quantityMinor: String(BigInt(units) * UNIT) });
  }
  async queueSale(month: string, units: number, wallet = '0xw'): Promise<string> {
    await ok(this.c.post('prices', { coinType: USDC, asOf: `${month}-10`, price: '1.00' }), 201);
    return this.queue(this.at(month), sale(units, wallet));
  }
  async sell(month: string, units: number, wallet = '0xw'): Promise<void> {
    await ok(this.c.post('prices', { coinType: USDC, asOf: `${month}-10`, price: '1.00' }), 201);
    await this.post(month, this.at(month), sale(units, wallet));
  }
  async queueReceipt(month: string, units: number, price: number, wallet: string): Promise<string> {
    await this.c.price(`${month}-10`, cents(price));
    return this.queue(this.at(month), { quantityMinor: String(BigInt(units) * UNIT), wallet });
  }
  /** From the first wallet to the company's second one. */
  move(month: string, units: number): Promise<void> { return this.post(month, this.at(month), transfer(units)); }
  queueMove(month: string, units: number): Promise<string> { return this.queue(this.at(month), transfer(units)); }
  async priceMonthEnd(month: string, price: number): Promise<void> {
    await this.c.price(LAST_DAY[month]!, cents(price));
    await ok(this.c.post('prices', { coinType: USDC, asOf: LAST_DAY[month]!, price: '1.00' }), 201);
  }
  async revalue(month: string, price: number): Promise<void> {
    await this.priceMonthEnd(month, price);
    await ok(this.c.revalue(month), 201);
  }
  lock(month: string): void { lockThrough(this.db, C, month); }

  /** Debit less credit, from the journal alone. */
  ledger(account: string, coin?: string, month?: string): bigint {
    const jes = this.db.prepare('SELECT je_json AS j, period_id AS p FROM journal_entries WHERE entity_id = ?').all(C) as Array<{ j: string; p: string }>;
    let total = 0n;
    for (const { j, p } of jes) {
      if (month !== undefined && p !== month) continue;
      for (const l of (JSON.parse(j) as { lines: Array<{ account: string; side: string; amountMinor: string; origCoinType: string | null }> }).lines) {
        if (l.account !== account || (coin !== undefined && l.origCoinType !== coin)) continue;
        expect(l.amountMinor).toMatch(/^\d+$/);
        total += l.side === 'DEBIT' ? BigInt(l.amountMinor) : -BigInt(l.amountMinor);
      }
    }
    return total;
  }
  /** What each lot still held is carried at, first in first. */
  lots(): Array<{ units: bigint; cost: bigint; carrying: bigint; base: bigint }> {
    const held = foldAllRemainingLots(this.db, C).filter((l) => l.coinType === SUI);
    const v = foldValuationStates(this.db, C, held.map((l) => l.lotId), this.basis);
    return held.map((l) => ({
      units: BigInt(l.remainingQtyMinor), cost: BigInt(l.costMinor),
      carrying: BigInt(l.costMinor) + BigInt(v[l.lotId]?.cumulativeDeltaMinor ?? '0'),
      base: BigInt(v[l.lotId]?.qtyAtLastValuationMinor ?? '0'),
    }));
  }
  books() {
    return ['policy_sets', 'change_log', 'action_signature', 'lot_valuation', 'journal_entries', 'lot_movement', 'events']
      .map((t) => this.db.prepare(`SELECT * FROM ${t} WHERE entity_id = ? ORDER BY rowid`).all(C));
  }
}

/** The expected books: what is held, what it cost, and what it is carried at. */
class Model {
  /** `before` is what the lot is carried at without this month's revaluation, which a second one replaces. */
  lots: Array<{ units: number; cost: number; carrying: number; before: number; second?: boolean }> = [];
  constructor(private readonly basis: Basis) {}

  buy(units: number, cost: number): void { this.hold({ units, cost, carrying: cost, before: cost }); }
  sell(units: number): void { this.take(units); }
  /** To the second wallet. The units stay the company's, at the same cost. */
  move(units: number): void { for (const part of this.take(units)) this.hold({ ...part, second: true }); }
  /** The first wallet's lots come before the second's, each in the order they arrived. */
  private hold(lot: Model['lots'][number]): void {
    this.lots.push(lot);
    this.lots.sort((a, b) => Number(a.second ?? false) - Number(b.second ?? false));
  }
  /** Units out of the first wallet, first in first out. */
  private take(units: number): Model['lots'] {
    const out: Model['lots'] = [];
    for (let left = units; left > 0;) {
      const lot = this.lots[0]!;
      const n = Math.min(left, lot.units);
      const part = (x: number) => {
        const y = (x * n) / lot.units;
        if (!Number.isInteger(y)) throw new Error(`pick amounts that divide: ${x} * ${n} / ${lot.units}`);
        return y;
      };
      const gone = { units: n, cost: part(lot.cost), carrying: part(lot.carrying), before: part(lot.before) };
      out.push(gone);
      Object.assign(lot, {
        units: lot.units - n, cost: lot.cost - gone.cost, carrying: lot.carrying - gone.carrying, before: lot.before - gone.before,
      });
      left -= n;
      if (lot.units === 0) this.lots.shift();
    }
    return out;
  }
  revalue(price: number): void {
    for (const lot of this.lots) {
      const value = lot.units * price;
      lot.carrying = this.basis === 'GAAP_FV' ? value                 // fair value, up and down
        : this.basis === 'IFRS_COST' ? Math.min(lot.cost, value)      // written down, and back up to cost at most
          : Math.min(lot.before, value);                              // written down, never back up
    }
  }
  monthEnd(): void { for (const lot of this.lots) lot.before = lot.carrying; }
  carrying(): number { return this.lots.reduce((s, l) => s + l.carrying, 0); }
}

type Step = ['buy', number, number] | ['sell', number] | ['move', number] | ['revalue', number];
/** 100 units costing 1000 are on hand when May starts. Prices are cents a unit. */
const SEQUENCES: Record<string, [Step[], Step[], Step[]]> = {
  'impair, sell part and impair again, then the price stands still': [[['revalue', 8]], [['sell', 50], ['revalue', 7]], [['revalue', 7]]],
  'impair, sell all, buy again': [[['revalue', 8]], [['sell', 100], ['buy', 40, 9], ['revalue', 7]], [['sell', 10], ['revalue', 12]]],
  'impair, buy again, sell across both lots, recover up to cost': [
    [['revalue', 6]], [['buy', 100, 8], ['revalue', 7]], [['sell', 150], ['revalue', 8]]],
  'impair, sell part twice, recover beyond cost': [[['revalue', 5]], [['sell', 20], ['sell', 40], ['revalue', 9]], [['sell', 20], ['revalue', 20]]],
  'impair, sell part, recover a little, fall again, sell all': [
    [['revalue', 4]], [['sell', 50], ['revalue', 6]], [['sell', 10], ['revalue', 3], ['sell', 40]]],
  'sell after the month was revalued, then revalue it again at a better price': [
    [['revalue', 8]], [['revalue', 6], ['sell', 50], ['revalue', 9]], [['sell', 25], ['revalue', 9]]],
  'move units that were never valued to the other wallet': [
    [['move', 40], ['revalue', 8]], [['sell', 60], ['buy', 20, 9], ['move', 10], ['revalue', 7]], [['sell', 5], ['revalue', 12]]],
};

describe('C5c: impairment leaves with the units sold', () => {
  it('IFRS: 1000 impaired to 800, half sold, impaired to 350; at the same price the next month books nothing', async () => {
    const co = await Company.open();
    await co.opening(100, 1000);
    await co.revalue('2026-05', 8);
    expect(co.ledger('DigitalAssets', SUI)).toBe(800n);
    co.lock('2026-05');
    await co.sell('2026-06', 50);
    expect(co.ledger('DigitalAssets', SUI)).toBe(400n);
    await co.revalue('2026-06', 7);
    expect(co.ledger('DigitalAssets', SUI)).toBe(350n);
    co.lock('2026-06');
    await co.revalue('2026-07', 7);
    expect(co.ledger('ImpairmentReversalGain')).toBe(0n);
    expect(co.ledger('DigitalAssets', SUI)).toBe(350n);
    expect(co.lots()).toEqual([{ units: 50n * UNIT, cost: 500n, carrying: 350n, base: 50n * UNIT }]);
    expect(co.ledger('ImpairmentLoss')).toBe(250n); // 200 on the hundred, 50 on the fifty left
  });
});

describe('over three months the ledger and the lots carry what the units are worth on the basis', () => {
  const cases = BASES.flatMap((basis) => Object.keys(SEQUENCES).map((name) => [basis, name] as const));
  it.each(cases)('%s: %s', async (basis, name) => {
    const co = await Company.open(basis);
    const model = new Model(basis);
    await co.opening(100, 1000);
    model.buy(100, 1000);
    for (const [i, month] of MONTHS.entries()) {
      for (const step of SEQUENCES[name]![i]!) {
        if (step[0] === 'buy') { await co.buy(month, step[1], step[2]); model.buy(step[1], step[1] * step[2]); }
        if (step[0] === 'sell') { await co.sell(month, step[1]); model.sell(step[1]); }
        if (step[0] === 'move') { await co.move(month, step[1]); model.move(step[1]); }
        if (step[0] === 'revalue') { await co.revalue(month, step[1]); model.revalue(step[1]); }
        const where = `${month}, after ${step.join(' ')}`;
        expect(co.ledger('DigitalAssets', SUI), where).toBe(BigInt(model.carrying()));
        expect(co.lots().map((l) => [l.units, l.cost, l.carrying]), where)
          .toEqual(model.lots.map((l) => [BigInt(l.units) * UNIT, BigInt(l.cost), BigInt(l.carrying)]));
      }
      model.monthEnd();
      co.lock(month);
    }
  });
});

describe('the quantity base', () => {
  const store = (): Db => {
    const db = openDb(':memory:');
    insertEntity(db, { id: C, displayName: C, chainObjectId: null, originalPackageId: null });
    return db;
  };
  const run = (db: Db, periodId: string) => insertRun(db, {
    entityId: C, periodId, priceSetHash: 'p', lotSetHash: 'l', policySetVersion: '1', accountingStandard: 'IFRS', reversalOfRunId: null,
  });
  const impair = (db: Db, r: { id: string; periodId: string; seq: number }, qtyMinor: string) => insertValuation(db, {
    entityId: C, lotId: 'lot', periodId: r.periodId, runId: r.id, seq: r.seq, basis: 'IFRS_COST', qtyMinor,
    priorCarryingMinor: '10', currentValueMinor: '9', deltaMinor: '-1', pricePointId: null, jeId: null, reason: 'IMPAIR',
    policySetVersion: '1', supersededBy: null,
  });

  // May's surviving row has the higher seq and, here, was also written last: only the month says which one is newer.
  it('May revalued twice, June once: July starts from June’s', () => {
    const db = store();
    const may1 = run(db, '2026-05');
    const may2 = run(db, '2026-05');
    const june = run(db, '2026-06');
    expect([may2.seq, june.seq]).toEqual([2, 1]);
    impair(db, june, '40');
    impair(db, may1, '100');
    supersedeValuationsOfRun(db, may1.id, may2.id, []);
    impair(db, may2, '100');
    expect(foldValuationStates(db, C, ['lot'], 'IFRS_COST').lot).toMatchObject({ qtyAtLastValuationMinor: '40', cumulativeImpairmentMinor: '2' });
  });

  it('through the routes: after every sale and revaluation it is the units on hand', async () => {
    const co = await Company.open();
    const check = () => { for (const l of co.lots()) expect(l.base).toBe(l.units); };
    await co.opening(100, 1000);
    await co.revalue('2026-05', 9); await co.revalue('2026-05', 8); check();
    co.lock('2026-05');
    await co.sell('2026-06', 30); check();
    await co.sell('2026-06', 20); check();
    await co.revalue('2026-06', 7); check();
    await co.sell('2026-06', 10); check();
    co.lock('2026-06');
    await co.sell('2026-07', 10); check();
    expect(co.ledger('DigitalAssets', SUI)).toBe(210n); // 30 units at June's 7
  });
});

describe('nothing is lost or created by rounding', () => {
  /** A fixed sequence of numbers (LCG), so that a failure can be run again. */
  const numbers = (seed: number) => (max: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * max);
  };
  it.each(BASES.flatMap((basis) => [1, 2, 3, 4].map((seed) => [basis, seed] as const)))('%s, seed %i: lots and ledger agree to the minor unit', async (basis, seed) => {
    const next = numbers(seed);
    const co = await Company.open(basis);
    await co.opening(97, 1009);
    let units = 97;
    for (const month of MONTHS) {
      for (let i = 0; i < 9; i++) {
        const what = next(3);
        const price = 1 + next(15);
        const n = 1 + next(units > 30 ? 30 : units);
        if (what === 0) { await co.buy(month, n, price); units += n; }
        if (what === 1 && units > n) { await co.sell(month, n); units -= n; }
        if (what === 2) {
          await co.priceMonthEnd(month, price);
          const r = await co.c.revalue(month);
          expect([201, 409], r.body).toContain(r.statusCode); // 409: nothing changed since the last one
        }
        const lots = co.lots();
        const where = `${month} step ${i}`;
        expect(lots.reduce((s, l) => s + l.carrying, 0n), where).toBe(co.ledger('DigitalAssets', SUI));
        for (const l of lots) {
          expect(l.carrying >= 0n, where).toBe(true);
          if (basis !== 'GAAP_FV') expect(l.carrying <= l.cost, where).toBe(true);
        }
      }
      co.lock(month);
    }
    await sellOut(co, units);
  });

  /** A lot sold completely takes all of its write-down with it. */
  async function sellOut(co: Company, units: number): Promise<void> {
    co.app._auth.setNow(Date.parse('2026-08-15T00:00:00Z'));
    await co.sell('2026-08', units);
    expect(co.ledger('DigitalAssets', SUI)).toBe(0n);
    if (co.basis === 'GAAP_FV') return; // it has no write-down; its rows are the roll-forward's business
    const left = co.db.prepare("SELECT lot_id AS lot, delta_minor AS d FROM lot_valuation WHERE entity_id = ? AND superseded_by IS NULL").all(C) as Array<{ lot: string; d: string }>;
    const perLot = new Map<string, bigint>();
    for (const r of left) perLot.set(r.lot, (perLot.get(r.lot) ?? 0n) + BigInt(r.d));
    expect(left.length).toBeGreaterThan(0);
    expect([...perLot.values()].every((d) => d === 0n)).toBe(true);
  }
});

describe('a revalued lot stays in its wallet until its valuation can move with it', () => {
  const REASON = 'REVALUED_LOT_NON_SWAP_DISPOSAL';
  const agree = (co: Company, amount: bigint) => {
    expect(co.ledger('DigitalAssets', SUI)).toBe(amount);
    expect(co.lots().reduce((s, l) => s + l.carrying, 0n)).toBe(amount);
  };

  it.each(BASES)('%s: the move is refused, blocks the close and changes nothing; the loss is booked once', async (basis) => {
    const co = await Company.open(basis);
    await co.opening(100, 1000);
    await co.revalue('2026-05', 8);
    co.lock('2026-05');
    const id = await co.queueMove('2026-06', 100);
    const before = co.books();
    expect((await ok(co.c.runRules('2026-06'))).json()).toMatchObject({ posted: 0, skipped: 1 });
    expect(co.books()).toEqual(before);
    const { exceptions } = (await ok(co.app.inject({ method: 'GET', url: `/entities/${C}/exceptions?periodId=2026-06` }))).json() as { exceptions: Array<Record<string, unknown>> };
    expect(exceptions).toEqual([expect.objectContaining({ category: 'RULES_FAILED', eventId: id, reason: REASON })]);
    await co.priceMonthEnd('2026-06', 8);
    await ok(co.c.revalue('2026-06'), 201);
    agree(co, 800n);
    expect(answer(await co.c.lock('2026-06'))).toEqual([409, 'LIGHTS_NOT_GREEN']);
  });

  // Written down in May and back up in June: the two add up to nothing, and running June again would bring May's back.
  it('is refused as well when its valuations cancel out', async () => {
    const co = await Company.open();
    await co.opening(100, 1000);
    await co.revalue('2026-05', 8);
    co.lock('2026-05');
    await co.revalue('2026-06', 10);
    const id = await co.queueMove('2026-06', 50);
    expect((await ok(co.c.runRules('2026-06'))).json()).toMatchObject({ skipped: 1 });
    expect(co.status(id)).toBe('AUTO');
    await co.revalue('2026-06', 9);
    agree(co, 900n);
  });

  it('fair value: is refused as well when its valuations cancel out', async () => {
    const co = await Company.open('GAAP_FV');
    await co.opening(100, 1000);
    await co.revalue('2026-05', 9); // the one-time opening adjustment falls on this lot
    await co.sell('2026-05', 100);
    await co.buy('2026-05', 100, 10);
    await co.revalue('2026-05', 8);
    co.lock('2026-05');
    await co.revalue('2026-06', 10); // -200 in May, +200 in June
    const id = await co.queueMove('2026-06', 100);
    const [lot] = lotsForEvent(co.db, getEvent(co.db, id)!);
    expect(lot).toMatchObject({ valued: true });
    expect(lot).not.toHaveProperty('valuationDeltaMinor'); // nothing else on the lot says so
    expect((await ok(co.c.runRules('2026-06'))).json()).toMatchObject({ posted: 0, skipped: 1 });
    expect(await co.reasons('2026-06')).toEqual([[id, REASON]]);
    agree(co, 1000n);
  });

  it('a second move into a lot valued in May is refused in June, and June can still be revalued', async () => {
    const co = await Company.open();
    await co.opening(100, 1000);
    await co.move('2026-05', 40);
    await co.revalue('2026-05', 8);
    co.lock('2026-05');
    const move = await co.queueMove('2026-06', 20);
    const sale = await co.queueSale('2026-06', 50, WALLET_B); // the other wallet has only its 40
    expect((await ok(co.c.runRules('2026-06'))).json()).toMatchObject({ posted: 0, skipped: 2 });
    const reasons = (await ok(co.app.inject({ method: 'GET', url: `/entities/${C}/exceptions?periodId=2026-06` }))).json() as { exceptions: Array<{ eventId: string; reason: string }> };
    expect(new Map(reasons.exceptions.map((e) => [e.eventId, e.reason]))).toEqual(new Map([[move, REASON], [sale, 'INSUFFICIENT_LOT']]));
    await co.priceMonthEnd('2026-06', 8);
    await ok(co.c.revalue('2026-06'), 201);
    agree(co, 800n);
  });

  it('what the second wallet does hold can be sold, and June revalued', async () => {
    const co = await Company.open();
    await co.opening(100, 1000);
    await co.move('2026-05', 40);
    await co.revalue('2026-05', 8);
    co.lock('2026-05');
    await co.queueMove('2026-06', 20);
    const sale = await co.queueSale('2026-06', 30, WALLET_B);
    await ok(co.c.runRules('2026-06'));
    expect(co.status(sale)).toBe('POSTED');
    agree(co, 560n);
    await co.revalue('2026-06', 7);
    agree(co, 490n);
  });
});

describe('the write asks again whether a lot was revalued', () => {
  // The engine's refusal is decided on lots read before the transaction; the last landing below is after that.
  it.each(BASES)('%s: a revaluation that lands before any of the transactions of a run still stops the move', async (basis) => {
    let landings = 0;
    for (let nth = 1; ; nth++) {
      const co = await Company.open(basis);
      await co.opening(100, 1000);
      await co.priceMonthEnd('2026-05', 8);
      const id = await co.queueMove('2026-05', 100);
      const race = co.letIn((n) => n === nth, () => { executeRun(co.db, C, '2026-05', co.app._auth.now()); });
      const r = await ok(co.c.runRules('2026-05'));
      vi.restoreAllMocks();
      if (!race.landed) { expect(co.status(id)).toBe('POSTED'); break; } // past the last one: nothing was in the way
      landings += 1;
      expect(r.json(), `before transaction ${nth}`).toMatchObject({ posted: 0, skipped: 1 });
      expect(co.status(id)).toBe('AUTO');
      expect(await co.reasons('2026-05')).toEqual([[id, 'REVALUED_LOT_NON_SWAP_DISPOSAL']]);
      expect(co.lots()).toHaveLength(1);
      await co.revalue('2026-05', 7);
      expect(co.ledger('DigitalAssets', SUI)).toBe(700n);
      expect(co.lots()[0]!.carrying).toBe(700n);
    }
    expect(landings).toBeGreaterThan(0);
  });
});

describe('a revalued lot takes no new units', () => {
  const REASON = 'ARRIVAL_INTO_REVALUED_LOT';
  const agree = (co: Company) => expect(co.lots().reduce((s, l) => s + l.carrying, 0n)).toBe(co.ledger('DigitalAssets', SUI));
  const TEN = String(10n * UNIT);
  const SAME = { txDigest: 'SAME', eventIndex: 0 };
  const receipt = { ...SAME, quantityMinor: TEN };
  const swapIn = {
    ...SAME, eventType: 'SPOT_TRADE_SWAP', economicPurpose: 'SPOT_TRADE_SWAP', coinType: USDC, assetDecimals: 0, quantityMinor: '5',
    considerationAsset: SUI, considerationQtyMinor: TEN, considerationDecimals: 9,
  };
  const rebate = { ...SAME, eventType: 'GAS_FEE', economicPurpose: 'NETWORK_FEE_REBATE', quantityMinor: TEN };
  const opening = { eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', eventId: 'mine', quantityMinor: TEN, openingCostMinor: '100' };

  // Ways for units to arrive in a lot whose id another event already made. Opening lots exist in the first month only.
  const PATHS: Record<string, { first: Record<string, unknown>; then: Record<string, unknown>; month: '2026-05' | '2026-06' }> = {
    'a second receipt of the same transaction': { first: receipt, then: receipt, month: '2026-06' },
    'a swap that acquires, after a receipt': { first: receipt, then: swapIn, month: '2026-06' },
    'a receipt, after a swap that acquired': { first: swapIn, then: receipt, month: '2026-06' },
    'a second gas rebate': { first: rebate, then: rebate, month: '2026-06' },
    'a second opening lot with the same payload id': { first: opening, then: opening, month: '2026-05' },
  };
  it.each(Object.keys(PATHS))('%s is refused, and the month goes on', async (name) => {
    const { first, then, month } = PATHS[name]!;
    const co = await Company.open();
    for (const m of ['2026-05', '2026-06']) {
      await co.c.price(`${m}-10`, '0.10');
      await ok(co.c.post('prices', { coinType: USDC, asOf: `${m}-10`, price: '1.00' }), 201);
    }
    await co.queue(co.at('2026-05'), { coinType: USDC, assetDecimals: 0, quantityMinor: '20' });
    await co.queue(co.at('2026-05'), first);
    expect((await ok(co.c.runRules('2026-05'))).json()).toMatchObject({ skipped: 0 });
    await co.revalue('2026-05', 8);
    expect(co.lots().map((l) => [l.units, l.carrying])).toEqual([[10n * UNIT, 80n]]);
    if (month === '2026-06') co.lock('2026-05');

    const id = await co.queue(co.at(month), then);
    const before = co.books();
    expect((await ok(co.c.runRules(month))).json()).toMatchObject({ posted: 0, skipped: 1 });
    expect(co.books()).toEqual(before);
    expect(await co.reasons(month)).toEqual([[id, REASON]]);

    const sold = await co.queueSale(month, 5); // from the units it was valued on
    await ok(co.c.runRules(month));
    expect(co.status(sold)).toBe('POSTED');
    agree(co);
    await co.revalue(month, 7);
    expect(co.ledger('DigitalAssets', SUI)).toBe(35n);
    agree(co);
    expect((await co.c.light(month, 'classification')).status).toBe('red'); // the refused event blocks the close
  });

  it('a move from a lot that was never written down into one that was', async () => {
    const co = await Company.open();
    for (const m of ['2026-05', '2026-06']) await ok(co.c.post('prices', { coinType: USDC, asOf: `${m}-10`, price: '1.00' }), 201);
    const move = (q: string) => ({ ...transfer(1), quantityMinor: q });
    const sell = (q: string) => ({ ...sale(1, WALLET_B), quantityMinor: q });
    await co.queue('2026-05-01T00:00:00Z', { ...opening, quantityMinor: '600000000', openingCostMinor: '200' });
    await co.queue(co.at('2026-05'), move('300000000'));
    await co.queue(co.at('2026-05'), sell('100000000'));
    expect((await ok(co.c.runRules('2026-05'))).json()).toMatchObject({ skipped: 0 });
    await co.revalue('2026-05', 334); // rounding leaves only the second wallet's lot above its value, by one
    expect(co.lots().map((l) => l.cost - l.carrying)).toEqual([0n, 1n]);
    co.lock('2026-05');

    const id = await co.queue(co.at('2026-06'), move('100000000'));
    const before = co.books();
    expect((await ok(co.c.runRules('2026-06'))).json()).toMatchObject({ posted: 0, skipped: 1 });
    expect(co.books()).toEqual(before);
    expect(await co.reasons('2026-06')).toEqual([[id, REASON]]);
    const sold = await co.queue(co.at('2026-06'), sell('150000000'));
    await ok(co.c.runRules('2026-06'));
    expect(co.status(sold)).toBe('POSTED');
    agree(co);
    await co.revalue('2026-06', 300);
    agree(co);
  });

  it('units still arrive in a lot that exists and was never revalued', async () => {
    const co = await Company.open();
    await co.c.price('2026-05-10', '0.10');
    for (let i = 0; i < 2; i++) await co.queue(co.at('2026-05'), receipt);
    expect((await ok(co.c.runRules('2026-05'))).json()).toMatchObject({ posted: 2, skipped: 0 });
    expect(co.lots().map((l) => l.units)).toEqual([20n * UNIT]);
    await co.revalue('2026-05', 8);
    agree(co);
  });
});

describe('§8.1: the accounting standard waits while earlier months hold valuations on another basis', () => {
  const LOCKED = [409, 'POLICY_BASIS_LOCKED'];
  /** May holds 100 units at `price` against a cost of 10 each, and is locked. */
  async function mayLocked(price: number, basis: Basis = 'IFRS_COST'): Promise<Company> {
    const co = await Company.open(basis);
    await co.opening(100, 1000);
    await co.revalue('2026-05', price);
    co.lock('2026-05');
    return co;
  }

  it.each(['GAAP_COST', 'GAAP_FV'] as const)('impaired under IFRS in May, a change to %s is refused and writes nothing', async (to) => {
    const co = await mayLocked(8);
    const before = co.books();
    const r = await co.policy(POLICY[to]!);
    expect(answer(r)).toEqual(LOCKED);
    expect((r.json() as { error: { message: string } }).error.message).toMatch(/'IFRS_COST'.*earlier month/);
    expect(co.books()).toEqual(before);
    await co.sell('2026-06', 50); // and June goes on under IFRS
    await co.revalue('2026-06', 7);
  });

  it('impaired at cost under US GAAP in May, electing fair value is refused', async () => {
    const co = await mayLocked(8, 'GAAP_COST');
    expect(answer(await co.policy(POLICY.GAAP_FV!))).toEqual(LOCKED);
  });

  it.each(['GAAP_COST', 'GAAP_FV'] as const)('with nothing impaired in May, the change to %s works and June revalues', async (to) => {
    const co = await mayLocked(12);
    await ok(co.policy(POLICY[to]!));
    await co.revalue('2026-06', 7);
    expect(co.ledger('DigitalAssets', SUI)).toBe(700n);
  });

  it('once the impaired units are all sold the change works, and what is bought next is carried on the new basis', async () => {
    const co = await mayLocked(8);
    await co.sell('2026-06', 99);
    expect(answer(await co.policy(POLICY.GAAP_FV!))).toEqual(LOCKED);
    await co.sell('2026-06', 1);
    await ok(co.policy(POLICY.GAAP_FV!));
    await co.buy('2026-06', 10, 9);
    await co.revalue('2026-06', 11);
    expect(co.ledger('DigitalAssets', SUI)).toBe(110n);
  });

  // The next revaluation of the active month replaces that month's own rows, so they do not stand in the way.
  it('impaired only in the active month, the change works and the next revaluation replaces the write-down', async () => {
    const co = await Company.open();
    await co.opening(100, 1000);
    await co.revalue('2026-05', 8);
    await co.sell('2026-05', 50);
    await ok(co.policy(POLICY.GAAP_FV!));
    await co.revalue('2026-05', 11);
    expect(co.ledger('DigitalAssets', SUI)).toBe(550n);
  });

  it('after a change within the month, posting from units it valued waits for the revaluation to be run again', async () => {
    const co = await Company.open();
    await co.opening(100, 1000);
    await co.revalue('2026-05', 8);
    await ok(co.policy(POLICY.GAAP_FV!));
    co.basis = 'GAAP_FV';
    // Sorts first and draws on nothing valued: posting it before the refusal would leave the batch half done.
    const other = await co.queueReceipt('2026-05', 1, 10, WALLET_B);
    const id = await co.queueSale('2026-05', 50);
    const before = co.books();
    const r = await co.c.runRules('2026-05');
    expect(answer(r)).toEqual([409, 'REVAL_STALE']);
    expect((r.json() as { error: { message: string } }).error.message).toContain('run the revaluation of 2026-05 again');
    expect(co.books()).toEqual(before);

    await co.revalue('2026-05', 8);
    await ok(co.c.runRules('2026-05'));
    expect([co.status(id), co.status(other)]).toEqual(['POSTED', 'POSTED']);
    expect(co.lots().map((l) => l.carrying)).toEqual([400n, 10n]); // the fifty left, and the one received
    expect(co.ledger('DigitalAssets', SUI)).toBe(410n);
  });

  it('a change that lands between two postings of one run stops the second', async () => {
    const co = await Company.open();
    await co.opening(100, 1000);
    await co.revalue('2026-05', 8);
    const one = await co.queueSale('2026-05', 20);
    const two = await co.queueSale('2026-05', 30);
    const race = co.letIn(() => co.status(one) === 'POSTED', () => {
      const { doc } = getActivePolicy(co.db, C);
      insertPolicyVersion(co.db, C, { ...doc, ...POLICY.GAAP_FV, policySetVersion: '2' }, 'x');
    });
    const r = await co.c.runRules('2026-05');
    vi.restoreAllMocks();
    expect(race.landed).toBe(true);
    expect(answer(r)).toEqual([409, 'REVAL_STALE']);
    expect([co.status(one), co.status(two)]).toEqual(['POSTED', 'AUTO']);
    expect(co.ledger('DigitalAssets', SUI)).toBe(640n);
  });

  // Another writer may land before any of the request's transactions; a rule read before the last of them would miss it.
  it('is decided in the write itself: a write-down that lands just before it still refuses it', async () => {
    let landings = 0;
    for (let nth = 1; ; nth++) {
      const co = await mayLocked(12);
      const send = (headers: Record<string, string>) => co.app.rawInject({
        method: 'PATCH', url: '/policy/policy-set', payload: { entity: C, reason: 'r', changes: POLICY.GAAP_FV },
        headers: { cookie: co.app.session.cookie, ...headers },
      });
      const { nonce, statement } = (await ok(send({ 'x-action-prepare': '1' }))).json() as { nonce: string; statement: string };
      const signature = await co.app.session.signer.sign(statement);
      const may = co.db.prepare("SELECT id FROM revaluation_run WHERE entity_id = ? AND period_id = '2026-05'").get(C) as { id: string };
      const lotId = foldAllRemainingLots(co.db, C)[0]!.lotId;
      const real = co.db.transaction.bind(co.db);
      let started = 0;
      let landed = false;
      vi.spyOn(co.db, 'transaction').mockImplementation(((fn: (...a: unknown[]) => unknown) => {
        const t = real(fn);
        return (...args: unknown[]) => {
          if (!co.db.inTransaction && ++started === nth) {
            landed = true;
            insertValuation(co.db, {
              entityId: C, lotId, periodId: '2026-05', runId: may.id, seq: 1, basis: 'IFRS_COST', qtyMinor: '1', priorCarryingMinor: '2',
              currentValueMinor: '1', deltaMinor: '-1', pricePointId: null, jeId: null, reason: 'IMPAIR', policySetVersion: '1', supersededBy: null,
            });
          }
          return t(...args);
        };
      }) as never);
      const r = await send({ 'x-action-nonce': nonce, 'x-action-signature': signature, 'x-action-address': co.app.session.signer.address });
      vi.restoreAllMocks();
      if (!landed) { expect(r.statusCode, r.body).toBe(200); break; } // past the last one: nothing was in the way
      landings += 1;
      expect(answer(r), `before transaction ${nth}`).toEqual(LOCKED);
      expect(co.db.prepare('SELECT COUNT(*) AS n FROM policy_sets WHERE entity_id = ?').get(C)).toEqual({ n: 1 });
    }
    expect(landings).toBeGreaterThan(0);
  });
});
