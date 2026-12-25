/**
 * Ways a month could become impossible to close, or its figures wrong without an error.
 * WHY: months lock in order, so one month that cannot be locked stops the whole company. Every expected amount below is
 * units times price written out in the test; nothing is computed with the product's own helpers.
 */
import { createHash } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import type { Db } from '../../src/store/db.js';
import { buildTestApp, type TestApp } from '../helpers/app.js';
import { C, monthsOf, SUI, type Months } from '../helpers/month.js';
import { registerTestAsset } from '../helpers/registerTestAsset.js';
import { canonicalCoinType } from '../../src/assets/normalize.js';
import { setAiSuggestion } from '../../src/store/eventStore.js';
import { insertLotMovement } from '../../src/store/lotMovementStore.js';
import { executeRun } from '../../src/revaluation/orchestrate.js';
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
    return (await ok(this.app.inject({ method: 'GET', url: `/entities/${C}/roll-forward?from=${month}&to=${month}` }))).json() as RollForward;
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

describe('a lot sold completely, then the month revalued again', () => {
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

  it('fair value: the month reopened after the sale, the rest sold, then bought again', async () => {
    const co = await afterMay('GAAP_FV');
    await co.revalue('2026-06', 7);
    await co.sell('2026-06', 100);
    await co.revalue('2026-06', 7);
    await co.lock('2026-06');
    const { request } = (await ok(co.c.requestReopen('2026-06'), 201)).json() as { request: { id: string } };
    await ok(co.c.approveReopen(request.id));

    await co.sell('2026-06', 50);
    await co.revalue('2026-06', 7);
    await co.ties('2026-06', { opening: 150 * 9, disposals: 150 * 7, losses: 150 * 2, closing: 0 });
    await co.priceDay('2026-06', 6);
    await co.post('2026-06', { quantityMinor: minor(30) });
    await co.revalue('2026-06', 9);
    await co.ties('2026-06', { opening: 150 * 9, additions: 30 * 6, disposals: 150 * 7, gains: 30 * 3, losses: 150 * 2, closing: 30 * 9 });
    expect(co.perLot()).toEqual([0n, 0n, 270n]);
    await co.lock('2026-06');
    await co.revalue('2026-07', 9);
    await co.lock('2026-07');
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

describe('the earlier run booked nothing for a coin, because its lots moved by as much up as down', () => {
  interface Entry { idempotencyKey: string; reversalOf: string | null; lineageHash: string; lines: Array<{ priceRef: string | null }> }
  const reversals = (co: Company): Entry[] => (co.db.prepare(
    "SELECT je_json AS j FROM journal_entries WHERE entity_id = ? AND idempotency_key LIKE 'reval-rev:%' ORDER BY rowid",
  ).all(C) as Array<{ j: string }>).map((r) => JSON.parse(r.j) as Entry);
  const juneEntries = (co: Company): string[] => (co.db.prepare(
    "SELECT idempotency_key AS k FROM journal_entries WHERE entity_id = ? AND period_id = '2026-06' AND idempotency_key LIKE 'reval:%'",
  ).all(C) as Array<{ k: string }>).map((r) => r.k);

  /** June: May's 150 units stay at 9; the second wallet buys 20 at 8 and 20 at `second`, and all are valued at 9. */
  async function june(second: number): Promise<Company> {
    const co = await afterMay('GAAP_FV');
    for (const price of [8, second]) {
      await co.priceDay('2026-06', price);
      await co.post('2026-06', { wallet: B, quantityMinor: minor(20) });
    }
    await co.revalue('2026-06', 9);
    return co;
  }

  it('one of the lots sold: the month is revalued again, twice, and locks, and so does the next', async () => {
    const co = await june(10); // 20 up, 20 down
    expect(juneEntries(co)).toEqual([]);
    await co.sell('2026-06', 20, B);
    await ok(co.app.inject({ method: 'GET', url: `/entities/${C}/revaluation/preview?periodId=2026-06` }));
    await co.revalue('2026-06', 9);
    const additions = 20 * 8 + 20 * 10;
    await co.ties('2026-06', { opening: 150 * 9, additions, disposals: 20 * 9, gains: 20 * 1, losses: 20 * 1, closing: 170 * 9 });
    expect(co.perLot()).toEqual([900n, 450n, 0n, 180n]);

    // It takes back the kept lot's fall. There is no entry to name; the price it used is the one the first run read.
    const [entry, ...more] = reversals(co);
    expect(more).toEqual([]);
    const { id: priceRef } = co.db.prepare("SELECT DISTINCT price_point_id AS id FROM lot_valuation WHERE entity_id = ? AND period_id = '2026-06' AND reason = 'REVALUE' AND seq = 1").get(C) as { id: string };
    expect(entry!.reversalOf).toBeNull();
    expect(entry!.lines.map((l) => l.priceRef)).toEqual([priceRef, priceRef]);
    expect(entry!.lineageHash).toBe(createHash('sha256').update(`{"approvalIds":[],"consumedLots":[],"fxRefs":[],"priceRefs":["${priceRef}"]}`).digest('hex'));

    await co.revalue('2026-06', 7);
    await co.ties('2026-06', { opening: 150 * 9, additions, disposals: 20 * 9, gains: 20 * 1, losses: 150 * 2 + 20 * 3, closing: 170 * 7 });
    await co.lock('2026-06');
    await ok(co.c.post('snapshot', { periodId: '2026-06' })); // the entry without an original has a leaf like any other
    await co.revalue('2026-07', 8);
    await co.ties('2026-07', { opening: 170 * 7, gains: 170 * 1, closing: 170 * 8 });
    await co.lock('2026-07');
  });

  it('straight to another price', async () => {
    const co = await june(10);
    await co.sell('2026-06', 20, B);
    await co.revalue('2026-06', 7);
    await co.ties('2026-06', {
      opening: 150 * 9, additions: 20 * 8 + 20 * 10, disposals: 20 * 9, gains: 20 * 1, losses: 150 * 2 + 20 * 3, closing: 170 * 7,
    });
  });

  it('when they do not cancel, the reversal names the entry it reverses', async () => {
    const co = await june(11); // 20 up, 40 down
    const [original, ...more] = juneEntries(co);
    expect(more).toEqual([]);
    await co.sell('2026-06', 20, B);
    await co.revalue('2026-06', 9);
    await co.ties('2026-06', { opening: 150 * 9, additions: 20 * 8 + 20 * 11, disposals: 20 * 9, gains: 20 * 1, losses: 20 * 2, closing: 170 * 9 });
    expect(reversals(co).map((e) => e.reversalOf)).toEqual([original]);
  });

  /** The books after someone removed the entry of June's run. */
  const loseEntry = (co: Company): void => {
    const [key] = juneEntries(co);
    expect(key).toBeDefined();
    co.db.prepare("UPDATE lot_valuation SET je_id = NULL WHERE entity_id = ? AND period_id = '2026-06'").run(C);
    co.db.prepare('DELETE FROM journal_entries WHERE entity_id = ? AND idempotency_key = ?').run(C, key);
  };
  const refusesToRun = (co: Company): void => {
    const before = co.books();
    expect(() => executeRun(co.db, C, '2026-06', co.app._auth.now())).toThrow(/no old reval JE/);
    expect(co.books()).toEqual(before);
  };

  it('an entry that should be there and is not still stops the run', async () => {
    const co = await june(11);
    await co.sell('2026-06', 20, B);
    await co.c.price('2026-06-30', '0.09');
    await ok(co.c.post('prices', { coinType: USDC, asOf: '2026-06-30', price: '1.00' }), 201);
    loseEntry(co);
    refusesToRun(co);
  });

  // At cost a write-down and a write-back are booked side by side, never against each other: equal amounts still have an entry.
  it('at cost, a write-back as large as a write-down does not excuse a missing entry', async () => {
    const co = await afterMay('IFRS_COST');
    await co.priceDay('2026-06', 15);
    await co.post('2026-06', { wallet: B, quantityMinor: minor(30) });
    await co.revalue('2026-06', 10); // 150 units back up by 1, 30 units down by 5
    expect(co.ledger()).toBe(180n * 10n);
    await co.c.price('2026-06-30', '0.08');
    loseEntry(co);
    refusesToRun(co);
  });
});

describe('two lots cannot share one id across wallets or coins', () => {
  // Movements are kept per wallet and coin, valuations per lot id. Under one id the two lots would read each other's rows.
  const REASON = 'LOT_ID_USED_IN_ANOTHER_WALLET_OR_COIN';
  const SAME = { txDigest: 'SAME', eventIndex: 0 };
  const receipt = (units: number, over: Record<string, unknown> = {}) => ({ ...SAME, quantityMinor: minor(units), ...over });

  /** Posting it is refused: no error, nothing written, and the reason is in the exception list, where it blocks the close. */
  async function refused(co: Company, month: string, id: string): Promise<void> {
    const before = co.books();
    expect((await ok(co.c.runRules(month))).json()).toMatchObject({ posted: 0, skipped: 1 });
    expect(co.books()).toEqual(before);
    expect(co.status(id)).toBe('AUTO');
    expect(await co.reasons(month)).toEqual([[id, REASON]]);
    expect((await co.c.light(month, 'classification')).status).toBe('red');
  }
  const dismiss = (co: Company, month: string, id: string) => ok(co.app.inject({
    method: 'POST', url: `/exceptions/${encodeURIComponent(`RULES_FAILED:${id}`)}/disposition`,
    payload: { periodId: month, state: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' },
  }));

  /** 10 units at 10 in the first wallet; 100 at 5 in the second arrive under the same id. `again`: they are sent once more with their own. */
  async function twoWallets(basis: Basis, again: boolean): Promise<Company> {
    const co = await Company.open(basis);
    await co.priceDay('2026-05', 10);
    await co.post('2026-05', receipt(10));
    await co.priceDay('2026-05', 5);
    const id = await co.queue('2026-05', receipt(100, { wallet: B }));
    await refused(co, '2026-05', id);
    await dismiss(co, '2026-05', id);
    if (again) await co.post('2026-05', receipt(100, { wallet: B, eventIndex: 1 }));
    expect(co.ledger()).toBe(again ? 600n : 100n);
    return co;
  }

  // What the ledger carries at the end: the ten alone, and together with the hundred once those are posted.
  // At cost the hundred (5 each) are never written down at 8 or 7; at fair value they are worth the price.
  const SEQUENCES: Record<string, { may: number; sell: number; june: number | null; alone: number; both: (b: Basis) => number }> = {
    'both below cost in the first run': { may: 4, sell: 0, june: null, alone: 10 * 4, both: () => 110 * 4 },
    'written down in May, fifty of the other sold in June, the price stands still': {
      may: 8, sell: 50, june: 8, alone: 10 * 8, both: (b) => (b === 'GAAP_FV' ? 60 * 8 : 10 * 8 + 50 * 5) }, // 330
    'written down in May and again in June': {
      may: 8, sell: 0, june: 7, alone: 10 * 7, both: (b) => (b === 'GAAP_FV' ? 110 * 7 : 10 * 7 + 100 * 5) }, // 570
    'written down in May and again in June, five of the other sold': {
      may: 8, sell: 5, june: 7, alone: 10 * 7, both: (b) => (b === 'GAAP_FV' ? 105 * 7 : 10 * 7 + 95 * 5) }, // 545
  };
  const cases = BASES.flatMap((basis) => Object.keys(SEQUENCES).flatMap((name) => [false, true].map((again) => [basis, name, again] as const)));
  it.each(cases)('%s: %s (sent again with its own index: %s)', async (basis, name, again) => {
    const { may, sell, june, alone, both } = SEQUENCES[name]!;
    const co = await twoWallets(basis, again);
    const agree = (amount: number) => {
      expect(co.ledger()).toBe(BigInt(amount));
      expect(co.perLot().reduce((s, x) => s + x, 0n)).toBe(BigInt(amount));
    };
    await co.revalue('2026-05', may);
    if (june !== null) {
      await co.lock('2026-05'); // the refused event, once dismissed, does not hold the month
      if (sell > 0 && again) await co.sell('2026-06', sell, B);
      await co.revalue('2026-06', june);
    }
    agree(again ? both(basis) : alone);
    await co.lock(june === null ? '2026-05' : '2026-06');
  });

  it('two coins of one transaction, in one wallet', async () => {
    const co = await Company.open('IFRS_COST');
    await co.priceDay('2026-05', 10);
    await co.post('2026-05', receipt(10));
    await refused(co, '2026-05', await co.queue('2026-05', { ...SAME, coinType: USDC, assetDecimals: 0, quantityMinor: '20' }));
    expect(co.ledger(USDC)).toBe(0n);
  });

  it('two gas rebates in two wallets', async () => {
    const co = await Company.open('IFRS_COST');
    await co.priceDay('2026-05', 10);
    const rebate = receipt(10, { eventType: 'GAS_FEE', economicPurpose: 'NETWORK_FEE_REBATE' });
    await co.post('2026-05', rebate);
    await refused(co, '2026-05', await co.queue('2026-05', { ...rebate, wallet: B }));
  });

  it('two opening lots with one payload id in two wallets', async () => {
    const co = await Company.open('IFRS_COST');
    await co.opening(10, 100, { eventId: 'row-1' });
    await refused(co, '2026-05', await co.queue('2026-05', openingLot(100, 500, { eventId: 'row-1', wallet: B })));
    expect(co.ledger()).toBe(100n);
  });

  it('a swap with the digest and index of the receipt it sells', async () => {
    const co = await Company.open('IFRS_COST');
    await co.priceDay('2026-05', 10);
    await co.post('2026-05', receipt(10));
    await refused(co, '2026-05', await co.queue('2026-05', { ...sale(10, A), ...SAME }));
    expect(co.ledger()).toBe(100n);
  });

  describe('a swap of a coin into itself with the digest and index of the receipt it sells', () => {
    const intoItself = { considerationAsset: SUI, considerationQtyMinor: minor(9), considerationDecimals: 9 };

    it('is refused with its reason; the next event posts, and the month locks once it is dismissed', async () => {
      const co = await Company.open('IFRS_COST');
      await co.priceDay('2026-05', 10);
      await co.post('2026-05', receipt(10));
      const id = await co.queue('2026-05', { ...sale(10, A), ...SAME, ...intoItself });
      const next = await co.queue('2026-05', { quantityMinor: minor(5) });
      expect((await ok(co.c.runRules('2026-05'))).json()).toMatchObject({ posted: 1, skipped: 1 });
      expect([co.status(id), co.status(next)]).toEqual(['AUTO', 'POSTED']);
      expect(co.ledger()).toBe(15n * 10n);
      expect(await co.reasons('2026-05')).toEqual([[id, 'ARRIVAL_INTO_LOT_BEING_SOLD']]);
      await co.revalue('2026-05', 10);
      expect((await co.c.light('2026-05', 'classification')).status).toBe('red');
      await dismiss(co, '2026-05', id);
      await co.lock('2026-05');
    });

    it('with its own index it posts', async () => {
      const co = await Company.open('IFRS_COST');
      await co.priceDay('2026-05', 10);
      await co.post('2026-05', receipt(10));
      await co.post('2026-05', { ...sale(10, A), ...SAME, eventIndex: 1, ...intoItself });
      expect(co.ledger()).toBe(9n * 10n);
    });
  });

  it('the other lot is sold out: its id is still taken', async () => {
    const co = await Company.open('IFRS_COST');
    await co.priceDay('2026-05', 10);
    await co.post('2026-05', receipt(10));
    await co.sell('2026-05', 10);
    await refused(co, '2026-05', await co.queue('2026-05', receipt(10, { wallet: B })));
  });

  it('a second arrival in the same wallet and coin still posts', async () => {
    const co = await Company.open('IFRS_COST');
    await co.priceDay('2026-05', 10);
    await co.post('2026-05', receipt(10));
    await co.post('2026-05', receipt(20));
    expect(co.ledger()).toBe(300n);
    expect(co.perLot()).toEqual([300n]);
  });

  it('is asked in the write itself: a lot that lands just before it still refuses the arrival', async () => {
    let landings = 0;
    for (let nth = 1; ; nth++) {
      const co = await Company.open('IFRS_COST');
      await co.priceDay('2026-05', 10);
      await co.post('2026-05', { quantityMinor: minor(1) });
      const posted = co.db.prepare("SELECT id FROM events WHERE entity_id = ? AND status = 'POSTED'").get(C) as { id: string };
      const id = await co.queue('2026-05', receipt(100, { wallet: B }));
      const real = co.db.transaction.bind(co.db);
      let started = 0;
      let landed = false;
      vi.spyOn(co.db, 'transaction').mockImplementation(((fn: (...a: unknown[]) => unknown) => {
        const t = real(fn);
        return (...args: unknown[]) => {
          if (!landed && !co.db.inTransaction && ++started === nth) {
            landed = true;
            insertLotMovement(co.db, {
              id: 'other', entityId: C, eventId: posted.id, jeId: null, lotId: 'R-SAME-0', lotSeq: 'x', periodId: '2026-05', coinType: SUI,
              wallet: A, deltaQtyMinor: '1', deltaCostMinor: '0', costBasisMethod: 'FIFO', policySetVersion: '1', idempotencyKey: 'other',
            });
          }
          return t(...args);
        };
      }) as never);
      const r = await ok(co.c.runRules('2026-05'));
      vi.restoreAllMocks();
      if (!landed) { expect(co.status(id)).toBe('POSTED'); break; } // past the last one: nothing was in the way
      landings += 1;
      expect(r.json(), `before transaction ${nth}`).toMatchObject({ posted: 0, skipped: 1 });
      expect(await co.reasons('2026-05')).toEqual([[id, REASON]]);
    }
    expect(landings).toBeGreaterThan(0);
  });
});
