/**
 * A month that could become impossible to close.
 * WHY: months lock in order, so one month that cannot be locked stops the whole company. Every expected amount below is
 * units times price written out in the test; nothing is computed with the product's own helpers.
 */
import { describe, it, expect } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import type { Db } from '../../src/store/db.js';
import { buildTestApp, type TestApp } from '../helpers/app.js';
import { C, monthsOf, SUI, type Months } from '../helpers/month.js';
import { registerTestAsset } from '../helpers/registerTestAsset.js';
import { canonicalCoinType } from '../../src/assets/normalize.js';
import { setAiSuggestion } from '../../src/store/eventStore.js';
import { encodeReconBreakId } from '../../src/reconciliation/breakId.js';
import { collectBreaks } from '../../src/reconciliation/collect.js';
import type { RollForward } from '../../src/reports/rollForward.js';

const USDC = canonicalCoinType('0xbeef::usdc::USDC');
const A = '0xw';
const B = '0xw2';
const LAST_DAY: Record<string, string> = { '2026-05': '2026-05-31', '2026-06': '2026-06-30', '2026-07': '2026-07-31' };
const BASES = ['IFRS_COST', 'GAAP_COST', 'GAAP_FV'] as const;
type Basis = typeof BASES[number];

const minor = (units: number): string => String(BigInt(units) * 1_000_000_000n); // SUI has 9 decimals
const cents = (n: number): string => `${Math.floor(n / 100)}.${String(n % 100).padStart(2, '0')}`;
const ok = async (r: Promise<LightMyRequestResponse>, status = 200) => {
  const got = await r;
  expect(got.statusCode, got.body).toBe(status);
  return got;
};

/** One company from May 2026 on, worked on through its routes. Prices are cents a unit. */
class Company {
  private second = 0;
  private constructor(readonly app: TestApp, readonly db: Db, readonly c: Months) {}

  static async open(basis: Basis): Promise<Company> {
    const app = await buildTestApp(false);
    const co = new Company(app, app._db, monthsOf(app, { first: '2026-05' }));
    registerTestAsset(co.db, C, USDC, 0);
    if (basis !== 'IFRS_COST') {
      await ok(app.inject({ method: 'PATCH', url: '/policy/policy-set', payload: {
        entity: C, reason: 'r', changes: { accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: basis === 'GAAP_FV' } },
      } }));
    }
    return co;
  }
  /** An event ready to be posted. Each comes a second after the one before. */
  async queue(month: string, over: Record<string, unknown>): Promise<string> {
    const id = await this.c.arrive(new Date(Date.parse(`${month}-10T00:00:00Z`) + 1000 * this.second++).toISOString(), over);
    setAiSuggestion(this.db, id, {
      aiEventType: 'seed', aiPurpose: 'seed', aiCounterparty: null, aiConfidence: 0.9, aiReasoning: 'seed', nextStatus: 'AUTO',
    });
    return id;
  }
  async post(month: string, over: Record<string, unknown>): Promise<void> {
    const id = await this.queue(month, over);
    await ok(this.c.runRules(month));
    expect(this.status(id)).toBe('POSTED');
  }
  opening(units: number, cost: number, over: Record<string, unknown> = {}): Promise<void> {
    return this.post('2026-05', openingLot(units, cost, over));
  }
  async priceDay(month: string, price: number): Promise<void> {
    await this.c.price(`${month}-10`, cents(price));
    await ok(this.c.post('prices', { coinType: USDC, asOf: `${month}-10`, price: '1.00' }), 201);
  }
  async sell(month: string, units: number, wallet = A): Promise<void> {
    await this.priceDay(month, 7);
    await this.post(month, sale(units, wallet));
  }
  async revalue(month: string, price: number): Promise<void> {
    await this.c.price(LAST_DAY[month]!, cents(price));
    await ok(this.c.post('prices', { coinType: USDC, asOf: LAST_DAY[month]!, price: '1.00' }), 201);
    await ok(this.c.revalue(month), 201);
  }
  /** The real lock: a person explains what moved (there is no statement here), and then every light has to be green. */
  async lock(month: string): Promise<void> {
    for (const b of collectBreaks(this.db, C, month).filter((x) => x.material)) {
      await ok(this.c.post(`recon-breaks/${encodeURIComponent(encodeReconBreakId(b.wallet, b.coinType))}/disposition`,
        { periodId: month, state: 'dismissed', reasonCode: 'timing' }));
    }
    const { lights } = await this.c.cockpit(month);
    expect(lights.filter((l) => l.status !== 'green' && l.status !== 'mock'), month).toEqual([]);
    await ok(this.c.lock(month));
  }
  status(id: string): string {
    return (this.db.prepare('SELECT status FROM events WHERE id = ?').get(id) as { status: string }).status;
  }
  async reasons(month: string): Promise<Array<[string, string]>> {
    const r = await ok(this.app.inject({ method: 'GET', url: `/entities/${C}/exceptions?periodId=${month}` }));
    return (r.json() as { exceptions: Array<{ eventId: string; reason: string }> }).exceptions.map((e) => [e.eventId, e.reason]);
  }
  /** What the ledger carries of a coin: debit less credit, from the journal alone. */
  ledger(coin = SUI): bigint {
    let total = 0n;
    for (const { j } of this.db.prepare('SELECT je_json AS j FROM journal_entries WHERE entity_id = ?').all(C) as Array<{ j: string }>) {
      for (const l of (JSON.parse(j) as { lines: Array<{ account: string; side: string; amountMinor: string; origCoinType: string | null }> }).lines) {
        if (l.account === 'DigitalAssets' && l.origCoinType === coin) total += l.side === 'DEBIT' ? BigInt(l.amountMinor) : -BigInt(l.amountMinor);
      }
    }
    return total;
  }
  /** Cost and live valuations of each lot of the coin, whether or not any of it is left. */
  perLot(coin = SUI): bigint[] {
    const lots = this.db.prepare('SELECT lot_id AS id, delta_cost_minor AS d FROM lot_movement WHERE entity_id = ? AND coin_type = ? ORDER BY rowid').all(C, coin) as Array<{ id: string; d: string }>;
    const sums = new Map<string, bigint>();
    for (const r of lots) sums.set(r.id, (sums.get(r.id) ?? 0n) + BigInt(r.d));
    for (const id of sums.keys()) {
      for (const v of this.db.prepare('SELECT delta_minor AS d FROM lot_valuation WHERE entity_id = ? AND lot_id = ? AND superseded_by IS NULL').all(C, id) as Array<{ d: string }>) {
        sums.set(id, sums.get(id)! + BigInt(v.d));
      }
    }
    return [...sums.values()];
  }
  books() {
    return ['lot_valuation', 'journal_entries', 'lot_movement', 'events']
      .map((t) => this.db.prepare(`SELECT * FROM ${t} WHERE entity_id = ? ORDER BY rowid`).all(C));
  }
  async rollForward(month: string): Promise<RollForward> {
    return (await ok(this.app.inject({ method: 'GET', url: `/entities/${C}/roll-forward?periodId=${month}` }))).json() as RollForward;
  }
  /** The month's roll-forward shows these figures, adds up, agrees with the ledger, and lets the month be complete. */
  async ties(month: string, want: { opening: number; additions?: number; disposals?: number; gains?: number; losses?: number; closing: number }): Promise<void> {
    const w = { additions: 0, disposals: 0, gains: 0, losses: 0, ...want };
    expect(w.opening + w.additions - w.disposals + w.gains - w.losses, 'the expected figures themselves').toBe(w.closing);
    const rf = await this.rollForward(month);
    const shown = rf.rows.map((r) => ({
      opening: Number(r.openingFvMinor), additions: Number(r.additionsMinor), disposals: Number(r.disposalsMinor),
      gains: Number(r.gainsMinor), losses: Number(r.lossesMinor), closing: Number(r.closingFvMinor),
    }));
    expect(shown, month).toEqual([w]);
    expect(this.ledger()).toBe(BigInt(w.closing));
    expect(rf.rows[0]!.identityOk).toBe(true);
    expect(rf.tbTie).toEqual({ digitalAssetsClosingMinor: String(w.closing), closingFvTotalMinor: String(w.closing), ok: true });
    expect(rf.identitiesOk).toBe(true);
    expect((await this.c.light(month, 'completeness')).status).toBe('green');
  }
}

const openingLot = (units: number, cost: number, over: Record<string, unknown> = {}) => ({
  eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', quantityMinor: minor(units), openingCostMinor: String(cost), ...over,
});
const sale = (units: number, wallet: string) => ({
  eventType: 'SPOT_TRADE_SWAP', economicPurpose: 'SPOT_TRADE_SWAP', wallet, quantityMinor: minor(units),
  considerationAsset: USDC, considerationQtyMinor: '5', considerationDecimals: 0,
});

describe('a lot sold completely, then the month revalued again', () => {
  /** 100 and 50 units, both at 10 each, valued at 9 in May, which is locked. */
  async function afterMay(basis: Basis): Promise<Company> {
    const co = await Company.open(basis);
    await co.opening(100, 1000);
    await co.opening(50, 500);
    await co.revalue('2026-05', 9);
    if (basis === 'GAAP_FV') await co.ties('2026-05', { opening: 0, additions: 1000 + 500, losses: 150 * 1, closing: 150 * 9 });
    await co.lock('2026-05');
    return co;
  }

  it('fair value: June ties out and locks, and so does July', async () => {
    const co = await afterMay('GAAP_FV');
    await co.revalue('2026-06', 7);
    await co.sell('2026-06', 100);
    await co.revalue('2026-06', 7);
    await co.ties('2026-06', { opening: 150 * 9, disposals: 100 * 7, losses: 150 * 2, closing: 50 * 7 }); // 350
    expect(co.perLot()).toEqual([0n, 350n]);
    await co.lock('2026-06');
    await co.revalue('2026-07', 9);
    await co.ties('2026-07', { opening: 50 * 7, gains: 50 * 2, closing: 50 * 9 });
    await co.lock('2026-07');
  });

  it('fair value: run again twice more at other prices, only what is still held moves with them', async () => {
    const co = await afterMay('GAAP_FV');
    await co.revalue('2026-06', 7);
    await co.sell('2026-06', 100);
    // The hundred fell by 2 each before they were sold; the fifty go from 9 to the latest price.
    await co.revalue('2026-06', 8);
    await co.ties('2026-06', { opening: 150 * 9, disposals: 100 * 7, losses: 100 * 2 + 50 * 1, closing: 50 * 8 });
    await co.revalue('2026-06', 11);
    await co.ties('2026-06', { opening: 150 * 9, disposals: 100 * 7, gains: 50 * 2, losses: 100 * 2, closing: 50 * 11 });
    await co.lock('2026-06');
  });

  it('fair value: a part sale', async () => {
    const co = await afterMay('GAAP_FV');
    await co.revalue('2026-06', 7);
    await co.sell('2026-06', 40);
    await co.revalue('2026-06', 7);
    await co.ties('2026-06', { opening: 150 * 9, disposals: 40 * 7, losses: 150 * 2, closing: 110 * 7 });
    expect(co.perLot()).toEqual([420n, 350n]);
    await co.lock('2026-06');
  });

  it('fair value: a part sale, then the rest of that lot, each followed by another run', async () => {
    const co = await afterMay('GAAP_FV');
    await co.revalue('2026-06', 7);
    await co.sell('2026-06', 40);
    await co.revalue('2026-06', 8);
    await co.ties('2026-06', { opening: 150 * 9, disposals: 40 * 7, losses: 40 * 2 + 110 * 1, closing: 110 * 8 });
    await co.sell('2026-06', 60);
    await co.revalue('2026-06', 6);
    await co.ties('2026-06', { opening: 150 * 9, disposals: 40 * 7 + 60 * 8, losses: 40 * 2 + 60 * 1 + 50 * 3, closing: 50 * 6 });
    expect(co.perLot()).toEqual([0n, 300n]);
    await co.lock('2026-06');
  });

  it('fair value: everything sold', async () => {
    const co = await afterMay('GAAP_FV');
    await co.revalue('2026-06', 7);
    await co.sell('2026-06', 150);
    await co.revalue('2026-06', 7); // the money received still has to be valued
    await co.ties('2026-06', { opening: 150 * 9, disposals: 150 * 7, losses: 150 * 2, closing: 0 });
    await co.lock('2026-06');
  });

  it('fair value: a lot sold in the month it was first valued, in the company’s first valuation', async () => {
    const co = await Company.open('GAAP_FV');
    await co.opening(100, 1000);
    await co.opening(50, 500);
    await co.revalue('2026-05', 9);
    await co.sell('2026-05', 100);
    await co.revalue('2026-05', 8);
    await co.ties('2026-05', { opening: 0, additions: 1500, disposals: 100 * 9, losses: 100 * 1 + 50 * 2, closing: 50 * 8 });
    expect(co.perLot()).toEqual([0n, 400n]);
    await co.lock('2026-05');
  });

  it('fair value: a lot bought, valued and sold in one later month', async () => {
    const co = await afterMay('GAAP_FV');
    await co.priceDay('2026-06', 10);
    await co.post('2026-06', { wallet: B, quantityMinor: minor(20) });
    await co.revalue('2026-06', 7);
    await co.sell('2026-06', 20, B);
    await co.revalue('2026-06', 7);
    await co.ties('2026-06', {
      opening: 150 * 9, additions: 20 * 10, disposals: 20 * 7, losses: 150 * 2 + 20 * 3, closing: 150 * 7,
    });
    expect(co.perLot()).toEqual([700n, 350n, 0n]);
    await co.lock('2026-06');
  });

  // No roll-forward is required on cost; the ledger and the lots still have to say the same, and the month has to lock.
  it.each(['IFRS_COST', 'GAAP_COST'] as const)('%s: written down in May and June, the hundred sold, run again', async (basis) => {
    const co = await afterMay(basis);
    await co.revalue('2026-06', 7);
    await co.sell('2026-06', 100);
    for (const price of [7, 8]) { // at 8 June's own write-down shrinks; May's, to 9, stays below it
      await co.revalue('2026-06', price);
      expect(co.ledger()).toBe(BigInt(50 * price));
      expect(co.perLot()).toEqual([0n, BigInt(50 * price)]);
    }
    expect(await co.rollForward('2026-06')).toMatchObject({ notApplicable: basis === 'IFRS_COST', rows: [], identitiesOk: true });
    await co.lock('2026-06');
    await co.revalue('2026-07', 8);
    await co.lock('2026-07');
  });
});
