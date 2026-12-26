/**
 * Design 1c-B2 §3.2, §5.3: a move between the company's own wallets takes its share of the valuation to the receiving lot.
 * WHY: nearly every lot is valued after a month end. If its valuation stayed behind, the units would start again at cost in
 * the other wallet and the next month end would book the same loss a second time; if it were lost, the lots and the ledger
 * would part. So a move changes no profit or loss, and the two lots together carry what the one did.
 */
import { describe, it, expect } from 'vitest';
import { answer, C, SUI } from '../helpers/month.js';
import { BASES, Company, ok, POLICY, sale, transfer, UNIT, USDC, WALLET_B, type Basis } from '../helpers/valuationCompany.js';
import { foldAllRemainingLots } from '../../src/store/lotMovementStore.js';
import { insertValuation, latestRun, pnlBuckets } from '../../src/store/revaluationStore.js';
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

  // The receiving lot is still on the old standard until the month is run again, and only the source was asked about it.
  it.each(['GAAP_COST', 'GAAP_FV'] as const)('unvalued units join a lot that waits for the run after a change to %s', async (to) => {
    const co = await Company.open();
    await ok(co.c.post('prices', { coinType: USDC, asOf: '2026-05-10', price: '1.00' }), 201);
    const of = (q: string) => ({ quantityMinor: q });
    await co.queue('2026-05-01T00:00:00Z', { eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', openingCostMinor: '200', ...of('600000000') });
    await co.queue(co.at('2026-05'), { ...transfer(1), ...of('300000000') });
    await co.queue(co.at('2026-05'), { ...sale(1, WALLET_B), ...of('100000000') });
    expect((await ok(co.c.runRules('2026-05'))).json()).toMatchObject({ skipped: 0 });
    await co.revalue('2026-05', 334); // rounding leaves only the second wallet's lot above its value, by one
    expect(co.lots().map((l) => l.cost - l.carrying)).toEqual([0n, 1n]);
    await ok(co.policy(POLICY[to]!));
    co.basis = to;
    const id = await co.queue(co.at('2026-05'), { ...transfer(1), ...of('100000000') });
    await ok(co.c.runRules('2026-05'));
    expect(co.status(id)).toBe('POSTED');
    await co.revalue('2026-05', 300); // 0.2 and 0.3 of a coin at 300
    expect(carried(co)).toEqual([60n, 90n]);
    agree(co, 150n);
  });
});
