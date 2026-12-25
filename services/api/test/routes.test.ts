import { describe, it, expect, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDb, type Db } from '../src/store/db.js';
import { seed } from '../src/store/seed.js';
import { registerAcmeFixtureAssets } from './helpers/registerTestAsset.js';
import { makeRevaluationGreen } from './helpers/revaluation.js';
import { OffMemory } from '../src/triage/memory/offMemory.js';
import type { GeminiClient } from '../src/ai/geminiClient.js';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const fixture = require('../src/fixtures/acme-pilot-001.events.json') as unknown;
import { loadConfig } from '../src/config.js';
import type { FixtureBundle } from '../src/deps/ingestion.js';
import { insertSnapshot } from '../src/store/snapshotStore.js';
import { upsertReconDisposition } from '../src/store/reconBreakStore.js';
import { insertPricePoint } from '../src/store/pricePointStore.js';
import { buildSessionApp, type TestApp } from './helpers/app.js';
import { buildChainApp, createCompany } from './support/chainApp.js';
import type { FakeChain } from './support/fakeChain.js';
import { markLocked } from './helpers/periods.js';

// Fixture recon breaks that need dismissal before any snapshot can proceed.
const RECON_BREAKS = [
  '0xacmeTreasury|0x2::sui::SUI',
  '0xacmeTreasury|0xbeef::usdc::USDC',
  '0xacmeTreasury|0xcafe::weth::WETH',
  '0xacmeTreasury|0xdead::usdt::USDT',
];
function dismissReconBreaks(database: Db, entityId: string, periodId: string) {
  for (const key of RECON_BREAKS) {
    const [wallet, coinType] = key.split('|') as [string, string];
    upsertReconDisposition(database, { entityId, periodId, wallet, coinType, state: 'dismissed', reasonCode: 'unidentified', reasonNote: null, decidedBy: 'test', decidedAt: Date.now() });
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

describe('REST contract', () => {
  it('GET /entities returns the seeded entity in EntityDTO shape', async () => {
    const r = await app.inject({ method: 'GET', url: '/entities' });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { entities: Array<{ id: string }> };
    expect(body.entities[0]?.id).toBe('acme:pilot-001');
    expect(body.entities[0]).not.toHaveProperty('capObjectId');
  });

  it('GET /entities/:id/events lists ingested events with status INGESTED', async () => {
    const r = await app.inject({ method: 'GET', url: '/entities/acme:pilot-001/events' });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { events: Array<{ status: string; normalized: unknown }> };
    expect(body.events.length).toBeGreaterThanOrEqual(2);
    expect(body.events[0]?.status).toBe('INGESTED');
    expect(body.events[0]).toHaveProperty('normalized');
  });

  it('POST /events/:id/classify routes AUTO at confidence 0.92', async () => {
    const r = await app.inject({ method: 'POST', url: '/events/evt-001/classify', payload: {} });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { event: { status: string; ai: { confidence: number } }; degraded: boolean };
    expect(body.event.status).toBe('AUTO');
    expect(body.degraded).toBe(false);
    expect(body.event.ai.confidence).toBeCloseTo(0.92);
  });

  it('classify degrades gracefully on AI error (degraded=true, no throw)', async () => {
    const errClient: GeminiClient = {
      async generateJson() { throw new Error('upstream down'); },
    };
    const app2 = buildSessionApp({
      db, cfg, classifyClient: errClient, copilotClient: errClient,
      anchorAdapter: null as never,
      mutex: { run: (_k: string, fn: () => Promise<never>) => fn() },
      memory: new OffMemory(),
    });
    await app2.ready();
    const r = await app2.inject({ method: 'POST', url: '/events/evt-001/classify', payload: {} });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { event: { status: string }; degraded: boolean };
    expect(body.degraded).toBe(true);
    expect(body.event.status).toBe('NEEDS_REVIEW');
  });

  it('decide on a non-review event fails closed with 409 ILLEGAL_TRANSITION', async () => {
    const r = await app.inject({
      method: 'POST', url: '/reviews/evt-001/decide',
      // Valid eventType so the boundary validation passes and the STATE check is what rejects.
      payload: { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'Y' },
    });
    expect(r.statusCode).toBe(409);
    expect((r.json() as { error: { code: string } }).error.code).toBe('ILLEGAL_TRANSITION');
  });

  it('unknown entity → 404 ENTITY_NOT_FOUND envelope', async () => {
    const r = await app.inject({ method: 'GET', url: '/entities/nope/events' });
    expect(r.statusCode).toBe(404);
    expect((r.json() as { error: { code: string } }).error.code).toBe('ENTITY_NOT_FOUND');
  });

  it('unknown event → 404 EVENT_NOT_FOUND envelope', async () => {
    const r = await app.inject({ method: 'POST', url: '/events/no-such-event/classify', payload: {} });
    expect(r.statusCode).toBe(404);
    expect((r.json() as { error: { code: string } }).error.code).toBe('EVENT_NOT_FOUND');
  });

  it('error envelope shape has exactly {error:{code,message}}', async () => {
    const r = await app.inject({ method: 'GET', url: '/entities/nope/events' });
    const body = r.json() as { error: unknown };
    expect(Object.keys(body)).toEqual(['error']);
    const e = body.error as Record<string, unknown>;
    expect(typeof e['code']).toBe('string');
    expect(typeof e['message']).toBe('string');
  });

  it('GET /entities/:id/review-queue returns 404 for unknown entity', async () => {
    const r = await app.inject({ method: 'GET', url: '/entities/nope/review-queue' });
    expect(r.statusCode).toBe(404);
  });

  it('full main line: classify both → run-rules posts JEs → lock → snapshot FROZEN', async () => {
    // Ingest ALL fixture events: classifies the two txns and bypasses the OPENING_LOT →
    // APPROVED, so no event is left stuck at INGESTED (which would red the completeness light).
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/ingest', payload: {} });
    const rr = await app.inject({
      method: 'POST', url: '/entities/acme:pilot-001/run-rules',
      payload: { periodId: '2026-06' },
    });
    expect(rr.statusCode).toBe(200);
    const rrBody = rr.json() as { posted: number; skipped: number; journal: unknown[] };
    expect(rrBody.posted).toBeGreaterThanOrEqual(1);
    dismissReconBreaks(db, 'acme:pilot-001', '2026-06');
    await makeRevaluationGreen(app, 'acme:pilot-001', '2026-06'); // Task 7: revaluation light precondition
    // Lock the period before snapshot (required since Phase 2 B1: PERIOD_NOT_LOCKED gate).
    const lockR = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    expect(lockR.statusCode).toBe(200);
    const snap = await app.inject({
      method: 'POST', url: '/entities/acme:pilot-001/snapshot',
      payload: { periodId: '2026-06' },
    });
    expect(snap.statusCode).toBe(200);
    const snapBody = snap.json() as { snapshot: { status: string; manifestHash: string; merkleRoot: string } };
    expect(snapBody.snapshot.status).toBe('FROZEN');
    expect(snapBody.snapshot.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(snapBody.snapshot.merkleRoot).toMatch(/^[0-9a-f]{64}$/);
  });

  it('re-freezing the same period is idempotent (no PK-collision 500)', async () => {
    // WHY: snapshot id is content-deterministic, and the UI re-POSTs on page
    // refresh / repeated clicks. A naive INSERT throws SQLITE UNIQUE → 500 and
    // blocks the whole anchor flow. Re-freeze must return the existing FROZEN row.
    // Ingest ALL fixture events: classifies the two txns and bypasses the OPENING_LOT →
    // APPROVED, so no event is left stuck at INGESTED (which would red the completeness light).
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/ingest', payload: {} });
    await app.inject({
      method: 'POST', url: '/entities/acme:pilot-001/run-rules', payload: { periodId: '2026-06' },
    });
    dismissReconBreaks(db, 'acme:pilot-001', '2026-06');
    await makeRevaluationGreen(app, 'acme:pilot-001', '2026-06'); // Task 7: revaluation light precondition
    // Lock the period before snapshot (required since Phase 2 B1: PERIOD_NOT_LOCKED gate).
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    const first = await app.inject({
      method: 'POST', url: '/entities/acme:pilot-001/snapshot', payload: { periodId: '2026-06' },
    });
    const second = await app.inject({
      method: 'POST', url: '/entities/acme:pilot-001/snapshot', payload: { periodId: '2026-06' },
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const a = first.json() as { snapshot: { id: string; merkleRoot: string; status: string } };
    const b = second.json() as { snapshot: { id: string; merkleRoot: string; status: string } };
    expect(b.snapshot.id).toBe(a.snapshot.id);
    expect(b.snapshot.merkleRoot).toBe(a.snapshot.merkleRoot); // content-identical
    expect(b.snapshot.status).toBe('FROZEN');
  });

  it('re-freeze surfaces a raw fail-loud error if a snapshot row is corrupted to collide on id (T3: route no longer resolves-by-id)', async () => {
    // WHY (updated for T3 freeze-restate rewrite): this test used to pin the route's old
    // resolve-by-id path, which re-derived `id` from entityId+periodId+seq BEFORE looking
    // the row up, then had to defensively re-check entityId/periodId on the resolved row
    // because the `-`-joined id string is ambiguous. That path is gone — the route now
    // looks up the latest snapshot via getLatestSnapshot(entityId, periodId) (real columns,
    // not string parsing), so the ambiguous-id attack surface it defended against no longer
    // exists in the route's own logic. What's left is a deliberately corrupted DB fixture
    // (period_id has no FK, so a test can repoint it to simulate a stale/foreign id
    // colliding with a freshly-computed one): getLatestSnapshot(entityId, '2026-06') now
    // returns null (the only row was repointed away from '2026-06'), so the route attempts
    // a fresh seq=1 freeze — which hits the same PRIMARY KEY the corrupted row still holds.
    // That is a genuine, uncaught SQLITE UNIQUE constraint violation (not a SnapshotError),
    // so it surfaces as 500 INTERNAL via the generic error-handler fallback. This is still
    // fail-loud (Rule 12): the request neither returns 200 nor leaks the other row's data.
    // Ingest ALL fixture events: classifies the two txns and bypasses the OPENING_LOT →
    // APPROVED, so no event is left stuck at INGESTED (which would red the completeness light).
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/ingest', payload: {} });
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/run-rules', payload: { periodId: '2026-06' } });
    dismissReconBreaks(db, 'acme:pilot-001', '2026-06');
    await makeRevaluationGreen(app, 'acme:pilot-001', '2026-06'); // Task 7: revaluation light precondition
    // Lock the period before snapshot (required since Phase 2 B1: PERIOD_NOT_LOCKED gate).
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    const first = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/snapshot', payload: { periodId: '2026-06' } });
    const { snapshot } = first.json() as { snapshot: { id: string } };
    // period_id has no FK; repointing it simulates a corrupted row colliding on id.
    db.prepare('UPDATE snapshots SET period_id=? WHERE id=?').run('1999-Q1', snapshot.id);
    const second = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/snapshot', payload: { periodId: '2026-06' } });
    expect(second.statusCode).toBe(500);
    expect((second.json() as { error: { code: string } }).error.code).toBe('INTERNAL');
  });

  it('re-freeze of an already-ANCHORED period fails loud (409 ALREADY_ANCHORED)', async () => {
    // WHY: once anchored the snapshot is immutable. Returning it as a freezable FROZEN
    // row would let the UI offer Anchor again, and prepare would then 409 cryptically.
    // Ingest ALL fixture events: classifies the two txns and bypasses the OPENING_LOT →
    // APPROVED, so no event is left stuck at INGESTED (which would red the completeness light).
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/ingest', payload: {} });
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/run-rules', payload: { periodId: '2026-06' } });
    dismissReconBreaks(db, 'acme:pilot-001', '2026-06');
    await makeRevaluationGreen(app, 'acme:pilot-001', '2026-06'); // Task 7: revaluation light precondition
    // Lock the period before snapshot (required since Phase 2 B1: PERIOD_NOT_LOCKED gate).
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    const first = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/snapshot', payload: { periodId: '2026-06' } });
    const { snapshot } = first.json() as { snapshot: { id: string } };
    db.prepare("UPDATE snapshots SET status='ANCHORED' WHERE id=?").run(snapshot.id);
    const second = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/snapshot', payload: { periodId: '2026-06' } });
    expect(second.statusCode).toBe(409);
    expect((second.json() as { error: { code: string } }).error.code).toBe('ALREADY_ANCHORED');
  });

  it('re-freeze with the same books while the snapshot is PENDING_REVIEW returns that snapshot as it stands (1b)', async () => {
    // WHY: its anchor proposal is waiting for approval. "Already anchored" would be false, and a new version would
    // supersede the one under review for no change in content.
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/ingest', payload: {} });
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/run-rules', payload: { periodId: '2026-06' } });
    dismissReconBreaks(db, 'acme:pilot-001', '2026-06');
    await makeRevaluationGreen(app, 'acme:pilot-001', '2026-06');
    await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/period/lock', payload: { periodId: '2026-06' } });
    const first = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/snapshot', payload: { periodId: '2026-06' } });
    const { snapshot } = first.json() as { snapshot: { id: string; seq: number } };
    db.prepare("UPDATE snapshots SET status='PENDING_REVIEW', proposal_id='7' WHERE id=?").run(snapshot.id);
    const second = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/snapshot', payload: { periodId: '2026-06' } });
    expect(second.statusCode).toBe(200);
    expect((second.json() as { snapshot: { id: string; seq: number; status: string } }).snapshot).toMatchObject({ id: snapshot.id, seq: snapshot.seq, status: 'PENDING_REVIEW' });
  });

  it('GET /entities/:id/journal returns JournalDTO shape', async () => {
    // Run through classify → run-rules first
    await app.inject({ method: 'POST', url: '/events/evt-001/classify', payload: {} });
    await app.inject({
      method: 'POST', url: '/entities/acme:pilot-001/run-rules',
      payload: { periodId: '2026-06' },
    });
    const r = await app.inject({ method: 'GET', url: '/entities/acme:pilot-001/journal' });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { journal: Array<Record<string, unknown>> };
    if (body.journal.length > 0) {
      const je = body.journal[0]!;
      expect(je).toHaveProperty('id');
      expect(je).toHaveProperty('eventId');
      expect(je).toHaveProperty('idempotencyKey');
      expect(je).toHaveProperty('leafHash');
      expect(je).toHaveProperty('je');
    }
  });

  it('POST /entities/:id/run-rules returns 400 if periodId missing', async () => {
    const r = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/run-rules', payload: {} });
    expect(r.statusCode).toBe(400);
    expect((r.json() as { error: { code: string } }).error.code).toBe('PERIOD_ID_REQUIRED');
  });

  it('POST /entities/:id/snapshot returns 400 if periodId missing', async () => {
    const r = await app.inject({ method: 'POST', url: '/entities/acme:pilot-001/snapshot', payload: {} });
    expect(r.statusCode).toBe(400);
    expect((r.json() as { error: { code: string } }).error.code).toBe('PERIOD_ID_REQUIRED');
  });

  it('POST /entities/:id/chain/tx and /chain/tx/execute return 400 if params missing (anchoring goes through them, 1b)', async () => {
    for (const url of ['/entities/acme:pilot-001/chain/tx', '/entities/acme:pilot-001/chain/tx/execute']) {
      const r = await app.inject({ method: 'POST', url, payload: {} });
      expect(r.statusCode).toBe(400);
      expect((r.json() as { error: { code: string } }).error.code).toBe('VALIDATION');
    }
  });

  it('the old anchor/prepare and anchor/confirm routes are gone (404)', async () => {
    for (const url of ['/entities/acme:pilot-001/anchor/prepare', '/entities/acme:pilot-001/anchor/confirm']) {
      expect((await app.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(404);
    }
  });

  it('GET /entities/:id/anchors returns empty anchors list', async () => {
    const r = await app.inject({ method: 'GET', url: '/entities/acme:pilot-001/anchors' });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { anchors: unknown[]; inclusionProof: null };
    expect(Array.isArray(body.anchors)).toBe(true);
    expect(body.inclusionProof).toBeNull();
  });

  // I3: no chain adapter configured → 502 CHAIN_UNREACHABLE (fail-closed, no null-deref TypeError)
  it('I3: a company with a chain and no chain adapter → GET chain and proposeAnchor answer 502 CHAIN_UNREACHABLE envelopes', async () => {
    db.prepare("UPDATE entities SET chain_object_id = ? WHERE id = 'acme:pilot-001'").run('0x' + '12'.repeat(32));
    markLocked(db, 'acme:pilot-001', '2026-06');
    insertSnapshot(db, { id: 'snap-x', entityId: 'acme:pilot-001', periodId: '2026-06', manifestJson: '{}', manifestHash: 'ab'.repeat(32), merkleRoot: 'cd'.repeat(32), leafCount: 1, supersedesSeq: 0, seq: 1 });
    const view = await app.inject({ method: 'GET', url: '/entities/acme:pilot-001/chain' });
    expect(view.statusCode).toBe(502);
    expect((view.json() as { error: { code: string } }).error.code).toBe('CHAIN_UNREACHABLE');
    const signer = (app as unknown as { session: { signer: { address: string } } }).session.signer.address;
    const r = await app.inject({
      method: 'POST', url: '/entities/acme:pilot-001/chain/tx',
      payload: { sender: signer, intent: { kind: 'proposeAnchor', snapshotId: 'snap-x' } },
    });
    expect(r.statusCode).toBe(502);
    expect((r.json() as { error: { code: string } }).error.code).toBe('CHAIN_UNREACHABLE');
  });

  it('POST /reviews/:eventId/decide approves a NEEDS_REVIEW event', async () => {
    // First classify to NEEDS_REVIEW using low-confidence client
    const lowClient: GeminiClient = {
      async generateJson() {
        return { eventType: 'DIGITAL_ASSET_RECEIPT', economicPurpose: 'X', counterparty: null, confidence: 0.5, reasoning: 'r' } as never;
      },
    };
    const app3 = buildSessionApp({
      db, cfg, classifyClient: lowClient, copilotClient: lowClient,
      anchorAdapter: null as never,
      mutex: { run: (_k: string, fn: () => Promise<never>) => fn() },
      memory: new OffMemory(),
    });
    await app3.ready();
    await app3.inject({ method: 'POST', url: '/events/evt-001/classify', payload: {} });
    const r = await app3.inject({
      method: 'POST', url: '/reviews/evt-001/decide',
      payload: { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'RECEIVABLE_SETTLEMENT' },
    });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { event: { status: string } };
    expect(body.event.status).toBe('APPROVED');
  });
});

// ---- Anchoring over HTTP with the fake chain/sponsor (I1, I2, M2) — 1b: proposeAnchor through /chain/tx ----
describe('anchor routes (I1, I2) — through the chain routes', () => {
  let chainApp: TestApp;
  let fake: FakeChain;
  let id: string;
  const tx = (payload: unknown) => chainApp.inject({ method: 'POST', url: `/entities/${id}/chain/tx`, payload: payload as object });
  const execute = (digest: string) => chainApp.inject({ method: 'POST', url: `/entities/${id}/chain/tx/execute`, payload: { digest, signature: 'sig' } });

  beforeEach(async () => {
    ({ app: chainApp, fake } = await buildChainApp());
    id = await createCompany(chainApp, 'Anchor Test');
    const created = await tx({ sender: chainApp.session.signer.address, intent: { kind: 'createChain' } });
    await execute(created.json().digest);
    markLocked(chainApp._db, id, '2026-06');
    insertSnapshot(chainApp._db, {
      id: 'snap-anchor-1', entityId: id, periodId: '2026-06',
      manifestJson: '{}', manifestHash: 'ab'.repeat(32), merkleRoot: 'cd'.repeat(32),
      leafCount: 1, supersedesSeq: 0, seq: 1,
    });
  });

  // I1: the client cannot supply hashes — the intent schema refuses the fields outright (was CLIENT_HASH_REJECTED)
  it('I1: proposeAnchor with manifestHash or merkleRoot in the intent → 400 VALIDATION, nothing sponsored', async () => {
    const before = fake.sponsorCalls;
    for (const extra of [{ manifestHash: 'deadbeef'.repeat(8) }, { merkleRoot: 'cafebabe'.repeat(8) }]) {
      const r = await tx({ sender: chainApp.session.signer.address, intent: { kind: 'proposeAnchor', snapshotId: 'snap-anchor-1', ...extra } });
      expect(r.statusCode).toBe(400);
      expect((r.json() as { error: { code: string } }).error.code).toBe('VALIDATION');
    }
    expect(fake.sponsorCalls).toBe(before);
  });

  // I2: prepare → {bytes, digest}; execute → {status, chain, anchor: AnchorDTO}
  it('I2: prepare returns {bytes, digest}; execute returns the anchor (one-person company)', async () => {
    const r = await tx({ sender: chainApp.session.signer.address, intent: { kind: 'proposeAnchor', snapshotId: 'snap-anchor-1' } });
    expect(r.statusCode).toBe(200);
    const { bytes, digest } = r.json() as { bytes: string; digest: string };
    expect([typeof bytes, typeof digest]).toEqual(['string', 'string']);
    const done = await execute(digest);
    expect(done.statusCode).toBe(200);
    const body = done.json() as { status: string; anchor: { digest: string; explorerUrl: string; seq: number; legacy: boolean; approvers: string[] } };
    expect(body.status).toBe('SUCCEEDED');
    expect(body.anchor.digest).toBe(digest);
    expect(body.anchor.explorerUrl).toContain(`/tx/${digest}`);
    expect([typeof body.anchor.seq, body.anchor.legacy, body.anchor.approvers.length]).toEqual(['number', false, 1]);
    const list = (await chainApp.inject({ method: 'GET', url: `/entities/${id}/anchors` })).json() as { anchors: { digest: string; legacy: boolean; preparer: string }[] };
    expect(list.anchors.map((a) => [a.digest, a.legacy])).toEqual([[digest, false]]);
  });
});

describe('M2: generic 500 envelope', () => {
  // M2: 500 handler sends generic message, not err.message
  it('M2: 500 error envelope has generic "Internal error" message (not raw err.message)', async () => {
    // Cause an unhandled error by making the mutex throw a plain Error (not ApiError/AnchorError/StateError/SnapshotError)
    const throwingApp = buildSessionApp({
      db: openDb(':memory:'), cfg, classifyClient: classifyClient, copilotClient: classifyClient,
      anchorAdapter: null as never,
      mutex: {
        run: (_k: string, _fn: () => Promise<never>) => {
          throw new Error('SECRET internal message do not expose');
        },
      },
      memory: new OffMemory(),
    });
    await throwingApp.ready();
    const created = await throwingApp.inject({ method: 'POST', url: '/entities', payload: { displayName: 'M2' } });
    const r = await throwingApp.inject({
      method: 'POST', url: `/entities/${created.json().entity.id}/chain/tx`,
      payload: { sender: throwingApp.session.signer.address, intent: { kind: 'createChain' } },
    });
    expect(r.statusCode).toBe(500);
    const body = r.json() as { error: { message: string; code: string } };
    expect(body.error.code).toBe('INTERNAL');
    expect(body.error.message).toBe('Internal error');
    expect(body.error.message).not.toContain('SECRET');
  });
});
