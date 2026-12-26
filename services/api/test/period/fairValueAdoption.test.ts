/**
 * Design 1c §8.2: adopting fair value is a fact about the policy and the month, not about which rows a run left behind.
 * WHY: only the difference at adoption belongs in retained earnings. When "adopted" was read off the first run that found a
 * difference, a company that held nothing in its first month had its first real gain booked to equity, for good.
 */
import { describe, it, expect } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import { buildTestApp, type TestApp } from '../helpers/app.js';
import { answer, C, monthsOf, SUI, type Months } from '../helpers/month.js';
import { registerTestAsset } from '../helpers/registerTestAsset.js';
import { canonicalCoinType } from '../../src/assets/normalize.js';
import { encodeReconBreakId } from '../../src/reconciliation/breakId.js';
import { setAiSuggestion } from '../../src/store/eventStore.js';

const USDC = canonicalCoinType('0xbeef::usdc::USDC');
const [MAY, JUNE, JULY] = ['2026-05', '2026-06', '2026-07'] as const;
const END: Record<string, string> = { [MAY]: '2026-05-31', [JUNE]: '2026-06-30', [JULY]: '2026-07-31' };
const ok = async (r: Promise<LightMyRequestResponse>, status = 200) => {
  const got = await r;
  expect(got.statusCode, got.body).toBe(status);
  return got;
};

/** One SUI, or one USDC (no decimals), is a unit. Prices are in dollars, amounts in cents. */
class Company {
  private constructor(readonly app: TestApp, readonly c: Months) {}
  static async open(coins: string[]): Promise<Company> {
    const app = await buildTestApp(false);
    const co = new Company(app, monthsOf(app, { first: MAY }));
    registerTestAsset(app._db, C, USDC, 0);
    await co.elect(coins);
    return co;
  }
  elect(coins: string[]) {
    return ok(this.app.inject({ method: 'PATCH', url: '/policy/policy-set', payload: { entity: C, reason: 'r', changes: {
      accountingStandard: 'US_GAAP', asu202308Applies: Object.fromEntries(coins.map((x) => [x, true])),
    } } }));
  }
  drop(coin: string) {
    return this.app.inject({ method: 'PATCH', url: '/policy/policy-set', payload: { entity: C, reason: 'r', changes: { asu202308Applies: { [coin]: false } } } });
  }
  price(asOf: string, dollars: string, coinType = SUI) { return ok(this.c.post('prices', { coinType, asOf, price: dollars }), 201); }
  private async post(month: string, time: string, over: Record<string, unknown>) {
    const id = await this.c.arrive(time, over);
    setAiSuggestion(this.app._db, id, { aiEventType: 's', aiPurpose: 's', aiCounterparty: null, aiConfidence: 0.95, aiReasoning: 's', nextStatus: 'AUTO' });
    expect((await ok(this.c.runRules(month))).json()).toMatchObject({ posted: 1, skipped: 0 });
  }
  opening(costMinor: string, coin = SUI) {
    return this.post(MAY, `${MAY}-01T00:00:00Z`, { eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', openingCostMinor: costMinor,
      coinType: coin, ...(coin === USDC ? { assetDecimals: 0, quantityMinor: '1' } : {}) });
  }
  async buy(month: string, dollars: string) {
    await this.price(`${month}-10`, dollars);
    await this.post(month, `${month}-10T00:00:00Z`, {});
  }
  async sell(month: string, dollars: number) {
    await this.price(`${month}-20`, '1.00', USDC);
    await this.post(month, `${month}-20T00:00:00Z`, { eventType: 'SPOT_TRADE_SWAP', economicPurpose: 'SPOT_TRADE_SWAP',
      considerationAsset: USDC, considerationQtyMinor: String(dollars), considerationDecimals: 0 });
    await this.ties(month);
  }
  async revalue(month: string, dollars: string, usdc?: string) {
    await this.price(END[month]!, dollars);
    if (usdc) await this.price(END[month]!, usdc, USDC);
    await ok(this.c.revalue(month), 201);
    await this.ties(month);
  }
  async lock(month: string) {
    const { rows } = (await ok(this.app.inject({ method: 'GET', url: `/entities/${C}/reconciliation?periodId=${month}` }))).json() as { rows: Array<{ wallet: string; coinType: string; material: boolean }> };
    for (const r of rows.filter((x) => x.material)) {
      await ok(this.c.post(`recon-breaks/${encodeURIComponent(encodeReconBreakId(r.wallet, r.coinType))}/disposition`, { periodId: month, state: 'resolved', reasonCode: 'timing' }));
    }
    await ok(this.c.lock(month));
  }
  /** Credit less debit, from the journal alone. */
  credit(account: string, month?: string): number {
    const rows = this.app._db.prepare('SELECT je_json AS j, period_id AS p FROM journal_entries WHERE entity_id = ?').all(C) as Array<{ j: string; p: string }>;
    return rows.filter((r) => month === undefined || r.p === month)
      .flatMap((r) => (JSON.parse(r.j) as { lines: Array<{ account: string; side: string; amountMinor: string }> }).lines)
      .filter((l) => l.account === account).reduce((s, l) => s + (l.side === 'CREDIT' ? 1 : -1) * Number(l.amountMinor), 0);
  }
  profit(): number {
    return ['DisposalGain', 'DisposalLoss', 'UnrealizedGainCryptoPnL', 'UnrealizedLossCryptoPnL'].reduce((s, a) => s + this.credit(a), 0);
  }
  /** Per coin, the roll-forward (from the lots) closes at the ledger's balance. */
  private async ties(month: string) {
    const rf = (await ok(this.app.inject({ method: 'GET', url: `/entities/${C}/roll-forward?from=${month}&to=${month}` }))).json() as { identitiesOk: boolean; rows: Array<{ identityOk: boolean }> };
    expect([rf.identitiesOk, rf.rows.length > 0, rf.rows.every((r) => r.identityOk)]).toEqual([true, true, true]);
  }
}
const GAIN = 'UnrealizedGainCryptoPnL';

describe('fair value elected before May', () => {
  it('nothing held in May: what June buys at 1,000 and values at 1,300 is a profit of 300', async () => {
    const co = await Company.open([SUI]);
    await co.lock(MAY);
    await co.buy(JUNE, '10.00');
    await co.revalue(JUNE, '13.00');
    expect([co.credit('RetainedEarnings'), co.credit(GAIN)]).toEqual([0, 300]);
  });

  it('bought in May at 1,000 and still worth it, 1,300 in June, sold in July for 1,400: the profit is 400', async () => {
    const co = await Company.open([SUI]);
    await co.buy(MAY, '10.00');
    await co.revalue(MAY, '10.00');
    await co.lock(MAY);
    await co.revalue(JUNE, '13.00');
    expect([co.credit('RetainedEarnings'), co.credit(GAIN)]).toEqual([0, 300]);
    await co.lock(JUNE);
    await co.sell(JULY, 14);
    expect([co.credit('RetainedEarnings'), co.profit(), co.credit(GAIN)]).toEqual([0, 400, 0]);
  });

  it('a holding worth more than its cost in May: that difference is the transition, later changes are profit or loss', async () => {
    const co = await Company.open([SUI]);
    await co.opening('1000');
    await co.revalue(MAY, '12.00');
    expect([co.credit('RetainedEarnings'), co.profit()]).toEqual([200, 0]);
    await co.lock(MAY);
    await co.revalue(JUNE, '13.00');
    expect([co.credit('RetainedEarnings'), co.profit()]).toEqual([200, 100]);
    await co.lock(JUNE);
    await co.revalue(JULY, '9.00'); // 400 down
    expect([co.credit('RetainedEarnings'), co.profit()]).toEqual([200, -300]);
  });

  it('in the adoption month a rerun that is the first to find a difference still books the transition', async () => {
    const co = await Company.open([SUI]);
    await co.opening('1000');
    await co.revalue(MAY, '10.00');
    await co.revalue(MAY, '13.00');
    expect([co.credit('RetainedEarnings'), co.profit()]).toEqual([300, 0]);
  });
});

it('a coin elected in June while held at cost has its own transition in June, whatever the first coin did in May', async () => {
  const co = await Company.open([SUI]);
  await co.opening('1000');
  await co.opening('100', USDC);
  await co.revalue(MAY, '12.00', '1.00');
  expect([co.credit('RetainedEarnings'), co.profit()]).toEqual([200, 0]);
  await co.lock(MAY);
  await co.elect([USDC]);
  await co.revalue(JUNE, '13.00', '1.50'); // SUI 100 up on May; USDC 50 above cost
  expect([co.credit('RetainedEarnings', JUNE), co.profit()]).toEqual([50, 100]);
});

describe('two coins elected before May, each with its own transition', () => {
  it('USDC first differs from cost when May is run again: the 50 is its transition, although SUI has had its own', async () => {
    const co = await Company.open([SUI, USDC]);
    await co.opening('1000');
    await co.opening('100', USDC);
    await co.revalue(MAY, '12.00', '1.00');
    expect([co.credit('RetainedEarnings'), co.profit()]).toEqual([200, 0]);
    await co.revalue(MAY, '13.00', '1.50'); // SUI has its transition: 100 more is profit. USDC: 150 - 100
    expect([co.credit('RetainedEarnings'), co.profit()]).toEqual([200 + 50, 100]);
  });
});

describe('elected, dropped and elected again', () => {
  it('nothing valued the first time: the month it is taken up again is an adoption month', async () => {
    const co = await Company.open([SUI]);
    await co.lock(MAY);
    await ok(co.drop(SUI));
    await co.buy(JUNE, '10.00');
    await co.price(END[JUNE]!, '10.00');
    await ok(co.c.revalue(JUNE), 201); // at cost: no roll-forward to tie
    await co.lock(JUNE);
    await co.elect([SUI]);
    await co.revalue(JULY, '13.00');
    expect([co.credit('RetainedEarnings'), co.profit()]).toEqual([300, 0]);
  });

  it('once a transition is booked the coin cannot be dropped, even after it is all sold: no coin has two', async () => {
    const co = await Company.open([SUI]);
    await co.opening('1000');
    await co.revalue(MAY, '12.00');
    expect(answer(await co.drop(SUI))).toEqual([409, 'POLICY_BASIS_LOCKED']);
    await co.lock(MAY);
    await co.sell(JUNE, 12);
    expect(answer(await co.drop(SUI))).toEqual([409, 'POLICY_BASIS_LOCKED']);
  });
});
