import { describe, it, expect, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../src/store/db.js';
import { buildTestApp, TEST_ENTITY_ID } from './helpers/app.js';
import { lockThrough } from './helpers/periods.js';
import { insertAssetIfAbsent } from '../src/assets/store.js';

const EID = TEST_ENTITY_ID;

describe('POST /entities/:id/events — HTTP response envelopes', () => {
  let app: FastifyInstance & { _db: Db };

  beforeEach(async () => { app = await buildTestApp(); });

  // WHY: this is the ingest gate's actual HTTP contract — callers integrate against
  // the JSON envelope, not against ingestEvent()'s return value directly.
  it('201 with { eventId, periodId } for a valid event into an OPEN period', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/entities/${EID}/events`,
      payload: { event: { eventTime: '2026-06-01T00:00:00Z' } },
    });
    expect(r.statusCode).toBe(201);
    const body = r.json() as { eventId: string; periodId: string };
    expect(body.periodId).toBe('2026-06');
    expect(typeof body.eventId).toBe('string');
  });

  // WHY: an upstream that retries a delivery must get a success it can stop on, and must be told the event
  // was already there — 201 twice would say two events exist.
  it('200 with the first eventId and duplicate: true when the same event is sent again', async () => {
    const event = { eventTime: '2026-06-01T00:00:00Z', bookId: 'main', rawPayloadHash: 'h-1', txDigest: 'D-1', eventIndex: 0 };
    const count = () => (app._db.prepare(`SELECT COUNT(*) AS n FROM events WHERE entity_id = ?`).get(EID) as { n: number }).n;
    const before = count();
    const first = await app.inject({ method: 'POST', url: `/entities/${EID}/events`, payload: { event } });
    const again = await app.inject({ method: 'POST', url: `/entities/${EID}/events`, payload: { event } });
    expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
    expect(first.json()).not.toHaveProperty('duplicate');
    expect(again.json()).toEqual({ ...(first.json() as object), duplicate: true });
    expect(count()).toBe(before + 1);
  });

  // WHY: a locked period must surface as a structured 409, not a raw thrown error —
  // callers need periodId/eventTime in `details` to explain the rejection to a human.
  it('409 PERIOD_LOCKED_FOR_DATE when the target period is LOCKED', async () => {
    lockThrough(app._db, EID, '2026-07');
    const r = await app.inject({
      method: 'POST',
      url: `/entities/${EID}/events`,
      payload: { event: { eventTime: '2026-07-01T00:00:00Z' } },
    });
    expect(r.statusCode).toBe(409);
    const body = r.json() as { error: { code: string; message: string; details: { periodId: string; eventTime: string } } };
    expect(body.error.code).toBe('PERIOD_LOCKED_FOR_DATE');
    expect(typeof body.error.message).toBe('string');
    expect(body.error.details).toEqual({ periodId: '2026-07', eventTime: '2026-07-01T00:00:00Z' });
  });

  // WHY: a payload with no eventTime must fail loud as a client error (400), not
  // surface as an opaque 500 from an uncaught period-derivation error.
  it('400 INVALID_EVENT_TIME when rawJson has no eventTime', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/entities/${EID}/events`,
      payload: { event: { foo: 'bar' } },
    });
    expect(r.statusCode).toBe(400);
    const body = r.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('INVALID_EVENT_TIME');
    expect(typeof body.error.message).toBe('string');
  });

  // WHY (review MINOR): an empty/missing body currently throws inside
  // JSON.stringify(req.body.event) when req.body is null/undefined, producing an
  // opaque 500 instead of a client-actionable 400. Fail loud, not crash.
  it('400 (not 500) when the request body is empty', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/entities/${EID}/events`,
    });
    expect(r.statusCode).toBe(400);
    const body = r.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('INVALID_EVENT_TIME');
  });

  // WHY: defect A gate rejections (unregistered asset / decimal mismatch) are client
  // errors, not server faults. Before this fix AssetGateError fell through to Fastify's
  // default handler as an opaque 500 — which would make an upstream caller retry a
  // request that can never succeed. This pins the HTTP contract at 422.
  it('422 ASSET_NOT_REGISTERED (not 500) when the event references an unregistered coinType', async () => {
    // 0x9::foo::FOO is deliberately NOT in DEMO_ASSETS (Task 12: buildTestApp's seed() now
    // registers SUI/USDC/WETH/USDT, so those are no longer "unregistered"). Pick a coinType the
    // seeder never registers, otherwise this asserts nothing.
    const r = await app.inject({
      method: 'POST',
      url: `/entities/${EID}/events`,
      payload: { event: { eventTime: '2026-06-01T00:00:00Z', coinType: '0x9::foo::FOO', assetDecimals: 9 } },
    });
    expect(r.statusCode).not.toBe(500);
    expect(r.statusCode).toBe(422);
    const body = r.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('ASSET_NOT_REGISTERED');
    expect(typeof body.error.message).toBe('string');
  });

  it('422 ASSET_DECIMALS_MISMATCH (not 500) when assetDecimals disagrees with the registry', async () => {
    const SUI_LONG = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
    insertAssetIfAbsent(app._db, {
      entityId: EID, coinType: SUI_LONG, decimals: 9, symbol: 'SUI', displayName: 'Sui',
      source: 'chain', chainObjectId: '0xm', metadataCapState: 'DELETED', decidedBy: null, reason: null,
      fetchedAt: 't', createdAt: 't',
    });
    const r = await app.inject({
      method: 'POST',
      url: `/entities/${EID}/events`,
      payload: { event: { eventTime: '2026-06-01T00:00:00Z', coinType: '0x2::sui::SUI', assetDecimals: 6 } },
    });
    expect(r.statusCode).not.toBe(500);
    expect(r.statusCode).toBe(422);
    const body = r.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('ASSET_DECIMALS_MISMATCH');
    expect(typeof body.error.message).toBe('string');
  });

  // WHY: SQLite's JSON parser stops at 1000 levels of nesting and JSON.parse does not. Stored, such an event made
  // the already-stored lookup throw for every later event of the company: one request turned the door into a 500.
  it('400 VALIDATION for an event nested deeper than the store can parse, and the next event still gets 201', async () => {
    const identity = { eventTime: '2026-06-01T00:00:00Z', bookId: 'main', rawPayloadHash: 'h-1', eventIndex: 0 };
    const deep = { ...identity, txDigest: 'D-deep', memo: JSON.parse('['.repeat(2000) + ']'.repeat(2000)) as unknown };
    const refused = await app.inject({ method: 'POST', url: `/entities/${EID}/events`, payload: { event: deep } });
    expect(refused.statusCode).toBe(400);
    expect((refused.json() as { error: { code: string } }).error.code).toBe('VALIDATION');
    const next = await app.inject({ method: 'POST', url: `/entities/${EID}/events`, payload: { event: { ...identity, txDigest: 'D-1' } } });
    expect(next.statusCode).toBe(201);
  });
});
