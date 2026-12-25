/**
 * Integration tests for Period Close Cockpit endpoints:
 *   GET  /entities/:id/close-cockpit
 *   POST /entities/:id/period/lock
 *   POST /entities/:id/period/reopen-requests (+ /approve)
 * And the modified POST /entities/:id/snapshot (LOCKED-gate).
 *
 * WHY each test matters is noted inline — these encode control intent, not just HTTP codes.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDb, type Db } from '../../src/store/db.js';
import { registerAcmeFixtureAssets } from '../helpers/registerTestAsset.js';
import { seed } from '../../src/store/seed.js';
import { OffMemory } from '../../src/triage/memory/offMemory.js';
import type { GeminiClient } from '../../src/ai/geminiClient.js';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const fixture = require('../../src/fixtures/acme-pilot-001.events.json') as unknown;
import { loadConfig } from '../../src/config.js';
import type { FixtureBundle } from '../../src/deps/ingestion.js';
import { upsertReconDisposition } from '../../src/store/reconBreakStore.js';
import { makeRevaluationGreen } from '../helpers/revaluation.js';
import { insertPricePoint } from '../../src/store/pricePointStore.js';
import { buildSessionApp } from '../helpers/app.js';
import { reopenPeriodViaRequest } from '../helpers/reopen.js';
import { applyDisposition } from '../../src/exceptions/disposition.js';

const RECON_BREAKS = [
  '0xacmeTreasury|0x2::sui::SUI',
  '0xacmeTreasury|0xbeef::usdc::USDC',
  '0xacmeTreasury|0xcafe::weth::WETH',
  '0xacmeTreasury|0xdead::usdt::USDT',
];
function dismissReconBreaks(database: Db, entityId: string, periodId: string) {
  for (const key of RECON_BREAKS) {
    const [wallet, coinType] = key.split('|') as [string, string];
    upsertReconDisposition(database, {
      entityId, periodId, wallet, coinType,
      state: 'dismissed', reasonCode: 'unidentified', reasonNote: null,
      decidedBy: 'test', decidedAt: Date.now(),
    });
  }
}

const cfg = loadConfig({
  SUI_NETWORK: 'testnet', SUI_GRPC_URL: 'https://grpc', ANCHOR_PACKAGE_ID: '0xpkg',
  ANCHOR_ORIGINAL_PACKAGE_ID: '0xpkg', ENTITY_ID: 'acme:pilot-001',
  ENTITY_CHAIN_ID: '0xchain', ENTITY_CAP_ID: '0xcap',
  GEMINI_API_KEY: 'k', AI_MODEL_CLASSIFY: 'm1', AI_MODEL_COPILOT: 'm2',
  AI_CONFIDENCE_THRESHOLD: '0.85', PORT: '8787', DB_PATH: ':memory:',
  EXPLORER_BASE: 'https://suiscan.xyz/testnet',
});

// Truthful high-confidence stub: echoes the event's real eventType from the prompt
// (the F3 deterministic AUTO gate requires LLM agreement with the normalized type).
const classifyClient: GeminiClient = {
  async generateJson(_model: string, prompt: string) {
    const m = /"eventType"\s*:\s*"([A-Z_]+)"/.exec(prompt);
    if (!m) throw new Error('classify stub: eventType not found in prompt — prompt format changed?');
    return { eventType: m?.[1] ?? 'DIGITAL_ASSET_RECEIPT', economicPurpose: 'X', counterparty: null, confidence: 0.92, reasoning: 'r' } as never;
  },
};

let app: FastifyInstance;
let db: Db;

/** Run the full "all-green" recipe: ingest ALL events (classifies the two txns, bypasses the
 *  OPENING_LOT → APPROVED so no event is left stuck at INGESTED) → run-rules → dismiss recon. */
async function makeAllGreen() {
  await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/ingest', payload: {} });
  await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/run-rules', payload: { periodId: '2026-06' } });
  dismissReconBreaks(db, 'acme:pilot-001', '2026-06');
  await makeRevaluationGreen(app, 'acme:pilot-001', '2026-06'); // Task 7: revaluation light precondition
}

beforeEach(async () => {
  db = openDb(':memory:');
  seed(db, {
    entityId: cfg.entityId,
    originalPackageId: cfg.anchorOriginalPackageId,
  }, fixture as FixtureBundle);
  // D14: the fixture's RECEIPT (2026-06-01) and PAYMENT (2026-06-02) events require
  // valuation — seed prices for both exact dates (mirrors test/helpers/app.ts).
  insertPricePoint(db, {
    entityId: cfg.entityId, coinType: '0x2::sui::SUI', asOf: '2026-06-01',
    priceMinor: '100', quoteCurrency: 'USD', principalMarket: 'manual', source: 'manual', level: 'LEVEL_2',
  });
  insertPricePoint(db, {
    entityId: cfg.entityId, coinType: '0x2::sui::SUI', asOf: '2026-06-02',
    priceMinor: '100', quoteCurrency: 'USD', principalMarket: 'manual', source: 'manual', level: 'LEVEL_2',
  });
  registerAcmeFixtureAssets(db, cfg.entityId); // registry close-gate precondition (assets have known scale)
  app = buildSessionApp({
    db, cfg, classifyClient, copilotClient: classifyClient,
    anchorAdapter: null as never,
    mutex: { run: (_k: string, fn: () => Promise<never>) => fn() },
    memory: new OffMemory(),
  });
  await app.ready();
});

describe('Period Close Cockpit — integration', () => {
  // Test 1
  it('GET /close-cockpit returns 7 lights and status OPEN for a fresh entity', async () => {
    // WHY: the cockpit is the single source of truth for close-readiness. A fresh entity
    // must show OPEN with all 7 light keys present so the UI can render complete status.
    // 'registry' joined the set when unregistered assets became a close-blocking control gap.
    // Task 7: the mock 'pricing' light is gone, replaced by the real 'revaluation' light.
    const r = await app.inject({ method: 'GET', url: '/entities/acme:pilot-001/close-cockpit?periodId=2026-06' });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { lights: Array<{ key: string; status: string; note?: string }>; status: string };
    expect(body.status).toBe('OPEN');
    expect(body.lights).toHaveLength(7);
    const keys = body.lights.map((l) => l.key);
    expect(keys).toContain('classification');
    expect(keys).toContain('je');
    expect(keys).toContain('recon');
    expect(keys).toContain('registry');
    expect(keys).toContain('completeness');
    expect(keys).toContain('revaluation');
    expect(keys).toContain('export');
    expect(keys).not.toContain('pricing');
    const revaluation = body.lights.find((l) => l.key === 'revaluation')!;
    expect(revaluation).toMatchObject({ status: 'green', note: 'No holdings' }); // fresh entity: nothing posted, nothing held
  });

  // Test 2
  it('POST /period/lock with a red blocking light → 409 LIGHTS_NOT_GREEN', async () => {
    // WHY: locking while lights are red would close a period with unresolved errors —
    // the server must recompute and reject, never trust client-sent lights.
    const r = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    expect(r.statusCode).toBe(409);
    expect((r.json() as { error: { code: string } }).error.code).toBe('LIGHTS_NOT_GREEN');
  });

  // Test 3
  it('all-green → lock 200 LOCKED, cockpit reflects LOCKED', async () => {
    // WHY: lock must recompute server-side and transition state; the subsequent
    // cockpit read must reflect the new LOCKED status, proving state persistence.
    await makeAllGreen();
    const lockR = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    expect(lockR.statusCode).toBe(200);
    const lockBody = lockR.json() as { lock: { status: string } };
    expect(lockBody.lock.status).toBe('LOCKED');

    const cockpitR = await app.inject({ method: 'GET', url: '/entities/acme:pilot-001/close-cockpit?periodId=2026-06' });
    const cockpitBody = cockpitR.json() as { status: string };
    expect(cockpitBody.status).toBe('LOCKED');
  });

  /** One more receipt for 2026-06, classified (AUTO) but never posted — the state a pasted batch is left in
   *  when the Journal step is skipped. It is postable on its own, so nothing flags it while the period is open. */
  async function addClassifiedUnpostedReceipt(): Promise<string> {
    const src = db.prepare(`SELECT raw_json FROM events WHERE entity_id = ? AND raw_json LIKE '%DIGITAL_ASSET_RECEIPT%' LIMIT 1`)
      .get('acme:pilot-001') as { raw_json: string };
    const event = { ...(JSON.parse(src.raw_json) as Record<string, unknown>), eventId: 'evt-late', txDigest: 'D-late', rawPayloadHash: 'h-late' };
    const posted = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/events', payload: { event } });
    expect(posted.statusCode).toBe(201);
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/ingest', payload: {} }); // classifies it
    const id = (posted.json() as { eventId: string }).eventId;
    expect((db.prepare('SELECT status FROM events WHERE id = ?').get(id) as { status: string }).status).toBe('AUTO');
    return id;
  }
  const classification = async (periodId = '2026-06') => ((await app.inject({ method: 'GET', url: `/entities/acme:pilot-001/close-cockpit?periodId=${periodId}` }))
    .json() as { lights: Array<{ key: string; status: string; note?: string }> }).lights.find((l) => l.key === 'classification')!;

  // Test 3b
  it('a classified event that is not posted yet turns the classification light red and refuses the lock', async () => {
    // WHY: while the period is open such an event still evaluates as postable, so it is not an exception.
    // Once the period locks it can never post and becomes a RULES_FAILED that blocks the snapshot — a lock
    // that succeeds only to make the period impossible to anchor. "May lock" must equal "may freeze afterwards".
    await makeAllGreen();
    await addClassifiedUnpostedReceipt();

    const light = await classification();
    expect(light.status).toBe('red');
    expect(light.note).toContain('1 classified');
    const lockR = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    expect(lockR.statusCode).toBe(409);
    expect((lockR.json() as { error: { message: string } }).error.message).toBe('blocking lights not green: classification, je');

    // Posting it clears the light: nothing is left to strand.
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/run-rules', payload: { periodId: '2026-06' } });
    const cleared = await classification();
    expect([cleared.status, cleared.note]).toEqual(['green', undefined]);
  });

  // Test 3c
  it('an unposted event a person already cleared does not hold the lock; one in another period does not either', async () => {
    // WHY: a confirmed duplicate is dismissed and stays AUTO forever. Counting it would make the period
    // impossible to lock. The snapshot gate lets a cleared item through after the lock, so this gate must too.
    // And this period's close must not wait on a later period's events.
    await makeAllGreen();
    const id = await addClassifiedUnpostedReceipt();
    expect((await classification()).status).toBe('red');

    applyDisposition(db, { entityId: 'acme:pilot-001', category: 'RULES_FAILED', eventId: id, to: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED', decidedBy: 'test', now: Date.now() });
    expect((await classification()).status).toBe('green');

    db.prepare(`DELETE FROM exception_disposition WHERE event_id = ?`).run(id);
    expect((await classification()).status).toBe('red');
    db.prepare(`UPDATE events SET period_id = '2026-07' WHERE id = ?`).run(id);
    expect((await classification()).status).toBe('green');
  });

  // Test 4
  it('POST /snapshot while period is OPEN → 409 PERIOD_NOT_LOCKED', async () => {
    // WHY: snapshot is the immutable audit artifact; creating it without a lock
    // means no review gate was passed. The lock must be the hard prerequisite.
    await makeAllGreen();
    // Do NOT lock — snapshot should be blocked.
    const snapR = await app.inject({
      method: 'POST', url: '/entities/acme:pilot-001/snapshot',
      payload: { periodId: '2026-06' },
    });
    expect(snapR.statusCode).toBe(409);
    expect((snapR.json() as { error: { code: string } }).error.code).toBe('PERIOD_NOT_LOCKED');
  });

  // Test 5
  it('double-lock (lock → lock) → 409 ILLEGAL_TRANSITION', async () => {
    // WHY: LOCKED→lock is not a legal transition; allowing it would corrupt the
    // audit trail by overwriting the lights snapshot and lockedAt timestamp.
    await makeAllGreen();
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    const r = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    expect(r.statusCode).toBe(409);
    expect((r.json() as { error: { code: string } }).error.code).toBe('ILLEGAL_TRANSITION');
  });

  // Test 6
  it('POST /period/reopen-requests with empty restatementReason → 400 VALIDATION', async () => {
    // WHY: every reopen must record a material explanation for the audit trail.
    // Accepting empty reasons would undermine ASC 250 / IAS 8 disclosure requirements.
    await makeAllGreen();
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    const r = await app.inject({
      method: 'POST', url: '/entities/acme:pilot-001/period/reopen-requests',
      payload: { periodId: '2026-06', restatementReason: '', reasonCode: 'ERROR_CORRECTION' },
    });
    expect(r.statusCode).toBe(400);
    expect((r.json() as { error: { code: string } }).error.code).toBe('VALIDATION');
  });

  // Test 7
  it('POST /period/reopen-requests with unknown reasonCode → 400 VALIDATION', async () => {
    // WHY: unknown reason codes cannot be mapped to disclosure treatment;
    // accepting them silently would produce unclassified restatements.
    await makeAllGreen();
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    const r = await app.inject({
      method: 'POST', url: '/entities/acme:pilot-001/period/reopen-requests',
      payload: { periodId: '2026-06', restatementReason: 'Fix something', reasonCode: 'TOTALLY_UNKNOWN' },
    });
    expect(r.statusCode).toBe(400);
    expect((r.json() as { error: { code: string } }).error.code).toBe('VALIDATION');
  });

  // Test 8
  it('lock → reopen valid → 200 OPEN, reopenCount 1', async () => {
    // WHY: a valid reopen must decrement the status back to OPEN and increment
    // reopenCount, so the audit trail shows exactly how many times the period was unwound.
    await makeAllGreen();
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    const r = await reopenPeriodViaRequest(app, 'acme:pilot-001', { periodId: '2026-06', restatementReason: 'Found a late-arriving txn', reasonCode: 'LATE_ARRIVING_TXN' });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { lock: { status: string; reopenCount: number } };
    expect(body.lock.status).toBe('OPEN');
    expect(body.lock.reopenCount).toBe(1);
  });
});
