/**
 * Design 1c-B2 §3.1: gas fees and payments out of valued lots, through the routes.
 * WHY: months lock in order and FIFO takes the oldest lot first, so from a company's second month an ordinary gas fee
 * meets a valued lot. Refusing it either loses the expense or stops the month from locking. Every expected amount is
 * written out here: one unit is one SUI, prices are cents a unit.
 */
import { describe, it, expect } from 'vitest';
import { SUI } from '../helpers/month.js';
import { BASES, Company, UNIT, type Basis } from '../helpers/valuationCompany.js';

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
