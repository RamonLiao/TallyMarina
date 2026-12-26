/**
 * Task 3 — buildRollForward(). Implements the formula PINNED by
 * docs/superpowers/specs/2026-07-13-rollforward-identity-memo.md §5 (Candidate B: disposals at
 * carrying, gains/losses = unrealized remeasurement delta sign-split per valuation row, OPENING_LOT
 * counted as an addition in its own period). Scenario-building helpers below mirror
 * reports.rollforward.derivation.test.ts (Task 2's executable derivation) — duplicated here rather
 * than imported, since that file is test-local and this task's boundary is scoped to this file.
 *
 * Rule 9 note: the two-period scenario (test 2/3) is the SAME real revaluation walk Task 2 used
 * to pin the formula (acquire → transition → reval → partial disposal → rerun/supersede →
 * cross-period reval → second disposal → new-lot acquisition), so identity① and ② are checked
 * against independently-known closing values (80000 / 110000), not just self-consistency — a
 * broken fold would move those anchors, not just flip a boolean.
 */
import { describe, it, expect } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildTestApp, addTestMember } from './helpers/app.js';
import type { Db } from '../src/store/db.js';
import { insertEntity } from '../src/store/entityStore.js';
import { insertEvent, setAiSuggestion } from '../src/store/eventStore.js';
import { registerTestAsset } from './helpers/registerTestAsset.js';
import { canonicalCoinType } from '../src/assets/normalize.js';
import { buildRollForward } from '../src/reports/rollForward.js';
import { lockThrough, withPeriods } from './helpers/periods.js';
import { insertPricePoint } from '../src/store/pricePointStore.js';

const SUI = '0x2::sui::SUI';
const USDC = canonicalCoinType('0xbeef::usdc::USDC');
const JUN = '2026-06';
const JUL = '2026-07';

interface RawOver { [k: string]: unknown }
function opening(entityId: string, over: RawOver = {}): RawOver {
  return {
    schemaVersion: 'v1', eventId: 'open-sui', eventType: 'OPENING_LOT', eventGroupId: null,
    entityId, bookId: 'main', wallet: '0xacme', counterparty: null, coinType: SUI,
    assetDecimals: 0, quantityMinor: '100', eventTime: '2026-06-01T00:00:00Z',
    economicPurpose: 'OPENING_BALANCE', ownershipChange: true, openingCostMinor: '100000',
    considerationAsset: null, considerationQtyMinor: null, considerationDecimals: null,
    rawPayloadHash: 'deadbeef', txDigest: 'DIG', eventIndex: 0, ...over,
  };
}
function swap(entityId: string, over: RawOver = {}): RawOver {
  return {
    schemaVersion: 'v1', eventId: 'swp1', eventType: 'SPOT_TRADE_SWAP', eventGroupId: null,
    entityId, bookId: 'main', wallet: '0xacme', counterparty: null, coinType: SUI,
    assetDecimals: 0, quantityMinor: '50', eventTime: '2026-06-15T00:00:00Z',
    economicPurpose: 'SPOT_TRADE_SWAP', ownershipChange: true,
    considerationAsset: USDC, considerationQtyMinor: '75000', considerationDecimals: 0,
    rawPayloadHash: 'swphash', txDigest: 'DIGSWP', eventIndex: 0, ...over,
  };
}
function seedAuto(db: Db, entityId: string, id: string, raw: RawOver): void {
  insertEvent(db, { id, entityId, rawJson: JSON.stringify(raw) }, Date.now());
  setAiSuggestion(db, id, { aiEventType: raw.eventType as string, aiPurpose: 'seed', aiCounterparty: null, aiConfidence: 0.9, aiReasoning: 'seed', nextStatus: 'AUTO' });
}
async function runRules(app: FastifyInstance, entityId: string, periodId: string): Promise<void> {
  const r = await app.inject({ method: 'POST', url: `/entities/${entityId}/run-rules`, payload: { periodId } });
  expect(r.statusCode).toBe(200);
}
async function runReval(app: FastifyInstance, entityId: string, periodId: string): Promise<void> {
  const r = await app.inject({ method: 'POST', url: `/entities/${entityId}/revaluation/run`, payload: { periodId } });
  expect(r.statusCode).toBe(201);
}
async function postPriceAt(app: FastifyInstance, entityId: string, coinType: string, asOf: string, price: string): Promise<void> {
  const r = await app.inject({ method: 'POST', url: `/entities/${entityId}/prices`, payload: { coinType, asOf, price } });
  expect(r.statusCode).toBe(201);
}
async function adoptAsu(app: FastifyInstance, entityId: string, asu202308Applies: Record<string, boolean>): Promise<void> {
  const r = await app.inject({
    method: 'PATCH', url: '/policy/policy-set',
    payload: { entity: entityId, actor: 'cpa', reason: 'adopt ASU 2023-08', changes: { accountingStandard: 'US_GAAP', asu202308Applies } },
  });
  expect(r.statusCode).toBe(200);
}

// Full two-period scenario (identical walk to Task 2's derivation test): known closing 80000 (JUN)
// / 110000 (JUL) for SUI, plus incidental USDC lots from the swaps' consideration leg (exercises
// the coin-scoped tie-out / exclusion paths — see rollForward.ts's digitalAssetsClosingForCoins).
async function seedTwoPeriodScenario(app: FastifyInstance & { _db: Db }, entityId: string): Promise<void> {
  insertEntity(app._db, { id: entityId, displayName: 'Acme', chainObjectId: '0xc', originalPackageId: '0xp' });
  withPeriods(app._db, entityId);
  addTestMember(app._db, entityId);
  registerTestAsset(app._db, entityId, SUI, 0);
  registerTestAsset(app._db, entityId, USDC, 0);

  seedAuto(app._db, entityId, 'open-sui', opening(entityId));
  await runRules(app, entityId, JUN);
  await adoptAsu(app, entityId, { [SUI]: true, [USDC]: false });
  await postPriceAt(app, entityId, SUI, '2026-06-30', '12.00');   // transition OPENING_FV +20000
  await runReval(app, entityId, JUN);
  await postPriceAt(app, entityId, SUI, '2026-06-30', '14.00');   // period reval R1 +20000
  await runReval(app, entityId, JUN);
  await postPriceAt(app, entityId, USDC, '2026-06-15', '0.01');
  seedAuto(app._db, entityId, 'swp1', swap(entityId));
  await runRules(app, entityId, JUN);
  await postPriceAt(app, entityId, USDC, '2026-06-30', '0.01');
  await postPriceAt(app, entityId, SUI, '2026-06-30', '16.00');   // rerun: R1 superseded, fresh R3 +30000
  await runReval(app, entityId, JUN);

  lockThrough(app._db, entityId, JUN);
  // Bought, not an opening lot: those exist only in the first month. 30 x 10.00 = 30000. The price is stored under the
  // event's own spelling of the coin, which is what posting matches.
  insertPricePoint(app._db, { entityId: entityId, coinType: SUI, asOf: '2026-07-01', priceMinor: '1000', quoteCurrency: 'USD', principalMarket: 'manual', source: 'manual', level: 'LEVEL_2' });
  seedAuto(app._db, entityId, 'buy-sui-2', opening(entityId, { eventId: 'buy-sui-2', eventType: 'DIGITAL_ASSET_RECEIPT', economicPurpose: 'RECEIVABLE_SETTLEMENT', openingCostMinor: undefined, quantityMinor: '30', eventTime: '2026-07-01T00:00:00Z', txDigest: 'DIG2', rawPayloadHash: 'beef2', eventIndex: 1 }));
  await runRules(app, entityId, JUL);
  await postPriceAt(app, entityId, SUI, '2026-07-31', '20.00');   // cross-period reval: A +20000, B +30000
  await postPriceAt(app, entityId, USDC, '2026-07-31', '0.01');
  await runReval(app, entityId, JUL);
  await postPriceAt(app, entityId, USDC, '2026-07-15', '0.01');
  seedAuto(app._db, entityId, 'swp2', swap(entityId, { eventId: 'swp2', quantityMinor: '25', considerationQtyMinor: '40000', eventTime: '2026-07-15T00:00:00Z', txDigest: 'DIGSWP2', rawPayloadHash: 'swphash2' }));
  await runRules(app, entityId, JUL);
}

describe('buildRollForward', () => {
  it('IFRS 軌 → notApplicable=true, reason="IFRS", identitiesOk=true（裁決 6）', async () => {
    const app = await buildTestApp(false);
    const E = 'e-ifrs';
    insertEntity(app._db, { id: E, displayName: 'IfrsCo', chainObjectId: '0xc', originalPackageId: '0xp' });
    withPeriods(app._db, E);
    addTestMember(app._db, E);
    // default seeded policy is IFRS (policyStore.SEED_POLICY_DOC) — no PATCH needed.
    const rf = buildRollForward(app._db, E, JUN);
    expect(rf).toEqual({ notApplicable: true, reason: 'IFRS', rows: [], tbTie: null, identitiesOk: true });
  });

  it('GAAP FV 軌、完整 scenario（同 Task 2 seed）→ 逐資產恆等式① identityOk=true', async () => {
    const app = await buildTestApp(false);
    const E = 'e-full';
    await seedTwoPeriodScenario(app, E);

    const q2 = buildRollForward(app._db, E, JUN);
    const q3 = buildRollForward(app._db, E, JUL);

    expect(q2.notApplicable).toBe(false);
    const q2Sui = q2.rows.find((r) => r.coinType === SUI);
    const q3Sui = q3.rows.find((r) => r.coinType === SUI);
    expect(q2Sui?.identityOk).toBe(true);
    expect(q3Sui?.identityOk).toBe(true);
    expect(q2Sui).toMatchObject({
      openingFvMinor: '0', additionsMinor: '100000', disposalsMinor: '70000',
      gainsMinor: '50000', lossesMinor: '0', closingFvMinor: '80000',
    });
    expect(q3Sui).toMatchObject({
      openingFvMinor: '80000', additionsMinor: '30000', disposalsMinor: '50000',
      gainsMinor: '50000', lossesMinor: '0', closingFvMinor: '110000',
    });
    expect(q2.identitiesOk).toBe(true);
    expect(q3.identitiesOk).toBe(true);
  });

  it('恆等式②：closingFvTotal == 同期 TB 的 DigitalAssets closingMinor（coin-scoped）', async () => {
    const app = await buildTestApp(false);
    const E = 'e-tie';
    await seedTwoPeriodScenario(app, E);

    const q2 = buildRollForward(app._db, E, JUN);
    const q3 = buildRollForward(app._db, E, JUL);

    expect(q2.tbTie).toEqual({ digitalAssetsClosingMinor: '80000', closingFvTotalMinor: '80000', ok: true });
    expect(q3.tbTie).toEqual({ digitalAssetsClosingMinor: '110000', closingFvTotalMinor: '110000', ok: true });
  });

  it('gains/losses 拆列：升值期 gains>0 losses=0；貶值期反之（sign-split）', async () => {
    const app = await buildTestApp(false);
    const E = 'e-signsplit';
    insertEntity(app._db, { id: E, displayName: 'SignCo', chainObjectId: '0xc', originalPackageId: '0xp' });
    withPeriods(app._db, E);
    addTestMember(app._db, E);
    registerTestAsset(app._db, E, SUI, 0);

    seedAuto(app._db, E, 'open-sui', opening(E));
    await runRules(app, E, JUN);
    await adoptAsu(app, E, { [SUI]: true });
    await postPriceAt(app, E, SUI, '2026-06-30', '11.00');   // transition OPENING_FV: +10000 (gain)
    await runReval(app, E, JUN);
    await postPriceAt(app, E, SUI, '2026-06-30', '12.00');   // period reval up: gains>0
    await runReval(app, E, JUN);

    lockThrough(app._db, E, JUN);
    await postPriceAt(app, E, SUI, '2026-07-31', '9.00');    // period reval down (JUL): losses>0
    await runReval(app, E, JUL);

    const q2 = buildRollForward(app._db, E, JUN);
    const q3 = buildRollForward(app._db, E, JUL);
    const q2Sui = q2.rows.find((r) => r.coinType === SUI)!;
    const q3Sui = q3.rows.find((r) => r.coinType === SUI)!;

    expect(BigInt(q2Sui.gainsMinor) > 0n).toBe(true);
    expect(q2Sui.lossesMinor).toBe('0');
    expect(q2Sui.identityOk).toBe(true);

    expect(BigInt(q3Sui.lossesMinor) > 0n).toBe(true);
    expect(q3Sui.gainsMinor).toBe('0');
    expect(q3Sui.identityOk).toBe(true);
  });

  it('asu_2023_08_applies=false 的 coin 不出列', async () => {
    const app = await buildTestApp(false);
    const E = 'e-excl';
    await seedTwoPeriodScenario(app, E); // adopts { [SUI]: true, [USDC]: false }
    const rf = buildRollForward(app._db, E, JUN);
    expect(rf.rows.map((r) => r.coinType)).toEqual([SUI]);
    expect(rf.rows.some((r) => r.coinType === USDC)).toBe(false);
  });

  it('ASU coin 已勾選但零 lot 活動（無 event 可 seed）→ 該 coin 全零列，不得 SQL throw（守衛 lots.length===0）', async () => {
    const app = await buildTestApp(false);
    const E = 'e-empty-lot';
    const fullSui = canonicalCoinType(SUI);
    insertEntity(app._db, { id: E, displayName: 'EmptyLotCo', chainObjectId: '0xc', originalPackageId: '0xp' });
    withPeriods(app._db, E);
    addTestMember(app._db, E);
    await adoptAsu(app, E, { [fullSui]: true }); // flagged ASU-applicable, but zero lot_movement/lot_valuation rows exist
    const rf = buildRollForward(app._db, E, JUN);
    expect(rf.notApplicable).toBe(false);
    expect(rf.rows).toEqual([{
      coinType: fullSui,
      openingFvMinor: '0', additionsMinor: '0', disposalsMinor: '0',
      gainsMinor: '0', lossesMinor: '0', closingFvMinor: '0',
      identityOk: true,
    }]);
    expect(rf.identitiesOk).toBe(true);
  });

  it('未知 valuation reason（非白名單、非 DISPOSAL_RELEASE）→ buildRollForward throw（final review Minor #6：fail-loud, not silent fold）', async () => {
    const app = await buildTestApp(false);
    const E = 'e-unknown-reason';
    insertEntity(app._db, { id: E, displayName: 'UnknownReasonCo', chainObjectId: '0xc', originalPackageId: '0xp' });
    withPeriods(app._db, E);
    addTestMember(app._db, E);
    registerTestAsset(app._db, E, SUI, 0);

    seedAuto(app._db, E, 'open-sui', opening(E));
    await runRules(app, E, JUN);
    await adoptAsu(app, E, { [SUI]: true });
    await postPriceAt(app, E, SUI, '2026-06-30', '11.00');
    await runReval(app, E, JUN); // produces at least one live lot_valuation row (reason: OPENING_FV) with a real run_id/lot_id

    const seed = app._db.prepare(
      `SELECT lot_id, period_id, run_id, basis, qty_minor, prior_carrying_minor, current_value_minor, policy_set_version
         FROM lot_valuation WHERE entity_id = ? AND superseded_by IS NULL LIMIT 1`,
    ).get(E) as {
      lot_id: string; period_id: string; run_id: string; basis: string;
      qty_minor: string; prior_carrying_minor: string; current_value_minor: string; policy_set_version: string;
    };
    // Raw-INSERT a live valuation row with a reason this formula's whitelist (memo §5) does not
    // know about — simulates a future/unexpected reason value landing via a schema drift or a
    // raw fix, never produced by the app layer today.
    app._db.prepare(
      `INSERT INTO lot_valuation
         (id, entity_id, lot_id, period_id, run_id, seq, basis, qty_minor, prior_carrying_minor,
          current_value_minor, delta_minor, reason, policy_set_version, created_at)
       VALUES ('unknown-reason-row', ?, ?, ?, ?, 999, ?, ?, ?, ?, '500', 'FUTURE_KIND', ?, ?)`,
    ).run(E, seed.lot_id, seed.period_id, seed.run_id, seed.basis, seed.qty_minor,
      seed.prior_carrying_minor, seed.current_value_minor, seed.policy_set_version, new Date().toISOString());

    expect(() => buildRollForward(app._db, E, JUN)).toThrow(/FUTURE_KIND/);
  });

  it('identity①（per-coin GL tie，dual-review 外部輪）：把某 coin 的一筆 DigitalAssets JE 挪到別 account → 只有該 coin 的 row identityOk=false，另一 coin true（mutation：舊 fold 恆真式對此攻擊必過，故先紅）', async () => {
    const app = await buildTestApp(false);
    const E = 'e-percoin';
    insertEntity(app._db, { id: E, displayName: 'PerCoinCo', chainObjectId: '0xc', originalPackageId: '0xp' });
    withPeriods(app._db, E);
    addTestMember(app._db, E);
    registerTestAsset(app._db, E, SUI, 0);
    registerTestAsset(app._db, E, USDC, 0);

    // Two ASU-applicable coins, each with its own OPENING_LOT → each has a lot-side closing (opening
    // cost) AND a DigitalAssets GL debit; both tie at cost basis before any mutation.
    seedAuto(app._db, E, 'open-sui', opening(E));
    seedAuto(app._db, E, 'open-usdc', opening(E, {
      eventId: 'open-usdc', coinType: USDC, quantityMinor: '200', openingCostMinor: '50000',
      eventTime: '2026-06-02T00:00:00Z', txDigest: 'DIGU', rawPayloadHash: 'beefu', eventIndex: 1,
    }));
    await runRules(app, E, JUN);
    await adoptAsu(app, E, { [SUI]: true, [USDC]: true });

    const before = buildRollForward(app._db, E, JUN);
    expect(before.rows.find((r) => r.coinType === SUI)?.identityOk).toBe(true);
    expect(before.rows.find((r) => r.coinType === USDC)?.identityOk).toBe(true);
    expect(before.identitiesOk).toBe(true);

    // Move SUI's OPENING_LOT DigitalAssets debit to a different account. GL(SUI) drops; the lot side
    // (lot_movement/lot_valuation) is untouched → closingFV(SUI) != GL(SUI). Only SUI's row reds.
    const row = app._db.prepare(
      "SELECT id, je_json AS j FROM journal_entries WHERE entity_id = ? AND event_id = 'open-sui'",
    ).get(E) as { id: string; j: string };
    const je = JSON.parse(row.j) as { lines: Array<{ account: string; origCoinType?: string | null }> };
    let moved = false;
    for (const l of je.lines) {
      if (l.account === 'DigitalAssets' && l.origCoinType === SUI) { l.account = 'MiscAsset'; moved = true; }
    }
    expect(moved).toBe(true); // guard: the mutation actually hit a SUI DigitalAssets line
    app._db.prepare('UPDATE journal_entries SET je_json = ? WHERE id = ?').run(JSON.stringify(je), row.id);

    const after = buildRollForward(app._db, E, JUN);
    expect(after.rows.find((r) => r.coinType === SUI)?.identityOk).toBe(false);
    expect(after.rows.find((r) => r.coinType === USDC)?.identityOk).toBe(true);
    expect(after.identitiesOk).toBe(false);
  });

  it('空期（無該類資產活動）→ rows=[]、identitiesOk=true', async () => {
    const app = await buildTestApp(false);
    const E = 'e-empty';
    insertEntity(app._db, { id: E, displayName: 'EmptyCo', chainObjectId: '0xc', originalPackageId: '0xp' });
    withPeriods(app._db, E);
    addTestMember(app._db, E);
    await adoptAsu(app, E, {}); // US_GAAP, but no coin flagged ASU-applicable
    const rf = buildRollForward(app._db, E, JUN);
    expect(rf.notApplicable).toBe(false);
    expect(rf.rows).toEqual([]);
    expect(rf.tbTie).toEqual({ digitalAssetsClosingMinor: '0', closingFvTotalMinor: '0', ok: true });
    expect(rf.identitiesOk).toBe(true);
  });
});
