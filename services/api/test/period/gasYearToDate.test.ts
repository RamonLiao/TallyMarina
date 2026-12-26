/**
 * Design 1c §13 (C11): a gas rebate first offsets the gas expense recognised in the same fiscal year, and only what is
 * left is income. WHY: closing the books by the month must not turn into income a refund of gas that was paid, and
 * expensed, a month earlier in the same year; and a new year owes nothing to the last one.
 */
import { describe, it, expect } from 'vitest';
import type { Db } from '../../src/store/db.js';
import { buildTestApp, addTestMember, type TestApp } from '../helpers/app.js';
import { insertEntity } from '../../src/store/entityStore.js';
import { insertEvent, setAiSuggestion } from '../../src/store/eventStore.js';
import { insertJournalEntry } from '../../src/store/journalStore.js';
import { insertPricePoint } from '../../src/store/pricePointStore.js';
import { lockThrough, withPeriods } from '../helpers/periods.js';

const E = 'e1';
const COIN = '0xgas::coin::COIN'; // priced at 1 minor unit each, so that quantity and amount are the same number

interface Line { account: string; side: string; amountMinor: string; leg: string }

class Company {
  private constructor(readonly app: TestApp, readonly db: Db) {}

  static async open(o: { first?: string; fiscalYearStartMonth?: number } = {}): Promise<Company> {
    const app = await buildTestApp(false);
    insertEntity(app._db, { id: E, displayName: 'Acme', chainObjectId: '0xc', originalPackageId: '0xp' });
    withPeriods(app._db, E, { first: '2026-05', ...o });
    addTestMember(app._db, E);
    const co = new Company(app, app._db);
    co.event('opening', `${o.first ?? '2026-05'}-01`, 1000, { eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', openingCostMinor: '1000' });
    return co;
  }
  private event(id: string, day: string, quantity: number, over: Record<string, unknown>): void {
    insertPricePoint(this.db, {
      entityId: E, coinType: COIN, asOf: day, priceMinor: '1', quoteCurrency: 'USD', principalMarket: 'manual', source: 'manual', level: 'LEVEL_2',
    });
    const raw = {
      schemaVersion: 'v1', eventId: id, eventType: 'GAS_FEE', eventGroupId: null, entityId: E, bookId: 'main', wallet: '0xw',
      counterparty: null, coinType: COIN, assetDecimals: 0, quantityMinor: String(quantity), eventTime: `${day}T00:00:00Z`,
      economicPurpose: 'NETWORK_FEE', ownershipChange: true, considerationAsset: null, considerationQtyMinor: null,
      considerationDecimals: null, rawPayloadHash: 'h', txDigest: `D-${id}`, eventIndex: 0, ...over,
    };
    insertEvent(this.db, { id, entityId: E, rawJson: JSON.stringify(raw) }, Date.now());
    setAiSuggestion(this.db, id, {
      aiEventType: raw.eventType, aiPurpose: 'seed', aiCounterparty: null, aiConfidence: 0.9, aiReasoning: 'seed', nextStatus: 'AUTO',
    });
  }
  gas(day: string, amount: number): void { this.event(`gas-${day}`, day, amount, {}); }
  rebate(day: string, amount: number): void { this.event(`rebate-${day}`, day, amount, { economicPurpose: 'NETWORK_FEE_REBATE' }); }
  async post(periodId: string): Promise<void> {
    const r = await this.app.inject({ method: 'POST', url: `/entities/${E}/run-rules`, payload: { periodId } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ skipped: 0 });
  }
  lock(periodId: string): void { lockThrough(this.db, E, periodId); }
  entries(periodId: string): Array<{ event: string; lines: Line[] }> {
    return (this.db.prepare('SELECT event_id AS event, je_json AS j FROM journal_entries WHERE entity_id = ? AND period_id = ? ORDER BY event_id')
      .all(E, periodId) as Array<{ event: string; j: string }>).map(({ event, j }) => ({ event, lines: (JSON.parse(j) as { lines: Line[] }).lines }));
  }
  /** What the month's report shows: expense as a debit, income as a credit. */
  month(periodId: string): { expense: bigint; income: bigint } {
    const net = (account: string) => this.entries(periodId).flatMap((e) => e.lines).filter((l) => l.account === account)
      .reduce((s, l) => s + (l.side === 'DEBIT' ? BigInt(l.amountMinor) : -BigInt(l.amountMinor)), 0n);
    return { expense: net('GasFeeExpense'), income: -net('GasRebateIncome') };
  }
}

/** 100 of gas in May, then a net rebate in June. */
async function mayThenJune(rebate: number, o: { fiscalYearStartMonth?: number } = {}): Promise<Company> {
  const co = await Company.open(o);
  co.gas('2026-05-20', 100);
  await co.post('2026-05');
  co.lock('2026-05');
  const may = co.entries('2026-05');
  co.rebate('2026-06-10', rebate);
  await co.post('2026-06');
  expect(co.entries('2026-05')).toEqual(may); // the locked month is read, never written
  return co;
}

describe('C11: a gas rebate offsets the gas of its fiscal year', () => {
  it('60 back in June on 100 spent in May: June shows expense -60 and no income', async () => {
    const co = await mayThenJune(60);
    expect(co.month('2026-06')).toEqual({ expense: -60n, income: 0n });
    const tb = (await co.app.inject({ method: 'GET', url: `/entities/${E}/trial-balance?from=2026-06&to=2026-06` })).body;
    expect(tb).toContain('GasFeeExpense');
    expect(tb).not.toContain('GasRebateIncome');
  });

  it('160 back: the 100 spent is offset and 60 is income', async () => {
    expect((await mayThenJune(160)).month('2026-06')).toEqual({ expense: -100n, income: 60n });
  });

  it('with a fiscal year that starts in June, May’s gas belongs to the last year: 60 is income', async () => {
    expect((await mayThenJune(60, { fiscalYearStartMonth: 6 })).month('2026-06')).toEqual({ expense: 0n, income: 60n });
  });

  it('with a fiscal year that starts in May, May’s gas still counts', async () => {
    expect((await mayThenJune(60, { fiscalYearStartMonth: 5 })).month('2026-06')).toEqual({ expense: -60n, income: 0n });
  });

  // November and January are one fiscal year when it starts in October, and two when it starts in January.
  it.each([[10, { expense: -60n, income: 0n }], [1, { expense: 0n, income: 60n }]])('across the turn of the year, starting in month %i', async (start, expected) => {
    const co = await Company.open({ first: '2025-11', fiscalYearStartMonth: start });
    co.gas('2025-11-20', 100);
    await co.post('2025-11');
    co.lock('2025-12');
    co.rebate('2026-01-10', 60);
    await co.post('2026-01');
    expect(co.month('2026-01')).toEqual(expected);
  });

  it('what one month offset is not offset again in the next', async () => {
    const co = await mayThenJune(60);
    co.lock('2026-06');
    co.rebate('2026-07-10', 60);
    await co.post('2026-07');
    expect(co.month('2026-07')).toEqual({ expense: -40n, income: 20n });
  });

  /** 100 of gas, 100 back on the 10th, and then another 100 back dated two days before it. */
  async function lateRebateInMay(): Promise<Company> {
    const co = await Company.open();
    co.gas('2026-05-05', 100);
    co.rebate('2026-05-10', 100);
    await co.post('2026-05');
    co.rebate('2026-05-08', 100);
    await co.post('2026-05');
    return co;
  }
  const amounts = (co: Company, month: string) => co.entries(month).flatMap((e) => e.lines).map((l) => l.amountMinor);

  it('a rebate that arrives late does not offset gas a later-dated one already offset', async () => {
    const co = await lateRebateInMay();
    expect(co.month('2026-05')).toEqual({ expense: 0n, income: 100n });
    co.lock('2026-05');
    co.rebate('2026-06-10', 50);
    await co.post('2026-06');
    expect(co.entries('2026-06')).toEqual([{ event: 'rebate-2026-06-10', lines: [
      expect.objectContaining({ account: 'DigitalAssets', side: 'DEBIT', amountMinor: '50' }),
      expect.objectContaining({ account: 'GasRebateIncome', side: 'CREDIT', amountMinor: '50' }),
    ] }]);
    expect([...amounts(co, '2026-05'), ...amounts(co, '2026-06')].filter((a) => a.startsWith('-'))).toEqual([]);
  });

  it('a late rebate still offsets what the later-dated ones left', async () => {
    const co = await Company.open();
    co.gas('2026-05-05', 100);
    co.rebate('2026-05-10', 70);
    co.gas('2026-05-20', 500); // spent after both: not theirs to offset
    await co.post('2026-05');
    co.rebate('2026-05-08', 100);
    await co.post('2026-05');
    expect(co.month('2026-05')).toEqual({ expense: 500n, income: 70n });
  });

  // Books written before the cap looked ahead can hold a year that is already below zero.
  it('when more was offset than was spent, a rebate is income in full and no line is negative', async () => {
    const co = await lateRebateInMay();
    co.lock('2026-05');
    insertJournalEntry(co.db, {
      id: 'over', entityId: E, eventId: 'rebate-2026-05-10', idempotencyKey: 'over', leafHash: 'over', periodId: '2026-05',
      jeJson: JSON.stringify({ idempotencyKey: 'over', lineageHash: 'h', reversalOf: null, lines: [
        { account: 'GasRebateIncome', side: 'DEBIT', amountMinor: '100', leg: 'x' }, { account: 'GasFeeExpense', side: 'CREDIT', amountMinor: '100', leg: 'x' },
      ] }),
    });
    co.rebate('2026-06-10', 50);
    await co.post('2026-06');
    expect(co.month('2026-06')).toEqual({ expense: 0n, income: 50n });
    expect(amounts(co, '2026-06')).toEqual(['50', '50']);
  });

  describe('June posted in two batches gives the entries of one', () => {
    const JUNE: Array<['gas' | 'rebate', string, number]> = [
      ['gas', '2026-06-05', 30], ['rebate', '2026-06-10', 90], ['gas', '2026-06-15', 20], ['rebate', '2026-06-20', 75],
    ];
    async function june(...batches: Array<typeof JUNE>): Promise<Company> {
      const co = await Company.open();
      co.gas('2026-05-20', 100);
      await co.post('2026-05');
      co.lock('2026-05');
      for (const batch of batches) {
        for (const [kind, day, amount] of batch) co[kind](day, amount);
        await co.post('2026-06');
      }
      return co;
    }
    it.each([1, 2, 3])('split after event %i', async (n) => {
      const [one, two] = [await june(JUNE), await june(JUNE.slice(0, n), JUNE.slice(n))];
      expect(two.entries('2026-06')).toEqual(one.entries('2026-06'));
      // 130 spent, 90 back: 40 left; 20 more spent, 75 back: 60 offset, 15 income.
      expect(one.month('2026-06')).toEqual({ expense: 30n - 90n + 20n - 60n, income: 15n });
    });
  });
});
