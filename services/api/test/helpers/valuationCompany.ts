/** One company worked on through its routes, for the valuation tests. */
import { expect, vi } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import type { Db } from '../../src/store/db.js';
import { buildTestApp, type TestApp } from './app.js';
import { C, monthsOf, SUI, type Months } from './month.js';
import { lockThrough } from './periods.js';
import { registerTestAsset } from './registerTestAsset.js';
import { canonicalCoinType } from '../../src/assets/normalize.js';
import { setAiSuggestion } from '../../src/store/eventStore.js';
import { foldAllRemainingLots } from '../../src/store/lotMovementStore.js';
import { foldValuationStates } from '../../src/store/revaluationStore.js';

export const USDC = canonicalCoinType('0xbeef::usdc::USDC');
export const UNIT = 1_000_000_000n; // one SUI
export const WALLET_B = '0xw2';
export const LAST_DAY: Record<string, string> = { '2026-05': '2026-05-31', '2026-06': '2026-06-30', '2026-07': '2026-07-31' };

export type Basis = 'IFRS_COST' | 'GAAP_COST' | 'GAAP_FV';
export const BASES: Basis[] = ['IFRS_COST', 'GAAP_COST', 'GAAP_FV'];
export const POLICY: Record<Basis, Record<string, unknown> | null> = {
  IFRS_COST: null, // the seed policy
  GAAP_COST: { accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: false } },
  GAAP_FV: { accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: true } },
};

export const ok = async (r: Promise<LightMyRequestResponse>, status = 200) => {
  const got = await r;
  expect(got.statusCode, got.body).toBe(status);
  return got;
};
export const cents = (n: number): string => `${Math.floor(n / 100)}.${String(n % 100).padStart(2, '0')}`;

export const sale = (units: number, wallet: string) => ({
  eventType: 'SPOT_TRADE_SWAP', economicPurpose: 'SPOT_TRADE_SWAP', wallet, quantityMinor: String(BigInt(units) * UNIT),
  considerationAsset: USDC, considerationQtyMinor: '5', considerationDecimals: 0,
});
const gasFee = (units: number) => ({
  eventType: 'GAS_FEE', economicPurpose: 'NETWORK_FEE', ownershipChange: false, quantityMinor: String(BigInt(units) * UNIT),
});
const payment = (units: number) => ({
  eventType: 'DIGITAL_ASSET_PAYMENT', economicPurpose: 'VENDOR_PAYMENT', quantityMinor: String(BigInt(units) * UNIT),
});
export const transfer = (units: number, from = '0xw', to = WALLET_B) => ({
  eventType: 'INTERNAL_TRANSFER', economicPurpose: 'INTERNAL_TRANSFER', wallet: from, counterparty: to, ownershipChange: false,
  quantityMinor: String(BigInt(units) * UNIT),
});

/** One company over May, June and July 2026, worked on through its routes. */
export class Company {
  private second = 0;
  private constructor(readonly app: TestApp, readonly db: Db, readonly c: Months, public basis: Basis) {}

  static async open(basis: Basis = 'IFRS_COST'): Promise<Company> {
    const app = await buildTestApp(false);
    const it = new Company(app, app._db, monthsOf(app, { first: '2026-05' }), basis);
    registerTestAsset(it.db, C, USDC, 0);
    if (POLICY[basis]) await ok(it.policy(POLICY[basis]!));
    return it;
  }
  policy(changes: Record<string, unknown>) {
    return this.app.inject({ method: 'PATCH', url: '/policy/policy-set', payload: { entity: C, reason: 'r', changes } });
  }
  /** Each event comes a second after the one before. */
  at(month: string): string {
    return new Date(Date.parse(`${month}-10T00:00:00Z`) + 1000 * this.second++).toISOString();
  }
  /** An event waiting to be posted. */
  async queue(eventTime: string, over: Record<string, unknown>): Promise<string> {
    const id = await this.c.arrive(eventTime, over);
    setAiSuggestion(this.db, id, {
      aiEventType: 'seed', aiPurpose: 'seed', aiCounterparty: null, aiConfidence: 0.9, aiReasoning: 'seed', nextStatus: 'AUTO',
    });
    return id;
  }
  private async post(month: string, eventTime: string, over: Record<string, unknown>): Promise<void> {
    const id = await this.queue(eventTime, over);
    expect((await ok(this.c.runRules(month))).json()).toMatchObject({ skipped: 0 });
    expect(this.status(id)).toBe('POSTED');
  }
  async reasons(month: string): Promise<Array<[string, string]>> {
    const { exceptions } = (await ok(this.app.inject({ method: 'GET', url: `/entities/${C}/exceptions?periodId=${month}` }))).json() as { exceptions: Array<{ eventId: string; reason: string }> };
    return exceptions.map((e) => [e.eventId, e.reason]);
  }
  /** Lets another writer in just before the first transaction for which `when` holds, counting them from 1. */
  letIn(when: (nth: number) => boolean, write: () => void): { landed: boolean } {
    const real = this.db.transaction.bind(this.db);
    const state = { landed: false };
    let started = 0;
    vi.spyOn(this.db, 'transaction').mockImplementation(((fn: (...a: unknown[]) => unknown) => {
      const t = real(fn);
      return (...args: unknown[]) => {
        if (!state.landed && !this.db.inTransaction && when(++started)) { state.landed = true; write(); }
        return t(...args);
      };
    }) as never);
    return state;
  }
  status(id: string): string {
    return (this.db.prepare('SELECT status FROM events WHERE id = ?').get(id) as { status: string }).status;
  }
  opening(units: number, cost: number): Promise<void> {
    return this.post('2026-05', '2026-05-01T00:00:00Z', {
      eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', quantityMinor: String(BigInt(units) * UNIT), openingCostMinor: String(cost),
    });
  }
  async buy(month: string, units: number, price: number): Promise<void> {
    await this.c.price(`${month}-10`, cents(price));
    await this.post(month, this.at(month), { quantityMinor: String(BigInt(units) * UNIT) });
  }
  async queueSale(month: string, units: number, wallet = '0xw'): Promise<string> {
    await ok(this.c.post('prices', { coinType: USDC, asOf: `${month}-10`, price: '1.00' }), 201);
    return this.queue(this.at(month), sale(units, wallet));
  }
  async sell(month: string, units: number, wallet = '0xw'): Promise<void> {
    await ok(this.c.post('prices', { coinType: USDC, asOf: `${month}-10`, price: '1.00' }), 201);
    await this.post(month, this.at(month), sale(units, wallet));
  }
  async queueReceipt(month: string, units: number, price: number, wallet: string): Promise<string> {
    await this.c.price(`${month}-10`, cents(price));
    return this.queue(this.at(month), { quantityMinor: String(BigInt(units) * UNIT), wallet });
  }
  async queueGas(month: string, units: number, price: number): Promise<string> {
    await this.c.price(`${month}-10`, cents(price));
    return this.queue(this.at(month), gasFee(units));
  }
  async gas(month: string, units: number, price: number): Promise<void> {
    await this.c.price(`${month}-10`, cents(price));
    await this.post(month, this.at(month), gasFee(units));
  }
  async queuePay(month: string, units: number, price: number): Promise<string> {
    await this.c.price(`${month}-10`, cents(price));
    return this.queue(this.at(month), payment(units));
  }
  async pay(month: string, units: number, price: number): Promise<void> {
    await this.c.price(`${month}-10`, cents(price));
    await this.post(month, this.at(month), payment(units));
  }
  /** From the first wallet to the company's second one, unless said otherwise. */
  move(month: string, units: number, from?: string, to?: string): Promise<void> {
    return this.post(month, this.at(month), transfer(units, from, to));
  }
  queueMove(month: string, units: number): Promise<string> { return this.queue(this.at(month), transfer(units)); }
  async priceMonthEnd(month: string, price: number): Promise<void> {
    await this.c.price(LAST_DAY[month]!, cents(price));
    await ok(this.c.post('prices', { coinType: USDC, asOf: LAST_DAY[month]!, price: '1.00' }), 201);
  }
  async revalue(month: string, price: number): Promise<void> {
    await this.priceMonthEnd(month, price);
    await ok(this.c.revalue(month), 201);
  }
  lock(month: string): void { lockThrough(this.db, C, month); }

  /** Debit less credit, from the journal alone. */
  ledger(account: string, coin?: string, month?: string): bigint {
    const jes = this.db.prepare('SELECT je_json AS j, period_id AS p FROM journal_entries WHERE entity_id = ?').all(C) as Array<{ j: string; p: string }>;
    let total = 0n;
    for (const { j, p } of jes) {
      if (month !== undefined && p !== month) continue;
      for (const l of (JSON.parse(j) as { lines: Array<{ account: string; side: string; amountMinor: string; origCoinType: string | null }> }).lines) {
        if (l.account !== account || (coin !== undefined && l.origCoinType !== coin)) continue;
        expect(l.amountMinor).toMatch(/^\d+$/);
        total += l.side === 'DEBIT' ? BigInt(l.amountMinor) : -BigInt(l.amountMinor);
      }
    }
    return total;
  }
  /** What each lot still held is carried at, first in first. */
  lots(): Array<{ units: bigint; cost: bigint; carrying: bigint; base: bigint }> {
    const held = foldAllRemainingLots(this.db, C).filter((l) => l.coinType === SUI);
    const v = foldValuationStates(this.db, C, held.map((l) => l.lotId), this.basis);
    return held.map((l) => ({
      units: BigInt(l.remainingQtyMinor), cost: BigInt(l.costMinor),
      carrying: BigInt(l.costMinor) + BigInt(v[l.lotId]?.cumulativeDeltaMinor ?? '0'),
      base: BigInt(v[l.lotId]?.qtyAtLastValuationMinor ?? '0'),
    }));
  }
  books() {
    return ['policy_sets', 'change_log', 'action_signature', 'lot_valuation', 'journal_entries', 'lot_movement', 'events']
      .map((t) => this.db.prepare(`SELECT * FROM ${t} WHERE entity_id = ? ORDER BY rowid`).all(C));
  }
}
