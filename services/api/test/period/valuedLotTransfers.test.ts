/**
 * Design 1c-B2 §3.2, §5.3: a move between the company's own wallets takes its share of the valuation to the receiving lot.
 * WHY: nearly every lot is valued after a month end. If its valuation stayed behind, the units would start again at cost in
 * the other wallet and the next month end would book the same loss a second time; if it were lost, the lots and the ledger
 * would part. So a move changes no profit or loss, and the two lots together carry what the one did.
 */
import { describe, it, expect } from 'vitest';
import { answer, C, SUI } from '../helpers/month.js';
import { BASES, Company, ok, POLICY, sale, transfer, UNIT, USDC, WALLET_B, type Basis } from '../helpers/valuationCompany.js';
import { acquireLotSeq, foldAllRemainingLots } from '../../src/store/lotMovementStore.js';
import { insertValuation, latestRun, pnlBuckets, valuedLotIdsOfRun } from '../../src/store/revaluationStore.js';
import { buildRollForward } from '../../src/reports/rollForward.js';

const A = '0xw';
/** The loss account a month end books to on each basis. */
const LOSS: Record<Basis, string> = { IFRS_COST: 'ImpairmentLoss', GAAP_COST: 'ImpairmentLoss', GAAP_FV: 'UnrealizedLossCryptoPnL' };
const PNL = ['ImpairmentLoss', 'ImpairmentReversalGain', 'UnrealizedLossCryptoPnL', 'UnrealizedGainCryptoPnL', 'DisposalGain', 'DisposalLoss', 'GasFeeExpense'];

/** The ledger says `amount`, and the lots held add up to it (`apart`: what a row written by hand put between the two). */
const agree = (co: Company, amount: bigint, apart = 0n): void => {
  expect(co.ledger('DigitalAssets', SUI)).toBe(amount);
  expect(co.lots().reduce((s, l) => s + l.carrying, 0n)).toBe(amount + apart);
};
const lot = (units: number, cost: number, carrying: number, base: number) =>
  ({ units: BigInt(units) * UNIT, cost: BigInt(cost), carrying: BigInt(carrying), base: BigInt(base) * UNIT });
const carried = (co: Company) => co.lots().map((l) => l.carrying);
const transferIns = (co: Company) => co.db.prepare("SELECT * FROM lot_valuation WHERE entity_id = ? AND reason = 'TRANSFER_IN'").all(C) as Array<Record<string, unknown>>;

/** Posting it is refused: no error, nothing written, and the exception queue has the reason. */
async function refused(co: Company, month: string, id: string, reason: string): Promise<void> {
  const before = co.books();
  expect((await ok(co.c.runRules(month))).json()).toMatchObject({ posted: 0, skipped: 1 });
  expect(co.books()).toEqual(before);
  expect(co.status(id)).toBe('AUTO');
  expect(await co.reasons(month)).toEqual([[id, reason]]);
}

/** 100 units at a cost of 10 each, worth `price` at the end of May; May is locked. */
async function mayAt(price: number, basis: Basis = 'IFRS_COST'): Promise<Company> {
  const co = await Company.open(basis);
  await co.opening(100, 1000);
  agree(co, 1000n);
  await co.revalue('2026-05', price);
  agree(co, co.ledger('DigitalAssets', SUI));
  co.lock('2026-05');
  return co;
}

describe('the valuation moves with the units', () => {
  it.each(BASES)('%s: the move posts, nothing reaches profit or loss, and the loss is booked once', async (basis) => {
    const co = await mayAt(9, basis);
    agree(co, 900n);
    await co.move('2026-06', 30);
    expect(co.lots().map((l) => [l.units / UNIT, l.cost, l.carrying])).toEqual([[70n, 700n, 630n], [30n, 300n, 270n]]);
    if (basis !== 'GAAP_FV') expect(co.lots().map((l) => l.base / UNIT)).toEqual([70n, 30n]); // fair value has no use for it
    agree(co, 900n);
    for (const account of PNL) expect(co.ledger(account, undefined, '2026-06'), account).toBe(0n);
    expect(await co.reasons('2026-06')).toEqual([]);

    await co.revalue('2026-06', 8);
    expect(carried(co)).toEqual([560n, 240n]);
    agree(co, 800n);
    expect(co.ledger(LOSS[basis], undefined, '2026-06')).toBe(100n);
  });

  it('IFRS: what may be written back moves too, up to cost in either wallet', async () => {
    const co = await mayAt(9);
    await co.move('2026-06', 30);
    agree(co, 900n);
    await co.revalue('2026-06', 8);
    agree(co, 800n);
    co.lock('2026-06');
    await co.revalue('2026-07', 11);
    expect(carried(co)).toEqual([700n, 300n]);
    agree(co, 1000n);
    expect(co.ledger('ImpairmentReversalGain')).toBe(-200n); // a credit
  });

  // 100 went to retained earnings when fair value was taken up, 100 to profit or loss. Only the latter is ever reclassified.
  it('fair value: what went through profit or loss moves apart from what did not', async () => {
    const co = await mayAt(9, 'GAAP_FV');
    expect(co.ledger('RetainedEarnings')).toBe(100n);
    await co.revalue('2026-06', 8);
    agree(co, 800n);
    co.lock('2026-06');
    await co.move('2026-07', 30);
    agree(co, 800n);
    const ids = foldAllRemainingLots(co.db, C).map((l) => l.lotId);
    const buckets = pnlBuckets(co.db, C, ids);
    expect(ids.map((id) => buckets[id])).toEqual(['-70', '-30']);
    await co.sell('2026-07', 30, WALLET_B);
    expect(co.ledger('UnrealizedLossCryptoPnL')).toBe(70n);
    agree(co, 560n);
  });

  // Down by 100 when fair value was taken up, up by 100 through profit or loss: at cost again, but only the gain is realized.
  it('fair value: a lot back at cost still takes its share of the gain along', async () => {
    const co = await mayAt(9, 'GAAP_FV');
    await co.revalue('2026-06', 10);
    agree(co, 1000n);
    co.lock('2026-06');
    await co.move('2026-07', 30);
    agree(co, 1000n);
    await co.sell('2026-07', 30, WALLET_B);
    expect(co.ledger('UnrealizedGainCryptoPnL')).toBe(-70n);
    agree(co, 700n);
  });

  // 3 units costing 400 are worth 300 at 100 each: 100 written down. One unit takes 133 of the cost and 33 of the 100.
  it('rounding: the share is cut toward zero, the rest stays, and the last units take it', async () => {
    const co = await Company.open();
    await co.opening(3, 400);
    await co.revalue('2026-05', 100);
    co.lock('2026-05');
    agree(co, 300n);
    await co.move('2026-06', 1);
    expect(co.lots().map((l) => l.cost - l.carrying)).toEqual([67n, 33n]);
    agree(co, 300n);
    await co.move('2026-06', 2);
    expect(co.lots()).toEqual([lot(3, 400, 300, 3)]);
    agree(co, 300n);
  });

  it.each(BASES)('%s: a move across a valued and an unvalued lot', async (basis) => {
    const co = await mayAt(9, basis);
    await co.buy('2026-06', 50, 9);
    agree(co, 1350n);
    await co.move('2026-06', 120);
    expect(co.lots().map((l) => [l.units / UNIT, l.cost, l.carrying])).toEqual([[30n, 270n, 270n], [100n, 1000n, 900n], [20n, 180n, 180n]]);
    agree(co, 1350n);
    expect(transferIns(co)).toHaveLength(1);
  });

  it('written down in May and back up in June, then moved: there is nothing to take, and July starts at cost', async () => {
    const co = await mayAt(8);
    await co.revalue('2026-06', 10);
    agree(co, 1000n);
    co.lock('2026-06');
    await co.move('2026-07', 30);
    expect(carried(co)).toEqual([700n, 300n]);
    agree(co, 1000n);
    await co.revalue('2026-07', 9);
    expect(carried(co)).toEqual([630n, 270n]);
    agree(co, 900n);
  });

  it.each(BASES)('%s: from a wallet to itself, twice', async (basis) => {
    const co = await mayAt(9, basis);
    for (const [left, arrived] of [[70n, 30n], [40n, 60n]]) {
      await co.move('2026-06', 30, A, A);
      expect(co.lots().map((l) => [l.units / UNIT, l.cost, l.carrying])).toEqual([[left, left! * 10n, left! * 9n], [arrived, arrived! * 10n, arrived! * 9n]]);
      agree(co, 900n);
    }
  });

  it.each(BASES)('%s: there and back and there again over three months', async (basis) => {
    const co = await mayAt(9, basis);
    await co.move('2026-06', 30);
    agree(co, 900n);
    await co.revalue('2026-06', 8);
    agree(co, 800n);
    co.lock('2026-06');
    await co.move('2026-07', 30, WALLET_B, A);
    agree(co, 800n);
    await co.revalue('2026-07', 7);
    agree(co, 700n);
    co.lock('2026-07');
    co.app._auth.setNow(Date.parse('2026-08-15T00:00:00Z'));
    await co.move('2026-08', 30);
    expect(co.lots().map((l) => [l.units / UNIT, l.carrying])).toEqual([[40n, 280n], [30n, 210n], [30n, 210n]]);
    agree(co, 700n);
    // One line a month end, and none from the moves.
    for (const [month, amount] of [['2026-06', 100n], ['2026-07', 100n], ['2026-08', 0n]] as const) {
      for (const account of PNL) expect(co.ledger(account, undefined, month), `${month} ${account}`).toBe(account === LOSS[basis] ? amount : 0n);
    }
  });
});

describe('units arriving in a lot that is valued already', () => {
  it('a second arrival adds units, cost and write-down; what is sold later takes its share of all of it', async () => {
    const co = await mayAt(9);
    await co.move('2026-06', 30);
    agree(co, 900n);
    await co.revalue('2026-06', 8);
    agree(co, 800n);
    co.lock('2026-06');
    await co.move('2026-07', 20);
    expect(co.lots()).toEqual([lot(50, 500, 400, 50), lot(50, 500, 400, 50)]);
    agree(co, 800n);
    await co.sell('2026-07', 40, WALLET_B);
    expect(co.lots()).toEqual([lot(50, 500, 400, 50), lot(10, 100, 80, 10)]);
    agree(co, 480n);
  });

  /** The receiving lot has a row of June's run, which the source has not. June writes none by itself, so it is put in by hand. */
  async function valuedByJuneOnly(): Promise<Company> {
    const co = await mayAt(9);
    await co.move('2026-06', 30);
    await co.revalue('2026-06', 9);
    agree(co, 900n);
    const june = latestRun(co.db, C, '2026-06')!;
    expect(co.db.prepare('SELECT COUNT(*) AS n FROM lot_valuation WHERE run_id = ?').get(june.id)).toEqual({ n: 0 });
    insertValuation(co.db, {
      entityId: C, lotId: foldAllRemainingLots(co.db, C)[1]!.lotId, periodId: '2026-06', runId: june.id, seq: june.seq, basis: 'IFRS_COST',
      qtyMinor: String(30n * UNIT), priorCarryingMinor: '270', currentValueMinor: '269', deltaMinor: '-1', pricePointId: null, jeId: null,
      reason: 'IMPAIR', policySetVersion: june.policySetVersion, supersededBy: null,
    });
    expect(co.lots()).toEqual([lot(70, 700, 630, 70), lot(30, 300, 269, 30)]);
    return co;
  }

  // Both lots' rows are of earlier months. Read after the arrival, June's row would put the lot back to 30 units.
  it('valued by a later run than the source: the arrival counts after it', async () => {
    const co = await valuedByJuneOnly();
    co.lock('2026-06');
    await co.move('2026-07', 20);
    expect(co.lots()).toEqual([lot(50, 500, 450, 50), lot(50, 500, 449, 50)]);
    await co.sell('2026-07', 40, WALLET_B);
    expect(co.lots()[1]).toMatchObject({ units: 10n * UNIT, base: 10n * UNIT });
    agree(co, co.ledger('DigitalAssets', SUI), -1n);
  });

  // The source brings nothing of June's, but the lot's own June row speaks for 30 units.
  it('valued by the month’s run, which the source was not: the arrival counts there as well', async () => {
    const co = await valuedByJuneOnly();
    await co.move('2026-06', 20);
    expect(co.lots()).toEqual([lot(50, 500, 450, 50), lot(50, 500, 449, 50)]);
    await co.sell('2026-06', 40, WALLET_B);
    expect(co.lots()[1]).toMatchObject({ units: 10n * UNIT, base: 10n * UNIT });
    agree(co, co.ledger('DigitalAssets', SUI), -1n);
  });

  // An opening lot's id comes from its event, so one can be called like the lot a move would make. It is other goods.
  it('a lot that only has the name is refused', async () => {
    const co = await Company.open();
    for (const [eventId, wallet] of [['e1', A], [`e1@${WALLET_B}`, WALLET_B]]) {
      await co.queue('2026-05-01T00:00:00Z', {
        eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', eventId, wallet, quantityMinor: String(10n * UNIT), openingCostMinor: '100',
      });
    }
    expect((await ok(co.c.runRules('2026-05'))).json()).toMatchObject({ skipped: 0 });
    await co.revalue('2026-05', 9);
    expect(carried(co)).toEqual([90n, 90n]);
    agree(co, 180n);
    co.lock('2026-05');
    const id = await co.queueMove('2026-06', 10);
    const before = co.books();
    expect((await ok(co.c.runRules('2026-06'))).json()).toMatchObject({ posted: 0, skipped: 1 });
    expect(co.books()).toEqual(before);
    expect(await co.reasons('2026-06')).toEqual([[id, 'ARRIVAL_INTO_REVALUED_LOT']]);
    agree(co, 180n);
  });

  // Sold out, the lot no longer holds up a change of standard, but its rows of a locked month stay. Every arrival in it was
  // a move and its source is on the new basis, so nothing else would stop a move back in: the two bases would meet.
  it.each([['IFRS_COST', 'GAAP_FV'], ['GAAP_COST', 'GAAP_FV'], ['IFRS_COST', 'GAAP_COST']] as const)(
    'a sold-out lot written down on %s takes no units measured on %s', async (from, to) => {
      const co = await Company.open(from);
      await ok(co.c.post('prices', { coinType: USDC, asOf: '2026-05-10', price: '1.00' }), 201);
      await ok(co.c.post('prices', { coinType: USDC, asOf: '2026-06-10', price: '1.00' }), 201);
      const of = (q: string) => ({ quantityMinor: q });
      await co.queue('2026-05-01T00:00:00Z', { eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', openingCostMinor: '200', ...of('600000000') });
      await co.queue(co.at('2026-05'), { ...transfer(1), ...of('300000000') });
      await co.queue(co.at('2026-05'), { ...sale(1, WALLET_B), ...of('100000000') });
      expect((await ok(co.c.runRules('2026-05'))).json()).toMatchObject({ skipped: 0 });
      await co.revalue('2026-05', 334); // rounding leaves only the second wallet's lot above its value, by one
      expect(co.lots().map((l) => l.cost - l.carrying)).toEqual([0n, 1n]);
      agree(co, 166n);
      co.lock('2026-05');
      await co.queue(co.at('2026-06'), { ...sale(1, WALLET_B), ...of('200000000') });
      expect((await ok(co.c.runRules('2026-06'))).json()).toMatchObject({ skipped: 0 });
      agree(co, 100n);
      await ok(co.policy(POLICY[to]!));
      co.basis = to;
      await co.revalue('2026-06', 300);
      agree(co, 90n);

      const id = await co.queue(co.at('2026-06'), { ...transfer(1), ...of('100000000') });
      await refused(co, '2026-06', id, 'ARRIVAL_INTO_REVALUED_LOT');
      agree(co, 90n);
      await co.revalue('2026-06', 320);
      expect(carried(co)).toEqual([96n]);
      agree(co, 96n);
      const lights = async () => [(await co.c.light('2026-06', 'classification')).status, (await co.c.light('2026-06', 'je')).status];
      expect(await lights()).toEqual(['red', 'red']);
      await ok(co.app.inject({
        method: 'POST', url: `/exceptions/${encodeURIComponent(`RULES_FAILED:${id}`)}/disposition`,
        payload: { periodId: '2026-06', state: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' },
      }));
      expect(await lights()).toEqual(['green', 'green']);
      agree(co, 96n);
    });

  /** `e1` in the first wallet, and one in the second under the id a move of `e1` there would arrive in: 10 units each. */
  async function namesakes(cost: [string, string], second: (co: Company, id: string) => void = () => {}, co?: Company): Promise<Company> {
    co ??= await Company.open();
    for (const [i, [eventId, wallet]] of ([['e1', A], [`e1@${WALLET_B}`, WALLET_B]] as const).entries()) {
      const id = await co.queue('2026-05-01T00:00:00Z', {
        eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', eventId, wallet, quantityMinor: String(10n * UNIT), openingCostMinor: cost[i],
      });
      if (i === 1) second(co, id);
    }
    expect((await ok(co.c.runRules('2026-05'))).json()).toMatchObject({ skipped: 0 });
    return co;
  }

  // The second lot is worth more than it cost, so it has no rows to speak for it. Merged, June would write back 400 of the
  // first lot's loss at an unchanged price, against the second lot's room.
  it('a lot that only has the name is refused when it was never written down', async () => {
    const co = await namesakes(['1000', '100']);
    agree(co, 1100n);
    await co.revalue('2026-05', 50);
    expect(co.lots()).toEqual([lot(10, 1000, 500, 10), lot(10, 100, 100, 0)]);
    agree(co, 600n);
    co.lock('2026-05');
    const id = await co.queueMove('2026-06', 10);
    await refused(co, '2026-06', id, 'ARRIVAL_INTO_UNRELATED_LOT');
    agree(co, 600n);
    await co.revalue('2026-06', 50);
    expect(co.ledger('ImpairmentReversalGain')).toBe(0n);
    expect(carried(co)).toEqual([500n, 100n]);
    agree(co, 600n);
  });

  it('and when neither lot was ever valued', async () => {
    const co = await namesakes(['1000', '100']);
    const id = await co.queueMove('2026-05', 10);
    await refused(co, '2026-05', id, 'ARRIVAL_INTO_UNRELATED_LOT');
    expect(co.lots().map((l) => [l.units / UNIT, l.cost])).toEqual([[10n, 1000n], [10n, 100n]]);
    agree(co, 1100n);
  });

  it('a second move joins the lot the first one made, neither valued', async () => {
    const co = await Company.open();
    await co.opening(100, 1000);
    await co.move('2026-05', 30);
    agree(co, 1000n);
    await co.move('2026-05', 20);
    expect(co.lots()).toEqual([lot(50, 500, 500, 0), lot(50, 500, 500, 0)]);
    agree(co, 1000n);
  });

  // A payload SQLite's JSON functions do not read (they stop at a depth of 1000) and JSON.parse does. Ingest refuses one now,
  // so it is written into the stored event: one taken before ingest refused them must still be read for what it is.
  const deepen = (co: Company, id: string): void => {
    const { raw } = co.db.prepare('SELECT raw_json AS raw FROM events WHERE id = ?').get(id) as { raw: string };
    const deep = { ...(JSON.parse(raw) as object), memo: JSON.parse('['.repeat(1500) + ']'.repeat(1500)) as unknown };
    co.db.prepare('UPDATE events SET raw_json = ? WHERE id = ?').run(JSON.stringify(deep), id);
  };

  it('an earlier arrival with a deeply nested payload is no move: the move is refused, and the next event posts', async () => {
    const co = await Company.open();
    const id = await co.queueMove('2026-06', 5);
    const gas = await co.queueGas('2026-06', 1, 9);
    await namesakes(['100', '100'], deepen, co);
    await co.revalue('2026-05', 9);
    expect(carried(co)).toEqual([90n, 90n]);
    agree(co, 180n);
    co.lock('2026-05');
    expect((await ok(co.c.runRules('2026-06'))).json()).toMatchObject({ posted: 1, skipped: 1 });
    expect([co.status(id), co.status(gas)]).toEqual(['AUTO', 'POSTED']);
    expect(await co.reasons('2026-06')).toEqual([[id, 'ARRIVAL_INTO_REVALUED_LOT']]);
    agree(co, 171n);
  });

  it('an earlier move with a deeply nested payload is still a move: the next one joins what it brought', async () => {
    const co = await Company.open();
    await co.opening(100, 1000);
    const id = await co.queueMove('2026-06', 20);
    const gas = await co.queueGas('2026-06', 1, 9);
    deepen(co, await co.queue(co.at('2026-05'), transfer(30)));
    expect((await ok(co.c.runRules('2026-05'))).json()).toMatchObject({ skipped: 0 });
    await co.revalue('2026-05', 9);
    agree(co, 900n);
    co.lock('2026-05');
    await ok(co.c.runRules('2026-06'));
    expect([co.status(id), co.status(gas)]).toEqual(['POSTED', 'POSTED']);
    expect(co.lots()).toEqual([lot(49, 490, 441, 49), lot(50, 500, 450, 50)]);
    agree(co, 891n);
  });

  // Ingest lets no such payload in; a row damaged later must not pass for a move, nor stop the run.
  it('an earlier arrival whose payload cannot be read is no move', async () => {
    const co = await Company.open();
    await co.opening(100, 1000);
    const first = await co.queueMove('2026-05', 30);
    await ok(co.c.runRules('2026-05'));
    const id = await co.queueMove('2026-05', 20);
    agree(co, 1000n);
    co.db.prepare("UPDATE events SET raw_json = '{' WHERE id = ?").run(first);
    await refused(co, '2026-05', id, 'ARRIVAL_INTO_UNRELATED_LOT');
    agree(co, 1000n);
  });
});

/**
 * First in, first out goes on in the receiving wallet. WHY: lots arriving together share one time of arrival; were their
 * order left to their ids, which come from transaction digests, a digest would decide which cost a sale takes.
 */
describe('lots arriving by one move keep their age order', () => {
  type Lots = { groups: Array<{ lots: Array<{ lotId: string; drift: unknown }> }> };
  const drifts = async (co: Company, month: string) => ((await ok(co.app.inject({ method: 'GET', url: `/entities/${C}/lots?periodId=${month}` }))).json() as Lots)
    .groups.flatMap((g) => g.lots).filter((l) => l.drift !== null);
  const arrivals = (co: Company, eventId: string) =>
    (co.db.prepare("SELECT lot_id AS lot, lot_seq AS seq FROM lot_movement WHERE event_id = ? AND delta_qty_minor NOT LIKE '-%' ORDER BY rowid").all(eventId) as Array<{ lot: string; seq: string }>);
  /** Each on a day of its own: the replay behind the drift reads the price of the day as it is now. */
  const receipt = async (co: Company, day: number, price: string, txDigest: string) => {
    const date = `2026-05-${String(day).padStart(2, '0')}`;
    await co.c.price(date, price);
    await co.queue(`${date}T00:00:00Z`, { quantityMinor: String(10n * UNIT), txDigest });
    expect((await ok(co.c.runRules('2026-05'))).json()).toMatchObject({ posted: 1, skipped: 0 });
  };

  /** Bought in May: 10 at 1000, then 10 at 200; worth 900 each at its end. All 20 are moved in June. */
  async function twoMoved(older: string, newer: string, basis: Basis): Promise<[Company, string]> {
    const co = await Company.open(basis);
    await receipt(co, 1, '10.00', older);
    await receipt(co, 2, '2.00', newer);
    agree(co, 12000n);
    await co.revalue('2026-05', 900);
    agree(co, basis === 'GAAP_FV' ? 18000n : 11000n);
    co.lock('2026-05');
    const id = await co.queueMove('2026-06', 20);
    expect((await ok(co.c.runRules('2026-06'))).json()).toMatchObject({ skipped: 0 });
    expect(co.status(id)).toBe('POSTED');
    agree(co, basis === 'GAAP_FV' ? 18000n : 11000n);
    return [co, id];
  }

  it.each(BASES.flatMap((basis) => [[basis, 'first', 'AAA', 'ZZZ'], [basis, 'second', 'ZZZ', 'AAA']] as const))(
    '%s: the older lot’s id sorts %s, and its units are the first sold', async (basis, _, older, newer) => {
      const [co, id] = await twoMoved(older, newer, basis);
      expect(arrivals(co, id).map((a) => a.lot.includes(older))).toEqual([true, false]);
      expect(await drifts(co, '2026-06')).toEqual([]);
      await ok(co.c.post('prices', { coinType: USDC, asOf: '2026-06-10', price: '1.00' }), 201);
      await co.queue(co.at('2026-06'), { ...sale(10, WALLET_B), considerationQtyMinor: '90' }); // 9000 cents
      expect((await ok(co.c.runRules('2026-06'))).json()).toMatchObject({ skipped: 0 });
      if (basis !== 'GAAP_FV') for (const account of ['DisposalGain', 'DisposalLoss']) expect(co.ledger(account), account).toBe(0n);
      expect(co.lots().map((l) => [l.units / UNIT, l.cost])).toEqual([[10n, 2000n]]);
      agree(co, basis === 'GAAP_FV' ? 9000n : 2000n);
      expect(await drifts(co, '2026-06')).toEqual([]);
    });

  it('they keep it through a second move, back to the first wallet', async () => {
    const [co] = await twoMoved('ZZZ', 'AAA', 'IFRS_COST');
    await co.move('2026-06', 20, WALLET_B, A);
    expect(co.lots().map((l) => l.cost)).toEqual([10000n, 2000n]);
    agree(co, 11000n);
    expect(await drifts(co, '2026-06')).toEqual([]);
  });

  it('a lot arriving alone is stamped with the time and the event, and a second move into it keeps its place', async () => {
    const co = await Company.open();
    await receipt(co, 1, '10.00', 'ZZZ');
    await receipt(co, 2, '2.00', 'AAA');
    const stamp = (id: string) => `${(JSON.parse((co.db.prepare('SELECT raw_json AS j FROM events WHERE id = ?').get(id) as { j: string }).j) as { eventTime: string }).eventTime}|${id}`;
    const one = await co.queueMove('2026-05', 4);
    await ok(co.c.runRules('2026-05'));
    expect(arrivals(co, one).map((a) => a.seq)).toEqual([stamp(one)]);
    agree(co, 12000n);

    // The rest of the older lot and all of the newer one: the older goes on standing where it stood.
    const two = await co.queueMove('2026-05', 16);
    await ok(co.c.runRules('2026-05'));
    expect(co.status(two)).toBe('POSTED');
    expect(arrivals(co, two)).toHaveLength(2);
    agree(co, 12000n);
    expect(co.lots()).toEqual([lot(10, 10000, 10000, 0), lot(10, 2000, 2000, 0)]);
    const held = foldAllRemainingLots(co.db, C).filter((l) => l.coinType === SUI)[0]!.lotId;
    expect(acquireLotSeq(co.db, C, held)).toBe(stamp(one));
    expect(await drifts(co, '2026-05')).toEqual([]);
  });

  // More than nine, so that an order by the text of a plain count would put the eleventh before the third.
  it('twelve lots at once', async () => {
    const co = await Company.open();
    for (let i = 0; i < 12; i++) await receipt(co, i + 1, `${i + 1}.00`, `D${90 - i}`);
    const id = await co.queue('2026-05-13T00:00:00Z', transfer(120));
    await ok(co.c.runRules('2026-05'));
    expect(co.status(id)).toBe('POSTED');
    expect(co.lots().map((l) => l.cost)).toEqual([...Array(12).keys()].map((i) => BigInt(1000 * (i + 1))));
    agree(co, 78000n);
    expect(await drifts(co, '2026-05')).toEqual([]);
  });
});

describe('around the move', () => {
  it('moved units keep the change of standard waiting, like those that stayed', async () => {
    const co = await mayAt(8, 'GAAP_COST');
    await co.move('2026-06', 100);
    expect(co.lots()).toEqual([lot(100, 1000, 800, 100)]); // all of them in the second wallet
    agree(co, 800n);
    const before = co.books();
    expect(answer(await co.policy(POLICY.GAAP_FV!))).toEqual([409, 'POLICY_BASIS_LOCKED']);
    expect(co.books()).toEqual(before);
  });

  it.each(BASES)('%s: the same move delivered twice is booked once', async (basis) => {
    const co = await mayAt(9, basis);
    const at = co.at('2026-06');
    const event = { ...transfer(30), txDigest: 'SAME', eventIndex: 0, rawPayloadHash: 'same' };
    const first = await co.queue(at, event);
    await ok(co.c.runRules('2026-06'));
    const books = co.books();
    const second = await co.c.arrive(at, event).catch((e: Error) => e.message);
    expect(second === first || /already|duplicate/i.test(second), second).toBe(true);
    expect((await ok(co.c.runRules('2026-06'))).json()).toMatchObject({ posted: 0 });
    expect(co.books()).toEqual(books);
    expect(transferIns(co)).toHaveLength(1);
    agree(co, 900n);
  });

  it.each(BASES)('%s: a posting that fails after the valuation rows leaves none of them', async (basis) => {
    const co = await mayAt(9, basis);
    const id = await co.queueMove('2026-06', 30);
    const before = co.books();
    // The status is the last thing the posting writes; by then the rows are there.
    co.db.exec(`CREATE TABLE seen (n INTEGER);
      CREATE TRIGGER fails BEFORE UPDATE OF status ON events WHEN NEW.status = 'POSTED' BEGIN
        SELECT CASE WHEN (SELECT COUNT(*) FROM lot_valuation WHERE reason = 'TRANSFER_IN') = 1 THEN RAISE(ABORT, 'after the rows') END; END`);
    expect((await co.c.runRules('2026-06')).statusCode).toBe(500);
    expect(co.books()).toEqual(before);
    expect(co.status(id)).toBe('AUTO');
    co.db.exec('DROP TRIGGER fails');
    await ok(co.c.runRules('2026-06'));
    expect(transferIns(co)).toHaveLength(1);
    agree(co, 900n);
  });

  it('roll-forward: the move is as much in as out, and neither a gain nor a loss', async () => {
    const june = async (move: boolean) => {
      const co = await mayAt(9, 'GAAP_FV');
      if (move) { await co.move('2026-06', 30); agree(co, 900n); }
      await co.revalue('2026-06', 8);
      agree(co, 800n);
      co.lock('2026-06');
      const { rows, identitiesOk } = buildRollForward(co.db, C, '2026-06');
      expect(identitiesOk).toBe(true);
      return rows.find((r) => r.coinType === SUI)!;
    };
    const still = await june(false);
    expect(still).toMatchObject({ openingFvMinor: '900', additionsMinor: '0', disposalsMinor: '0', gainsMinor: '0', lossesMinor: '100', closingFvMinor: '800' });
    expect(await june(true)).toEqual({ ...still, additionsMinor: '270', disposalsMinor: '270' }); // 30 units at 9, in and out
  });

  // What the move brought stays when the month is run again, like the release beside it: the new run starts from both.
  it('fair value: a second run of the month leaves what the move carried in place', async () => {
    const co = await mayAt(9, 'GAAP_FV');
    await co.revalue('2026-06', 8);
    agree(co, 800n);
    await co.move('2026-06', 30);
    agree(co, 800n);
    await co.revalue('2026-06', 7);
    expect(carried(co)).toEqual([490n, 210n]);
    agree(co, 700n);
    expect(transferIns(co).map((r) => r.superseded_by)).toEqual([null]);
    const ids = foldAllRemainingLots(co.db, C).map((l) => l.lotId);
    expect(Object.values(pnlBuckets(co.db, C, ids)).reduce((sum, b) => sum + BigInt(b), 0n)).toBe(-co.ledger('UnrealizedLossCryptoPnL'));
    expect(co.ledger('UnrealizedLossCryptoPnL')).toBe(200n);
  });

  // The receiving lot is still on the old standard until the month is run again; its source, never written down, is not.
  it.each(['GAAP_COST', 'GAAP_FV'] as const)('unvalued units wait for the run after a change to %s before they join a lot it valued', async (to) => {
    const co = await Company.open();
    await ok(co.c.post('prices', { coinType: USDC, asOf: '2026-05-10', price: '1.00' }), 201);
    const of = (q: string) => ({ quantityMinor: q });
    await co.queue('2026-05-01T00:00:00Z', { eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', openingCostMinor: '200', ...of('600000000') });
    await co.queue(co.at('2026-05'), { ...transfer(1), ...of('300000000') });
    await co.queue(co.at('2026-05'), { ...sale(1, WALLET_B), ...of('100000000') });
    expect((await ok(co.c.runRules('2026-05'))).json()).toMatchObject({ skipped: 0 });
    await co.revalue('2026-05', 334); // rounding leaves only the second wallet's lot above its value, by one
    expect(co.lots().map((l) => l.cost - l.carrying)).toEqual([0n, 1n]);
    agree(co, 166n);
    await ok(co.policy(POLICY[to]!));
    const id = await co.queue(co.at('2026-05'), { ...transfer(1), ...of('100000000') });
    await refused(co, '2026-05', id, 'ARRIVAL_INTO_REVALUED_LOT');
    agree(co, 166n); // read on the old basis, which its rows are still on
    co.basis = to;
    await co.revalue('2026-05', 300); // 0.3 and 0.2 of a coin at 300
    expect(carried(co)).toEqual([90n, 60n]);
    agree(co, 150n);
    expect((await ok(co.c.runRules('2026-05'))).json()).toMatchObject({ skipped: 0 });
    expect(co.status(id)).toBe('POSTED');
    expect(await co.reasons('2026-05')).toEqual([]);
    expect(carried(co)).toEqual([60n, 90n]);
    agree(co, 150n);
  });
});

/**
 * §5.4 item 4, §5.7: running the month again takes back what the month's last run booked, for the units still held. A move
 * has spread that over two lots, so both must be asked; what is missed stays in the ledger and is booked a second time.
 */
describe('running the month again after a move', () => {
  const COST_BASES = ['IFRS_COST', 'GAAP_COST'] as const;
  type Entry = { idempotencyKey: string; reversalOf: string | null; lines: Array<{ account: string; side: string; amountMinor: string; priceRef: string | null }> };
  const entries = (co: Company, prefix: string): Entry[] =>
    (co.db.prepare('SELECT je_json AS j FROM journal_entries WHERE entity_id = ? ORDER BY rowid').all(C) as Array<{ j: string }>)
      .map((r) => JSON.parse(r.j) as Entry).filter((e) => e.idempotencyKey.startsWith(prefix));
  const bases = (co: Company) => co.lots().map((l) => l.base / UNIT);

  it.each(COST_BASES)('%s: both shares of the write-down are taken back, and booked again', async (basis) => {
    const co = await mayAt(9, basis);
    await co.revalue('2026-06', 8);
    agree(co, 800n);
    await co.move('2026-06', 30);
    agree(co, 800n);
    expect(bases(co)).toEqual([70n, 30n]);
    await co.revalue('2026-06', 8);
    agree(co, 800n);
    expect(carried(co)).toEqual([560n, 240n]);
    expect(bases(co)).toEqual([70n, 30n]);
    expect(co.ledger('ImpairmentLoss', undefined, '2026-06')).toBe(100n);
  });

  it.each(COST_BASES)('%s: the whole lot moved, so that only the receiving lot holds the write-down', async (basis) => {
    const co = await mayAt(9, basis);
    await co.revalue('2026-06', 8);
    const first = latestRun(co.db, C, '2026-06')!;
    const [booked] = entries(co, `reval:${C}:2026-06:`);
    await co.move('2026-06', 100);
    agree(co, 800n);
    await co.revalue('2026-06', 8);
    agree(co, 800n);
    expect(co.lots()).toEqual([lot(100, 1000, 800, 100)]);
    // Its rows have no price of their own: the entry still names the one the run was valued at.
    const [reversal, ...more] = entries(co, 'reval-rev:');
    expect(more).toEqual([]);
    expect(reversal).toMatchObject({ idempotencyKey: `reval-rev:${first.id}:${SUI}`, reversalOf: booked!.idempotencyKey });
    expect(booked!.lines[0]!.priceRef).toBeTruthy();
    expect(reversal!.lines.map((l) => [l.account, l.side, l.amountMinor, l.priceRef])).toEqual([
      ['ImpairmentLoss', 'CREDIT', '100', booked!.lines[0]!.priceRef], ['DigitalAssets', 'DEBIT', '100', booked!.lines[0]!.priceRef],
    ]);
  });

  // The second wallet's lot was written down by 5 itself, 20 arrived and 10 were sold: 15 are left to take back, and 75.
  it.each(COST_BASES)('%s: a sale from the receiving lot takes from what arrived as well', async (basis) => {
    const co = await mayAt(9, basis);
    await co.move('2026-06', 5);
    await co.revalue('2026-06', 8);
    agree(co, 800n);
    await co.move('2026-06', 20);
    agree(co, 800n);
    await co.sell('2026-06', 10, WALLET_B);
    agree(co, 720n);
    await co.revalue('2026-06', 8);
    agree(co, 720n);
    expect(co.lots()).toEqual([lot(75, 750, 600, 75), lot(15, 150, 120, 15)]);
    expect(entries(co, 'reval-rev:').map((e) => e.lines.map((l) => [l.account, l.amountMinor]))).toEqual([[['ImpairmentLoss', '90'], ['DigitalAssets', '90']]]);
  });

  // May's loss and June's gain cancel out and are kept in one group; July's own is the other. Only July's goes.
  it('IFRS: written down and back in locked months, valued, moved and valued again', async () => {
    const co = await mayAt(8);
    await co.revalue('2026-06', 10);
    agree(co, 1000n);
    co.lock('2026-06');
    await co.revalue('2026-07', 9);
    agree(co, 900n);
    await co.move('2026-07', 30);
    agree(co, 900n);
    expect(bases(co)).toEqual([70n, 30n]);
    await co.revalue('2026-07', 9);
    agree(co, 900n);
    expect(co.lots()).toEqual([lot(70, 700, 630, 70), lot(30, 300, 270, 30)]);
    expect(co.ledger('ImpairmentLoss', undefined, '2026-07')).toBe(100n);
  });

  // At 10 the new run writes nothing (US GAAP writes nothing back), so what May left on the lot must say how many units it is on.
  it('the earlier months’ rows carry the base alone once the month’s own are gone', async () => {
    const co = await Company.open('GAAP_COST');
    await co.opening(100, 1000);
    await co.move('2026-05', 30);
    await co.revalue('2026-05', 10);
    agree(co, 1000n);
    const may = latestRun(co.db, C, '2026-05')!;
    insertValuation(co.db, {
      entityId: C, lotId: foldAllRemainingLots(co.db, C)[1]!.lotId, periodId: '2026-05', runId: may.id, seq: may.seq, basis: 'GAAP_COST',
      qtyMinor: String(30n * UNIT), priorCarryingMinor: '300', currentValueMinor: '299', deltaMinor: '-1', pricePointId: null, jeId: null,
      reason: 'IMPAIR', policySetVersion: may.policySetVersion, supersededBy: null,
    });
    co.lock('2026-05');
    await co.revalue('2026-06', 9);
    expect(carried(co)).toEqual([630n, 270n]);
    agree(co, 901n, -1n);
    await co.move('2026-06', 20);
    agree(co, 901n, -1n);
    await co.revalue('2026-06', 10);
    expect(co.lots()).toEqual([lot(50, 500, 500, 0), lot(50, 500, 499, 50)]); // the first has no write-down left
    agree(co, 1000n, -1n);
    await co.sell('2026-06', 40, WALLET_B);
    expect(co.lots()[1]).toMatchObject({ units: 10n * UNIT, base: 10n * UNIT });
    agree(co, 600n, -1n);
  });

  // The gain is taken back whole from the lot it was booked on; the release and what arrived stay, and the new run starts there.
  it('fair value: the two lots come to the new value, and the roll-forward says so', async () => {
    const co = await mayAt(10, 'GAAP_FV');
    await co.revalue('2026-06', 12);
    agree(co, 1200n);
    await co.move('2026-06', 30);
    agree(co, 1200n);
    await co.revalue('2026-06', 11);
    expect(carried(co)).toEqual([770n, 330n]);
    agree(co, 1100n);
    expect(co.ledger('UnrealizedGainCryptoPnL') + co.ledger('UnrealizedLossCryptoPnL')).toBe(-100n); // a credit
    co.lock('2026-06');
    const { rows, identitiesOk } = buildRollForward(co.db, C, '2026-06');
    expect(identitiesOk).toBe(true);
    expect(rows.find((r) => r.coinType === SUI)).toMatchObject({ identityOk: true, gainsMinor: '130', lossesMinor: '30', closingFvMinor: '1100' });
  });

  it('fair value: the whole lot moved, so that nothing the run valued is held any more', async () => {
    const co = await mayAt(10, 'GAAP_FV');
    await co.revalue('2026-06', 12);
    await co.move('2026-06', 100);
    agree(co, 1200n);
    await co.revalue('2026-06', 11);
    agree(co, 1100n);
    expect(carried(co)).toEqual([1100n]);
    expect(entries(co, 'reval-rev:')).toEqual([]);
  });

  it('fair value: in the month it is taken up, the transition is booked once and never reclassified', async () => {
    const co = await Company.open('GAAP_FV');
    await co.opening(100, 1000);
    await co.revalue('2026-05', 9);
    agree(co, 900n);
    await co.move('2026-05', 30);
    agree(co, 900n);
    await co.revalue('2026-05', 9);
    agree(co, 900n);
    expect(entries(co, 'reval-open:')).toHaveLength(1);
    expect(entries(co, 'reval')).toHaveLength(1);
    expect(co.ledger('RetainedEarnings')).toBe(100n); // a debit
    const ids = foldAllRemainingLots(co.db, C).map((l) => l.lotId);
    expect(ids.map((id) => pnlBuckets(co.db, C, ids)[id])).toEqual(['0', '0']);
    await co.sell('2026-05', 30, WALLET_B);
    agree(co, 630n);
    for (const account of ['UnrealizedLossCryptoPnL', 'UnrealizedGainCryptoPnL']) expect(co.ledger(account), account).toBe(0n);
    expect(entries(co, '').flatMap((e) => e.lines).filter((l) => l.account.startsWith('Unrealized'))).toEqual([]);
  });

  it.each([
    ['a move', (co: Company) => co.queueMove('2026-05', 50), [400n, 400n]],
    ['a gas fee', (co: Company) => co.queueGas('2026-05', 10, 10), [720n]],
  ] as const)('after a change of standard within the month, %s waits for the run and then posts', async (_, queue, left) => {
    const co = await Company.open();
    await co.opening(100, 1000);
    await co.revalue('2026-05', 8);
    agree(co, 800n);
    await ok(co.policy(POLICY.GAAP_FV!));
    co.basis = 'GAAP_FV';
    const id = await queue(co);
    const before = co.books();
    const r = await co.c.runRules('2026-05');
    expect(answer(r)).toEqual([409, 'REVAL_STALE']);
    expect((r.json() as { error: { message: string } }).error.message).toContain('run the revaluation of 2026-05 again');
    expect(co.books()).toEqual(before);

    await co.revalue('2026-05', 8);
    agree(co, 800n);
    await ok(co.c.runRules('2026-05'));
    expect(co.status(id)).toBe('POSTED');
    expect(carried(co)).toEqual(left);
    agree(co, left.reduce((s, c) => s + c, 0n));
  });

  // Units moved in June carry May's write-down under May's run: out of the one lot, into the other. Where May held both, the
  // two would cancel out if both were counted; where the second is new, only what left would be.
  it.each(COST_BASES.flatMap((basis) => [[basis, 'there in May already', 30], [basis, 'new', 0]] as const))(
    '%s: an earlier month’s preview knows nothing of a later move into a lot that was %s', async (basis, _, inMay) => {
      const co = await Company.open(basis);
      await co.opening(100, 1000);
      if (inMay > 0) await co.move('2026-05', inMay);
      await co.revalue('2026-05', 9);
      agree(co, 900n);
      co.lock('2026-05');
      const preview = async () => (await ok(co.app.inject({ method: 'GET', url: `/entities/${C}/revaluation/preview?periodId=2026-05` }))).json() as { journalDraft: unknown[] };
      const before = await preview();
      expect(before.journalDraft).toContainEqual({ account: 'ImpairmentLoss', side: 'CREDIT', amountMinor: '100' });
      await co.move('2026-06', 20);
      agree(co, 900n);
      expect(await preview()).toEqual(before);
    });

  it('a lot counts among those a run valued from the month its share arrived in', async () => {
    const co = await mayAt(9);
    const may = latestRun(co.db, C, '2026-05')!;
    await co.move('2026-06', 30);
    const ids = foldAllRemainingLots(co.db, C).map((l) => l.lotId);
    expect(valuedLotIdsOfRun(co.db, C, may.id, '2026-05')).toEqual([ids[0]]);
    expect(valuedLotIdsOfRun(co.db, C, may.id, '2026-06').sort()).toEqual([...ids].sort());
  });
});
