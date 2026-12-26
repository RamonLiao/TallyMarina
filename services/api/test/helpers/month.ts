/** Drives a company through its months over HTTP, the way the product does. */
import type { LightMyRequestResponse } from 'fastify';
import { canonicalCoinType } from '../../src/assets/normalize.js';
import { insertEntity } from '../../src/store/entityStore.js';
import type { CockpitView, Light } from '../../src/periodLock/cockpit.js';
import { addTestMember, type TestApp } from './app.js';
import { withPeriods } from './periods.js';
import { registerTestAsset } from './registerTestAsset.js';

// The price route stores the long form, and the engine matches spellings exactly.
export const SUI = canonicalCoinType('0x2::sui::SUI');
export const C = 'c';

export const errorCode = (r: LightMyRequestResponse) => (r.json() as { error?: { code: string } }).error?.code;
export const answer = (r: LightMyRequestResponse) => [r.statusCode, errorCode(r)];

let n = 0;

/** One company, `c`, seen through its routes. */
export function monthsOf(app: TestApp, o: { first: string; timezone?: string }) {
  const db = app._db;
  insertEntity(db, { id: C, displayName: C, chainObjectId: null, originalPackageId: null });
  withPeriods(db, C, { ...o, now: app._auth.now() });
  registerTestAsset(db, C, SUI, 9);
  addTestMember(db, C);

  const post = (path: string, payload: Record<string, unknown> = {}) =>
    app.inject({ method: 'POST', url: `/entities/${C}/${path}`, payload });
  const must = async (status: number, r: Promise<LightMyRequestResponse>) => {
    const got = await r;
    if (got.statusCode !== status) throw new Error(`expected ${status}, got ${got.statusCode} ${got.body}`);
    return got;
  };

  async function arrive(eventTime: string, over: Record<string, unknown> = {}): Promise<string> {
    n += 1;
    const r = await must(201, post('events', { event: {
      schemaVersion: 'v1', eventId: `raw-${n}`, eventType: 'DIGITAL_ASSET_RECEIPT', eventGroupId: null,
      entityId: C, bookId: 'main', wallet: '0xw', counterparty: null, coinType: SUI, assetDecimals: 9,
      quantityMinor: '1000000000', eventTime, economicPurpose: 'RECEIVABLE_SETTLEMENT', ownershipChange: true,
      considerationAsset: null, considerationQtyMinor: null, considerationDecimals: null,
      rawPayloadHash: `h-${n}`, txDigest: `D-${n}`, eventIndex: 0, ...over,
    } }));
    return (r.json() as { eventId: string }).eventId;
  }
  const cockpit = async (periodId: string) =>
    (await app.inject({ method: 'GET', url: `/entities/${C}/close-cockpit?periodId=${periodId}` })).json() as CockpitView;

  return {
    post, arrive, cockpit,
    /** Ingested, not classified yet. */
    receipt: (eventTime: string) => arrive(eventTime),
    openingLot: (eventTime: string, openingCostMinor: string) =>
      arrive(eventTime, { eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE', openingCostMinor }),
    classify: () => must(200, post('ingest')),
    price: (asOf: string, price = '1.00') => must(201, post('prices', { coinType: SUI, asOf, price })),
    runRules: (periodId: string) => post('run-rules', { periodId }),
    revalue: (periodId: string) => post('revaluation/run', { periodId }),
    lock: (periodId: string) => post('period/lock', { periodId }),
    requestReopen: (periodId: string) =>
      post('period/reopen-requests', { periodId, restatementReason: 'late invoice', reasonCode: 'ERROR_CORRECTION' }),
    approveReopen: (requestId: string) => post(`period/reopen-requests/${requestId}/approve`),
    light: async (periodId: string, key: string): Promise<Light> =>
      (await cockpit(periodId)).lights.find((l) => l.key === key)!,
  };
}
export type Months = ReturnType<typeof monthsOf>;
