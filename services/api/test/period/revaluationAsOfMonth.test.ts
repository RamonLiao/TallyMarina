/**
 * A month's revaluation preview is about what the month held at its end.
 * WHY: a locked month is read as history. If its card values what the company holds now, a closed month shows a loss on
 * units it never had, or loses units it did have. Every expected amount is units times price, written out here.
 */
import { describe, it, expect } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import { buildTestApp, type TestApp } from '../helpers/app.js';
import { C, monthsOf, SUI, type Months } from '../helpers/month.js';
import { lockThrough } from '../helpers/periods.js';
import { registerTestAsset } from '../helpers/registerTestAsset.js';
import { canonicalCoinType } from '../../src/assets/normalize.js';
import { setAiSuggestion } from '../../src/store/eventStore.js';
import type { PreviewDTO } from '../../src/revaluation/orchestrate.js';

const USDC = canonicalCoinType('0xbeef::usdc::USDC');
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
  private constructor(readonly app: TestApp, readonly c: Months) {}

  static async open(basis: Basis): Promise<Company> {
    const app = await buildTestApp(false);
    const co = new Company(app, monthsOf(app, { first: '2026-05' }));
    registerTestAsset(app._db, C, USDC, 0);
    if (basis !== 'IFRS_COST') await co.policy({ accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: basis === 'GAAP_FV' } });
    return co;
  }
  async policy(changes: Record<string, unknown>): Promise<void> {
    await ok(this.app.inject({ method: 'PATCH', url: '/policy/policy-set', payload: { entity: C, reason: 'r', changes } }));
  }
  private async post(month: string, over: Record<string, unknown>): Promise<void> {
    const id = await this.c.arrive(new Date(Date.parse(`${month}-10T00:00:00Z`) + 1000 * this.second++).toISOString(), over);
    setAiSuggestion(this.app._db, id, {
      aiEventType: 'seed', aiPurpose: 'seed', aiCounterparty: null, aiConfidence: 0.9, aiReasoning: 'seed', nextStatus: 'AUTO',
    });
    expect((await ok(this.c.runRules(month))).json()).toMatchObject({ posted: 1, skipped: 0 });
  }
  opening(units: number, cost: number): Promise<void> {
    return this.post('2026-05', {
      eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', quantityMinor: minor(units), openingCostMinor: String(cost),
    });
  }
  async buy(month: string, units: number, price: number): Promise<void> {
    await this.c.price(`${month}-10`, cents(price));
    await this.post(month, { quantityMinor: minor(units) });
  }
  async sell(month: string, units: number): Promise<void> {
    await ok(this.c.post('prices', { coinType: USDC, asOf: `${month}-10`, price: '1.00' }), 201);
    await this.post(month, {
      eventType: 'SPOT_TRADE_SWAP', economicPurpose: 'SPOT_TRADE_SWAP', quantityMinor: minor(units),
      considerationAsset: USDC, considerationQtyMinor: '5', considerationDecimals: 0,
    });
  }
  async revalue(month: string, price: number): Promise<void> {
    await this.c.price(LAST_DAY[month]!, cents(price));
    await ok(this.c.post('prices', { coinType: USDC, asOf: LAST_DAY[month]!, price: '1.00' }), 201);
    await ok(this.c.revalue(month), 201);
  }
  lock(month: string): void { lockThrough(this.app._db, C, month); }
  async preview(month: string): Promise<PreviewDTO> {
    return (await ok(this.app.inject({ method: 'GET', url: `/entities/${C}/revaluation/preview?periodId=${month}` }))).json() as PreviewDTO;
  }
}

/** The coins shown, with the units and amounts of each lot under them. */
const shown = (p: PreviewDTO) => p.rows.map((r) => ({
  coin: r.coinType, basis: r.basis, prior: r.priorCarryingMinor, current: r.currentValueMinor, delta: r.deltaMinor,
  lots: r.lots.map((l) => [l.qtyMinor, l.priorCarryingMinor, l.currentValueMinor, l.deltaMinor]),
}));
/** One coin with one lot of `units`, carried at `prior` before the month's run and worth `current` at its end. */
const oneLot = (basis: Basis, units: number, prior: number, current: number) => {
  const [p, c, d] = [String(prior), String(current), String(current - prior)] as const;
  return [{ coin: SUI, basis, prior: p, current: c, delta: d, lots: [[minor(units), p, c, d]] }];
};
/** What running the month again would book: the run's write-down taken back, and made again. */
const takenBackAndMadeAgain = (basis: Basis, loss: number) => {
  const account = basis === 'GAAP_FV' ? 'UnrealizedLossCryptoPnL' : 'ImpairmentLoss';
  const line = (acc: string, side: string) => ({ account: acc, side, amountMinor: String(loss) });
  return [line(account, 'CREDIT'), line('DigitalAssets', 'DEBIT'), line(account, 'DEBIT'), line('DigitalAssets', 'CREDIT')];
};

/** What June does after May is locked. */
const JUNE: Record<string, (co: Company) => Promise<void>> = {
  'buys 7 units at 20': (co) => co.buy('2026-06', 7, 20),
  'buys 7 units at 20 and is revalued': async (co) => { await co.buy('2026-06', 7, 20); await co.revalue('2026-06', 6); },
  'sells 40 of the 100': (co) => co.sell('2026-06', 40),
  'sells 40 of the 100 and is revalued': async (co) => { await co.sell('2026-06', 40); await co.revalue('2026-06', 6); },
  'sells all 100': (co) => co.sell('2026-06', 100),
  'sells all 100, buys 7 at 20 and is revalued': async (co) => {
    await co.sell('2026-06', 100); await co.buy('2026-06', 7, 20); await co.revalue('2026-06', 6);
  },
};

describe('a locked month previews its own holdings, whatever the next month does', () => {
  it.each(BASES.flatMap((basis) => Object.keys(JUNE).map((name) => [basis, name] as const)))('%s: June %s', async (basis, name) => {
    const co = await Company.open(basis);
    await co.opening(100, 1000);
    await co.revalue('2026-05', 9);
    await co.revalue('2026-05', 8);
    // The second run replaces the first. On fair value the first run's 1000 → 900 is the change to the standard, which stays.
    const prior = basis === 'GAAP_FV' ? 100 * 9 : 1000;
    const atLock = await co.preview('2026-05');
    co.lock('2026-05');
    await JUNE[name]!(co);

    const may = await co.preview('2026-05');
    expect(shown(may)).toEqual(oneLot(basis, 100, prior, 100 * 8));
    expect(may.journalDraft).toEqual(takenBackAndMadeAgain(basis, prior - 100 * 8));
    expect(may.priceMissing).toEqual([]);
    expect(may).toEqual(atLock);
  });

  it.each(BASES)('%s: a month that held nothing shows nothing', async (basis) => {
    const co = await Company.open(basis);
    await co.c.price(LAST_DAY['2026-05']!, '1.50');
    co.lock('2026-05');
    await co.buy('2026-06', 7, 200); // 14.00, and 10.50 at May's end price
    expect(await co.preview('2026-05')).toEqual({ rows: [], journalDraft: [], priceMissing: [] });
    await co.revalue('2026-06', 150);
    expect(await co.preview('2026-05')).toEqual({ rows: [], journalDraft: [], priceMissing: [] });
  });
});

describe('a month in the middle', () => {
  it.each(BASES)('%s: starts from what earlier months left, counts its own sale, and not what comes after', async (basis) => {
    const co = await Company.open(basis);
    await co.opening(100, 1000);
    await co.revalue('2026-05', 9);
    co.lock('2026-05');
    await co.sell('2026-06', 40);
    await co.revalue('2026-06', 8);
    co.lock('2026-06');
    await co.sell('2026-07', 30);
    await co.revalue('2026-07', 7);

    const sui = shown(await co.preview('2026-06')).filter((r) => r.coin === SUI);
    expect(sui).toEqual(oneLot(basis, 60, 60 * 9, 60 * 8)); // carried at May's 9
  });

  // Everything the company still carried under IFRS is sold, so July may change the standard. May's write-down cannot be
  // read on another basis: June is shown under the policy it was locked with (design 1c §8.2).
  it('is shown under the policy it was locked with', async () => {
    const co = await Company.open('IFRS_COST');
    await co.opening(100, 1000);
    await co.revalue('2026-05', 9);
    co.lock('2026-05');
    await co.revalue('2026-06', 8);
    co.lock('2026-06');
    await co.sell('2026-07', 100);
    await co.policy({ accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: true } });

    expect(shown(await co.preview('2026-06'))).toEqual(oneLot('IFRS_COST', 100, 100 * 9, 100 * 8));
  });
});
