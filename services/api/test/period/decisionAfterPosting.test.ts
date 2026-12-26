/**
 * Design 1c §4, §8: a reconciliation decision explains the amount that was there when it was made.
 * WHY: a difference explained at 1 SUI stayed explained after 900 more were posted, so the light was green and the month
 * locked over 901; and since 'resolved' is final, nobody could decide it again either. A posting must put the decisions
 * about what it moves back to open, as a reopen does, and leave every other decision alone.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import { addTestMember, buildTestApp, TEST_ACCOUNT_EMAIL, type TestApp } from '../helpers/app.js';
import { answer, C, monthsOf, SUI, type Months } from '../helpers/month.js';
import { withPeriods } from '../helpers/periods.js';
import { registerTestAsset } from '../helpers/registerTestAsset.js';
import { canonicalCoinType } from '../../src/assets/normalize.js';
import { encodeReconBreakId } from '../../src/reconciliation/breakId.js';
import { insertEntity } from '../../src/store/entityStore.js';
import { setAiSuggestion } from '../../src/store/eventStore.js';

const MAY = '2026-05';
const USDC = canonicalCoinType('0xbeef::usdc::USDC');
const W = '0xw';
const W2 = '0xw2';
const units = (n: number) => String(BigInt(n) * 1_000_000_000n);

const ok = async (r: Promise<LightMyRequestResponse>, status = 200) => {
  const got = await r;
  expect(got.statusCode, got.body).toBe(status);
  return got;
};

let app: TestApp;
let c: Months;
/** Classified: waits to be posted. */
const classified = (id: string) => {
  setAiSuggestion(app._db, id, {
    aiEventType: 'seed', aiPurpose: 'seed', aiCounterparty: null, aiConfidence: 0.95, aiReasoning: 'seed', nextStatus: 'AUTO',
  });
  return id;
};
beforeEach(async () => { app = await buildTestApp(false); });

const decideIn = (id: string, periodId: string, wallet: string, coin: string, state = 'resolved') => app.inject({
  method: 'POST', url: `/entities/${id}/recon-breaks/${encodeURIComponent(encodeReconBreakId(wallet, coin))}/disposition`,
  payload: { periodId, state, reasonCode: 'timing' },
});
/** What the reconciliation page says of each row: the difference, and what was decided. */
const rowsOf = async (id: string, periodId: string) => {
  const { rows } = (await ok(app.inject({ method: 'GET', url: `/entities/${id}/reconciliation?periodId=${periodId}` }))).json() as
    { rows: Array<{ wallet: string; coinType: string; breakMinor: string; disposition: { state: string } | null }> };
  return Object.fromEntries(rows.map((r) => [`${r.wallet} ${r.coinType}`, [r.breakMinor, r.disposition?.state ?? null]]));
};
const logOf = (id: string, wallet: string, coin: string) => (app._db.prepare(
  'SELECT prev_state, state, decided_by FROM recon_break_disposition_log WHERE entity_id = ? AND wallet = ? AND coin_type = ? ORDER BY seq',
).all(id, wallet, coin) as Array<{ prev_state: string | null; state: string; decided_by: string }>).map((r) => [r.prev_state, r.state, r.decided_by]);

describe('without a statement', () => {
  const decide = (wallet = W, coin = SUI, state?: string) => decideIn(C, MAY, wallet, coin, state);
  const rows = () => rowsOf(C, MAY);
  const receive = async (n: number, over: Record<string, unknown> = {}) =>
    classified(await c.arrive('2026-05-10T00:00:00Z', { quantityMinor: units(n), ...over }));
  const post = async () => (await ok(c.runRules(MAY))).json() as { posted: number; skipped: number };
  const revalue = () => ok(c.revalue(MAY), 201);

  beforeEach(async () => {
    c = monthsOf(app, { first: MAY });
    registerTestAsset(app._db, C, USDC, 0);
    for (const day of ['2026-05-10', '2026-05-31']) {
      await c.price(day);
      await ok(c.post('prices', { coinType: USDC, asOf: day, price: '1.00' }), 201);
    }
    await receive(1);
    await post();
  });

  it.each(['resolved', 'dismissed', 'deferred'])('a difference %s at 1 SUI is open again once 900 more post', async (state) => {
    await ok(decide(W, SUI, state));
    expect(await rows()).toEqual({ [`${W} ${SUI}`]: [units(1), state] });
    await receive(900);
    expect(await rows()).toEqual({ [`${W} ${SUI}`]: [units(1), state] }); // it has arrived, and nothing is posted yet
    await post();
    expect(await rows()).toEqual({ [`${W} ${SUI}`]: [units(901), 'open'] });
    await revalue();
    expect((await c.cockpit(MAY)).lights.filter((l) => l.status === 'red').map((l) => l.key)).toEqual(['recon']);
    expect(answer(await c.lock(MAY))).toEqual([409, 'LIGHTS_NOT_GREEN']);

    await ok(decide());
    expect(logOf(C, W, SUI)).toEqual([
      [null, state, TEST_ACCOUNT_EMAIL], [state, 'open', TEST_ACCOUNT_EMAIL], ['open', 'resolved', TEST_ACCOUNT_EMAIL],
    ]);
    await ok(c.lock(MAY));
  });

  it('a posting in another wallet, or in another coin, leaves the decision in force', async () => {
    await ok(decide());
    await receive(5, { wallet: W2 });
    await receive(5, { coinType: USDC, assetDecimals: 0, quantityMinor: '5' });
    expect(await post()).toMatchObject({ posted: 2, skipped: 0 });
    expect(await rows()).toEqual({
      [`${W} ${SUI}`]: [units(1), 'resolved'], [`${W2} ${SUI}`]: [units(5), null], [`${W} ${USDC}`]: ['5', null],
    });
    expect(logOf(C, W, SUI)).toHaveLength(1);
  });

  it('a swap puts back the decisions on both coins it moves', async () => {
    await receive(5, { coinType: USDC, assetDecimals: 0, quantityMinor: '5' });
    await post();
    await ok(decide());
    await ok(decide(W, USDC));
    await receive(1, {
      eventType: 'SPOT_TRADE_SWAP', economicPurpose: 'SPOT_TRADE_SWAP',
      considerationAsset: USDC, considerationQtyMinor: '3', considerationDecimals: 0,
    });
    await post();
    expect(await rows()).toEqual({ [`${W} ${SUI}`]: ['0', 'open'], [`${W} ${USDC}`]: ['8', 'open'] });
  });

  it.each([
    // The rules cannot post it: more than the wallet holds.
    ['by the rules', { eventType: 'DIGITAL_ASSET_PAYMENT', economicPurpose: 'VENDOR_PAYMENT', quantityMinor: units(50) }],
    // Refused inside the write, after the rules had let it through with movements: units into a lot that has valuations.
    ['in the write itself', { eventType: 'DIGITAL_ASSET_RECEIPT', rawPayloadHash: 'other' }],
  ])('an event refused %s leaves the decision in force', async (_how, over) => {
    if ('rawPayloadHash' in over) {
      const { j } = app._db.prepare('SELECT raw_json AS j FROM events WHERE entity_id = ?').get(C) as { j: string };
      Object.assign(over, { txDigest: (JSON.parse(j) as { txDigest: string }).txDigest });
      await c.price('2026-05-31', '0.50');
      await revalue();
    }
    await ok(decide());
    const id = await receive(1, over);
    expect(await post()).toMatchObject({ posted: 0, skipped: 1 });
    expect(app._db.prepare('SELECT status FROM events WHERE id = ?').get(id)).toEqual({ status: 'AUTO' });
    expect(await rows()).toEqual({ [`${W} ${SUI}`]: [units(1), 'resolved'] });
    expect(logOf(C, W, SUI)).toHaveLength(1);
  });

  it('the decision of the month before stays as it was', async () => {
    await revalue();
    await ok(decide());
    await ok(c.lock(MAY));
    await c.price('2026-06-10');
    classified(await c.arrive('2026-06-10T00:00:00Z', { quantityMinor: units(900) }));
    expect((await ok(c.runRules('2026-06'))).json()).toMatchObject({ posted: 1 });
    expect(await rows()).toEqual({ [`${W} ${SUI}`]: [units(1), 'resolved'] });
    expect(logOf(C, W, SUI)).toHaveLength(1);
  });
});

describe('with a statement', () => {
  // Its June statement: opening 300000000 TOK, closing 300000000, no tolerance. Whatever is sold is a difference.
  const ID = 'opening-lot-recon-test:entity';
  const JUNE = '2026-06';
  const TOK = '0xface::tok::TOK';
  const WALLET = '0xopenwallet';
  const post = (path: string, payload: Record<string, unknown> = {}) => app.inject({ method: 'POST', url: `/entities/${ID}/${path}`, payload });
  let n = 0;
  const arrive = async (day: string, over: Record<string, unknown>) => {
    n += 1;
    const stored = await ok(post('events', { event: {
      schemaVersion: 'v1', eventId: `st-${n}`, eventGroupId: null, entityId: ID, bookId: 'main', wallet: WALLET, counterparty: null,
      coinType: TOK, assetDecimals: 0, eventTime: `${day}T00:00:00Z`, ownershipChange: true,
      considerationAsset: null, considerationQtyMinor: null, considerationDecimals: null,
      rawPayloadHash: `st-h-${n}`, txDigest: `ST-${n}`, eventIndex: 0, ...over,
    } }), 201);
    classified((stored.json() as { eventId: string }).eventId);
    expect((await ok(post('run-rules', { periodId: JUNE }))).json()).toMatchObject({ posted: 1, skipped: 0 });
  };
  const sell = (day: string, qty: string) => arrive(day, {
    eventType: 'SPOT_TRADE_SWAP', economicPurpose: 'SPOT_TRADE_SWAP', quantityMinor: qty,
    considerationAsset: USDC, considerationQtyMinor: '10', considerationDecimals: 0,
  });

  it('a break explained at 100 is open again at 300, and the month locks only once it is explained again', async () => {
    insertEntity(app._db, { id: ID, displayName: 'x', chainObjectId: null, originalPackageId: null });
    withPeriods(app._db, ID);
    addTestMember(app._db, ID);
    registerTestAsset(app._db, ID, TOK, 0);
    registerTestAsset(app._db, ID, USDC, 0);
    for (const day of ['2026-06-10', '2026-06-11', '2026-06-30']) await ok(post('prices', { coinType: USDC, asOf: day, price: '1.00' }), 201);
    await ok(post('prices', { coinType: TOK, asOf: '2026-06-30', price: '1.00' }), 201);

    await arrive('2026-06-01', { eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', quantityMinor: '300000000', openingCostMinor: '300000000' });
    await sell('2026-06-10', '100');
    for (const coin of [TOK, USDC]) await ok(decideIn(ID, JUNE, WALLET, coin));
    expect(await rowsOf(ID, JUNE)).toEqual({ [`${WALLET} ${TOK}`]: ['-100', 'resolved'], [`${WALLET} ${USDC}`]: ['10', 'resolved'] });

    await sell('2026-06-11', '200');
    expect(await rowsOf(ID, JUNE)).toEqual({ [`${WALLET} ${TOK}`]: ['-300', 'open'], [`${WALLET} ${USDC}`]: ['20', 'open'] });
    await ok(post('revaluation/run', { periodId: JUNE }), 201);
    expect(answer(await post('period/lock', { periodId: JUNE }))).toEqual([409, 'LIGHTS_NOT_GREEN']);
    for (const coin of [TOK, USDC]) await ok(decideIn(ID, JUNE, WALLET, coin));
    await ok(post('period/lock', { periodId: JUNE }));
    expect(logOf(ID, WALLET, TOK).map(([from, to]) => [from, to])).toEqual([[null, 'resolved'], ['resolved', 'open'], ['open', 'resolved']]);
  });
});
