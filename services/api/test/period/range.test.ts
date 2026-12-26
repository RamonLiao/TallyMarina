/**
 * Design 1c §7, §8.2 and C7: reports over a range of months.
 * WHY: a quarter is not kept anywhere. It is right only if it says what its three months say, and the months are right
 * only if some figure was worked out by hand: the same mistake in both would pass a comparison alone.
 */
import { describe, it, expect } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import type { Db } from '../../src/store/db.js';
import { buildTestApp, type TestApp } from '../helpers/app.js';
import { answer, C, monthsOf, SUI, type Months } from '../helpers/month.js';
import { lockThrough } from '../helpers/periods.js';
import { registerTestAsset } from '../helpers/registerTestAsset.js';
import { canonicalCoinType } from '../../src/assets/normalize.js';
import { getEvent, setAiSuggestion } from '../../src/store/eventStore.js';
import type { RollForward } from '../../src/reports/rollForward.js';
import type { TrialBalance } from '../../src/reports/trialBalance.js';

const USDC = canonicalCoinType('0xbeef::usdc::USDC');
const UNIT = 1_000_000_000n; // one SUI
const cents = (n: number): string => `${Math.floor(n / 100)}.${String(n % 100).padStart(2, '0')}`;
const ok = async (r: Promise<LightMyRequestResponse>, status = 200) => {
  const got = await r;
  expect(got.statusCode, got.body).toBe(status);
  return got;
};
type Report<T> = T & { hasOpen: boolean; drift: { dimensions: { light: string }[] } | null; meta: Record<string, string> };

/** One company worked on month by month through its routes. Prices are cents a unit. */
class Company {
  private second = 0;
  private constructor(readonly app: TestApp, readonly db: Db, readonly c: Months) {}

  static async open(first: string, policy: Record<string, unknown> | null): Promise<Company> {
    const app = await buildTestApp(false);
    const co = new Company(app, app._db, monthsOf(app, { first }));
    registerTestAsset(co.db, C, USDC, 0);
    if (policy) await co.policy(policy);
    return co;
  }
  async policy(changes: Record<string, unknown>): Promise<void> {
    await ok(this.app.inject({ method: 'PATCH', url: '/policy/policy-set', payload: { entity: C, reason: 'r', changes } }));
  }
  /** Prices of the 10th, when everything of a month happens. */
  async day(month: string, sui: number, usdc = 100): Promise<void> {
    await this.c.price(`${month}-10`, cents(sui));
    await ok(this.c.post('prices', { coinType: USDC, asOf: `${month}-10`, price: cents(usdc) }), 201);
  }
  async post(month: string, over: Record<string, unknown>): Promise<void> {
    const id = await this.c.arrive(new Date(Date.parse(`${month}-10T00:00:00Z`) + 1000 * this.second++).toISOString(), over);
    if (over.eventType === 'OPENING_LOT') await this.c.classify(); // approved as it arrives, no model asked
    else {
      setAiSuggestion(this.db, id, {
        aiEventType: 'seed', aiPurpose: 'seed', aiCounterparty: null, aiConfidence: 0.9, aiReasoning: 'seed', nextStatus: 'AUTO',
      });
    }
    await ok(this.c.runRules(month));
    expect(getEvent(this.db, id)!.status).toBe('POSTED');
  }
  opening = (month: string, units: number, cost: number) => this.post(month, {
    eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', quantityMinor: String(BigInt(units) * UNIT), openingCostMinor: String(cost),
  });
  buy = (month: string, units: number) => this.post(month, { quantityMinor: String(BigInt(units) * UNIT) });
  sell = (month: string, units: number, usdc = 5) => this.post(month, {
    eventType: 'SPOT_TRADE_SWAP', economicPurpose: 'SPOT_TRADE_SWAP', quantityMinor: String(BigInt(units) * UNIT),
    considerationAsset: USDC, considerationQtyMinor: String(usdc), considerationDecimals: 0,
  });
  async revalue(month: string, sui: number, usdc = 100): Promise<void> {
    const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);
    await this.c.price(last, cents(sui));
    await ok(this.c.post('prices', { coinType: USDC, asOf: last, price: cents(usdc) }), 201);
    await ok(this.c.revalue(month), 201);
  }
  lock(month: string): void { lockThrough(this.db, C, month, this.app._auth.now()); }
  ask(report: string, from?: string, to?: string) {
    const query = { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) };
    return this.app.inject({ method: 'GET', url: `/entities/${C}/${report}`, query });
  }
  tb = async (from: string, to = from) => (await ok(this.ask('trial-balance', from, to))).json() as Report<TrialBalance>;
  rf = async (from: string, to = from) => (await ok(this.ask('roll-forward', from, to))).json() as Report<RollForward>;
}

const ASU = { accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: true, [USDC]: true } };
const sum = (xs: string[]): string => xs.reduce((s, x) => s + BigInt(x), 0n).toString();

describe('C7: a quarter says what its months say', () => {
  /** A fixed sequence of numbers (LCG), so that a failure can be run again. */
  const numbers = (seed: number) => (max: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * max);
  };
  const MONTHS = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06'];
  const RANGES = [MONTHS.slice(0, 3), MONTHS.slice(3), MONTHS, MONTHS.slice(1, 5)];

  async function sixMonths(seed: number): Promise<Company> {
    const next = numbers(seed);
    const co = await Company.open(MONTHS[0]!, ASU);
    let held = 50 + next(50);
    for (const month of MONTHS) {
      // Worked on a few days after it is over, like a real close.
      const now = Date.parse(`${month}-28T12:00:00Z`) + 8 * 86_400_000;
      co.app._auth.setNow(now);
      co.db.prepare('UPDATE session SET last_seen_at = ?, expires_at = ?').run(now, now + 86_400_000); // logged in that day
      await co.day(month, 5 + next(20), 90 + next(20));
      if (month === MONTHS[0]) await co.opening(month, held, 100 + next(2000));
      for (let i = 1 + next(4); i > 0; i--) {
        if (next(2) === 0 && held > 1) { const n = 1 + next(held - 1); await co.sell(month, n, 1 + next(400)); held -= n; }
        else { const n = 1 + next(40); await co.buy(month, n); held += n; }
      }
      await co.revalue(month, 5 + next(20), 90 + next(20));
      co.lock(month);
    }
    return co;
  }

  it.each([1, 2, 3, 4])('trial balance and roll-forward, every row and column (ledger %i)', async (seed) => {
    const co = await sixMonths(seed);
    let compared = 0;
    for (const months of RANGES) {
      const [from, to] = [months[0]!, months.at(-1)!];

      const tb = await co.tb(from, to);
      const tbs = [];
      for (const m of months) tbs.push(await co.tb(m));
      const row = (t: TrialBalance, account: string) => t.rows.find((r) => r.account === account);
      expect(tb.rows.map((r) => r.account)).toEqual(tbs.at(-1)!.rows.map((r) => r.account));
      for (const r of tb.rows) {
        expect(r, `${from}..${to} ${r.account}`).toEqual({
          account: r.account, accountClass: row(tbs.at(-1)!, r.account)!.accountClass,
          openingMinor: row(tbs[0]!, r.account)?.openingMinor ?? '0',
          debitMinor: sum(tbs.map((t) => row(t, r.account)?.debitMinor ?? '0')),
          creditMinor: sum(tbs.map((t) => row(t, r.account)?.creditMinor ?? '0')),
          closingMinor: row(tbs.at(-1)!, r.account)!.closingMinor,
        });
        compared += 1;
      }
      expect(tb.tieOut).toEqual({
        sumDebitMinor: sum(tbs.map((t) => t.tieOut.sumDebitMinor)), sumCreditMinor: sum(tbs.map((t) => t.tieOut.sumCreditMinor)),
        sumSignedClosingMinor: '0', balanced: true, failures: [],
      });

      const rf = await co.rf(from, to);
      const rfs = [];
      for (const m of months) rfs.push(await co.rf(m));
      expect(rf.rows.map((r) => r.coinType).sort()).toEqual([SUI, USDC].sort());
      for (const r of rf.rows) {
        const each = rfs.map((x) => x.rows.find((y) => y.coinType === r.coinType)!);
        expect(r, `${from}..${to} ${r.coinType}`).toEqual({
          coinType: r.coinType, identityOk: true,
          openingFvMinor: each[0]!.openingFvMinor, closingFvMinor: each.at(-1)!.closingFvMinor,
          additionsMinor: sum(each.map((x) => x.additionsMinor)), disposalsMinor: sum(each.map((x) => x.disposalsMinor)),
          gainsMinor: sum(each.map((x) => x.gainsMinor)), lossesMinor: sum(each.map((x) => x.lossesMinor)),
        });
        // Something moved: a report of zeros would agree with itself.
        expect(BigInt(r.additionsMinor)).toBeGreaterThan(0n);
        compared += 1;
      }
      expect(rf.tbTie).toEqual(rfs.at(-1)!.tbTie);
      expect(rf.identitiesOk).toBe(true);
    }
    expect(compared).toBeGreaterThan(RANGES.length * 6);
  }, 30_000);

  // April: 100 units opened at 1000, worth 12 each at the end (+200). May: 40 of them go at the 12 they are carried at,
  // the 60 left fall to 11 (-60). June: 10 more for 90, everything ends at 13 (+60 x 2, +10 x 4).
  it('the figures of one quarter, worked out by hand', async () => {
    const co = await Company.open('2026-04', { accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: true } });
    await co.day('2026-04', 10);
    await co.opening('2026-04', 100, 1000);
    await co.revalue('2026-04', 12);
    co.lock('2026-04');
    await co.day('2026-05', 11);
    await co.sell('2026-05', 40, 5);
    await co.revalue('2026-05', 11);
    co.lock('2026-05');
    await co.day('2026-06', 9);
    await co.buy('2026-06', 10);
    await co.revalue('2026-06', 13);

    const quarter = await co.rf('2026-04', '2026-06');
    expect(quarter.rows).toEqual([{
      coinType: SUI, openingFvMinor: '0', additionsMinor: String(1000 + 90), disposalsMinor: String(40 * 12),
      gainsMinor: String(200 + 60 * 2 + 10 * 4), lossesMinor: String(60), closingFvMinor: String(70 * 13), identityOk: true,
    }]);
    expect((await co.rf('2026-05', '2026-06')).rows[0]).toMatchObject({
      openingFvMinor: '1200', additionsMinor: '90', disposalsMinor: '480', gainsMinor: '160', lossesMinor: '60', closingFvMinor: '910',
    });
    // The trial balance shows the opening lot as opening, and next to the SUI the 5 USDC received, at 1.00.
    const assets = (await co.tb('2026-04', '2026-06')).rows.find((r) => r.account === 'DigitalAssets')!;
    expect([assets.openingMinor, assets.closingMinor]).toEqual(['1000', String(910 + 500)]);
  });
});

describe('which months a range holds', () => {
  async function mayAndJune(): Promise<Company> {
    const co = await Company.open('2026-05', null);
    await co.day('2026-05', 10);
    await co.opening('2026-05', 100, 1000);
    co.lock('2026-05');
    await co.day('2026-06', 10);
    await co.buy('2026-06', 10);
    return co;
  }

  it.each(['trial-balance', 'roll-forward'])('%s: a start before the first month counts from the first month', async (report) => {
    const co = await mayAndJune();
    const read = async (from: string) => {
      const body = (await ok(co.ask(report, from, '2026-06'))).json() as { meta: Record<string, unknown> };
      delete body.meta.generatedAt;
      return body;
    };
    expect(await read('2026-01')).toEqual(await read('2026-05'));
  });

  it.each(['trial-balance', 'roll-forward'])('%s: both ends are needed, in order, and months of the company', async (report) => {
    const co = await mayAndJune();
    const ask = async (from?: string, to?: string) => answer(await co.ask(report, from, to));
    expect(await ask()).toEqual([400, 'PERIOD_ID_REQUIRED']);
    expect(await ask('2026-05')).toEqual([400, 'PERIOD_ID_REQUIRED']);
    expect(await ask(undefined, '2026-06')).toEqual([400, 'PERIOD_ID_REQUIRED']);
    expect(await ask('2026-06', '2026-05')).toEqual([400, 'VALIDATION']);
    for (const bad of ['2026-13', 'garbage', '2026-Q2', '2027-01', '9999-12']) {
      expect(await ask(bad, '2026-06'), bad).toEqual([404, 'PERIOD_NOT_FOUND']);
      expect(await ask('2026-05', bad), bad).toEqual([404, 'PERIOD_NOT_FOUND']);
    }
    expect(await ask('2026-01', '2026-04')).toEqual([404, 'PERIOD_NOT_FOUND']); // the end has to be there
    expect(answer(await co.app.inject({ method: 'GET', url: `/entities/${C}/${report}?periodId=2026-05` }))).toEqual([400, 'PERIOD_ID_REQUIRED']);
  });

  it('hasOpen: whether any month of the range is not locked', async () => {
    const co = await mayAndJune();
    for (const read of [co.tb, co.rf]) {
      expect((await read('2026-05')).hasOpen).toBe(false);
      expect((await read('2026-05', '2026-06')).hasOpen).toBe(true);
      expect((await read('2026-06')).hasOpen).toBe(true);
    }
    co.lock('2026-06');
    expect((await co.tb('2026-05', '2026-06')).hasOpen).toBe(false);
  });

  // The quarter is read long after its months were locked: a change to any of them has to show, not only to the last.
  it('a month changed since its lock shows in every range that holds it', async () => {
    const co = await mayAndJune();
    co.db.prepare("UPDATE period_lock SET lights_snapshot = ? WHERE entity_id = ? AND period_id = '2026-05'")
      .run(JSON.stringify([{ key: 'je', status: 'green' }]), C);
    co.lock('2026-06');
    expect((await co.tb('2026-05', '2026-06')).drift).toBeNull();
    co.db.prepare(`UPDATE journal_entries SET je_json = json_set(je_json, '$.lines[0].amountMinor', '999')
      WHERE entity_id = ? AND period_id = '2026-05'`).run(C);
    for (const read of [co.tb, co.rf]) {
      expect((await read('2026-05', '2026-06')).drift?.dimensions.map((d) => d.light)).toEqual(['je']);
      expect((await read('2026-06')).drift).toBeNull();
    }
  });
});

describe('a range over a change of accounting standard', () => {
  const NO_FIGURES = { notApplicable: true, reason: 'MIXED_STANDARDS', rows: [], tbTie: null };

  it('the roll-forward gives the reason and no totals; its months and the trial balance still answer', async () => {
    const co = await Company.open('2026-05', null);
    await co.day('2026-05', 10);
    await co.opening('2026-05', 100, 1000);
    co.lock('2026-05');
    await co.policy({ accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: true } });
    expect(await co.rf('2026-05', '2026-06')).toMatchObject(NO_FIGURES);
    expect(await co.rf('2026-05')).toMatchObject({ notApplicable: true, reason: 'IFRS' });
    expect(await co.rf('2026-06')).toMatchObject({ notApplicable: false, reason: null });
    expect(await co.rf('2026-06', '2026-07')).toMatchObject({ notApplicable: false, reason: null });
    expect((await co.tb('2026-05', '2026-06')).rows.find((r) => r.account === 'DigitalAssets')).toMatchObject({ closingMinor: '1000' });
  });

  // ASU 2023-08 is taken up per coin. May's report has no row for SUI, so a quarter with one could not agree with May.
  it('taking up fair value for a coin that was already held is such a change', async () => {
    const co = await Company.open('2026-05', { accountingStandard: 'US_GAAP' });
    await co.day('2026-05', 10);
    await co.opening('2026-05', 100, 1000);
    co.lock('2026-05');
    await co.policy({ asu202308Applies: { [SUI]: true } });
    expect(await co.rf('2026-05', '2026-06')).toMatchObject(NO_FIGURES);
    expect((await co.rf('2026-06')).rows).toHaveLength(1);
  });

  it('taking it up for a coin the company did not hold before is not', async () => {
    const co = await Company.open('2026-05', { accountingStandard: 'US_GAAP' });
    co.lock('2026-05');
    await co.policy({ asu202308Applies: { [SUI]: true } });
    await co.day('2026-06', 10);
    await co.buy('2026-06', 10);
    const quarter = await co.rf('2026-05', '2026-06');
    expect([quarter.reason, quarter.rows.map((r) => [r.openingFvMinor, r.additionsMinor, r.closingFvMinor])]).toEqual([null, [['0', '100', '100']]]);
  });
});
