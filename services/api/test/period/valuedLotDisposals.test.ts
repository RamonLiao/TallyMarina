/**
 * Design 1c-B2 §3.1: gas fees and payments out of valued lots, through the routes.
 * WHY: months lock in order and FIFO takes the oldest lot first, so from a company's second month an ordinary gas fee
 * meets a valued lot. Refusing it either loses the expense or stops the month from locking. Every expected amount is
 * written out here: one unit is one SUI, prices are cents a unit.
 */
import { describe, it, expect, vi } from 'vitest';
import { C, SUI } from '../helpers/month.js';
import { executeRun } from '../../src/revaluation/orchestrate.js';
import { BASES, Company, ok, UNIT, type Basis } from '../helpers/valuationCompany.js';

/** The lots held carry exactly what the ledger does; asked after every step. */
const agree = (co: Company, amount: bigint) => {
  expect(co.ledger('DigitalAssets', SUI)).toBe(amount);
  expect(co.lots().reduce((s, l) => s + l.carrying, 0n)).toBe(amount);
};
/** 100 units costing 1000, valued in May at `price` a unit, and May locked. */
async function mayClosed(basis: Basis, price: number): Promise<Company> {
  const co = await Company.open(basis);
  await co.opening(100, 1000);
  agree(co, 1000n);
  await co.revalue('2026-05', price);
  agree(co, BigInt(100 * price));
  co.lock('2026-05');
  return co;
}

describe('gas out of a lot valued at the last month end', () => {
  // ext-B B2: before this rule the fee was refused, and June could only be closed without it.
  it.each(['IFRS_COST', 'GAAP_FV'] as const)('%s: June posts the fee, revalues and closes', async (basis) => {
    const co = await mayClosed(basis, 9);
    await co.buy('2026-06', 50, 9);
    agree(co, 1350n);
    await co.gas('2026-06', 1, 9);
    agree(co, 1341n);
    expect(await co.reasons('2026-06')).toEqual([]);
    expect(co.ledger('GasFeeExpense')).toBe(9n);
    await co.revalue('2026-06', 9);
    agree(co, 1341n);
    for (const light of ['classification', 'je']) expect((await co.c.light('2026-06', light)).status, light).toBe('green');
    co.lock('2026-06');
    agree(co, 1341n);
  });

  it.each(BASES)('%s: the difference to the price of the day is a disposal gain', async (basis) => {
    const co = await mayClosed(basis, 9);
    await co.gas('2026-06', 1, 10);
    agree(co, 891n);
    expect(co.ledger('GasFeeExpense')).toBe(10n);
    expect(co.ledger('DisposalGain')).toBe(-1n);
  });

  // The stored mapping (the seed) has the reclassification rows for the swap only.
  it('fair value: the loss already in P&L becomes realized, on the swap’s mapping rows', async () => {
    const co = await mayClosed('GAAP_FV', 10); // the month of adoption, with no difference
    await co.revalue('2026-06', 9);
    agree(co, 900n);
    co.lock('2026-06');
    await co.gas('2026-07', 1, 10);
    agree(co, 891n);
    expect(co.ledger('UnrealizedLossCryptoPnL', undefined, '2026-07')).toBe(-1n);
    expect(co.ledger('DisposalLoss', undefined, '2026-07')).toBe(1n);
    expect(co.ledger('DisposalGain', undefined, '2026-07')).toBe(-1n);
  });

  it('written down in May and back up in June: the valuations cancel out and the fee posts', async () => {
    const co = await mayClosed('IFRS_COST', 8);
    await co.revalue('2026-06', 10);
    agree(co, 1000n);
    co.lock('2026-06');
    await co.gas('2026-07', 1, 10);
    agree(co, 990n);
  });
});

describe('a payment across a valued lot and a newer one', () => {
  it.each(BASES)('%s: each lot leaves at its own carrying amount, oldest first', async (basis) => {
    const co = await mayClosed(basis, 9);
    await co.buy('2026-06', 50, 9);
    agree(co, 1350n);
    await co.pay('2026-06', 120, 9);
    agree(co, 270n);
    expect(co.lots().map((l) => [l.units, l.cost, l.carrying])).toEqual([[30n * UNIT, 270n, 270n]]);
    expect(co.ledger('DisposalGain', undefined, '2026-06')).toBe(0n);
    expect(co.ledger('DisposalLoss', undefined, '2026-06')).toBe(0n);
    expect(await co.reasons('2026-06')).toEqual([]);
  });
});

// Design 1c-B2 §5.9: the entry is computed on lots read before the transaction. Written from those after a revaluation
// came in between, it credits one amount while the release beside it follows the new rows.
describe('what is written comes from lots read in the write', () => {
  // `left` is what the units still held are carried at once the event is in: at May's 8, then at 7.
  const EVENTS = {
    gas: { queue: (co: Company) => co.queueGas('2026-05', 1, 10), left: [792n, 693n] },
    payment: { queue: (co: Company) => co.queuePay('2026-05', 10, 10), left: [720n, 630n] },
    sale: { queue: (co: Company) => co.queueSale('2026-05', 10), left: [720n, 630n] },
  } as const;
  const CASES = BASES.flatMap((basis) => (['gas', 'payment', 'sale'] as const).map((kind) => [basis, kind] as const));

  it.each(CASES)('%s %s: a revaluation that lands before any of the transactions of a run', async (basis, kind) => {
    const { queue, left } = EVENTS[kind];
    let landings = 0;
    for (let nth = 1; ; nth++) {
      const co = await Company.open(basis);
      await co.opening(100, 1000);
      agree(co, 1000n);
      await co.priceMonthEnd('2026-05', 8);
      const id = await queue(co);
      const race = co.letIn((n) => n === nth, () => { executeRun(co.db, C, '2026-05', co.app._auth.now()); });
      const r = await ok(co.c.runRules('2026-05'));
      vi.restoreAllMocks();
      if (!race.landed) { expect(co.status(id)).toBe('POSTED'); break; } // past the last one: nothing was in the way
      landings += 1;
      const at = `before transaction ${nth}`;
      if (co.status(id) !== 'POSTED') { // left for the next run, with nothing of it written
        expect(r.json(), at).toMatchObject({ posted: 0, skipped: 1 });
        expect(co.status(id), at).toBe('AUTO');
        agree(co, 800n);
        for (const table of ['journal_entries', 'lot_movement']) {
          expect(co.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE event_id = ?`).get(id), at).toEqual({ n: 0 });
        }
        expect(await co.reasons('2026-05'), at).toEqual([]);
        expect((await ok(co.c.runRules('2026-05'))).json(), at).toMatchObject({ skipped: 0 });
        expect(co.status(id), at).toBe('POSTED');
      }
      agree(co, left[0]);
      await co.revalue('2026-05', 7);
      agree(co, left[1]);
    }
    expect(landings).toBeGreaterThan(0);
  });
});
