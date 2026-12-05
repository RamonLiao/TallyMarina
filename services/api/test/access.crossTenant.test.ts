import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { buildTestApp, needsReviewClient, TEST_ENTITY_ID, addTestMember, testDeps, attachDefaultSession } from './helpers/app.js';
import { loginAs } from './helpers/auth.js';
import { insertEntity } from '../src/store/entityStore.js';
import { listByStatus } from '../src/store/eventStore.js';
import { insertJournalEntry } from '../src/store/journalStore.js';
import { insertProposal } from '../src/store/proposalStore.js';
import { applyDisposition } from '../src/exceptions/disposition.js';
import { applyReconDisposition } from '../src/reconciliation/disposition.js';
import { collectBreaks } from '../src/reconciliation/collect.js';
import { openDb, type Db } from '../src/store/db.js';
import { buildApp } from '../src/app.js';
import { insertSnapshot, getSnapshot } from '../src/store/snapshotStore.js';
import { listAnchors } from '../src/store/anchorStore.js';
import { hasAnchoredSnapshot } from '../src/store/snapshotStore.js';
import { deriveEntityRef } from '../src/deps/anchorSvc.js';
import { loadConfig } from '../src/config.js';

// Company EB (= the fixture entity, so it has events, exceptions and recon breaks) belongs to B.
// Stranger A belongs only to EA. Everything A tries against EB must look exactly like "no such id",
// and EB's data must not move by a single byte.
const EB = TEST_ENTITY_ID;
const EA = 'co-a';
const P = '2026-Q2';

type App = Awaited<ReturnType<typeof buildTestApp>>;
type Ids = { entity: string; event: string; exception: string; proposal: string; breakId: string };
type Req = { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; url: string; payload?: object };
type Case = { name: string; resolver: string; kind: 'read' | 'write'; req: (i: Ids) => Req };

const q = encodeURIComponent;
const decision = { state: 'resolved', reasonCode: 'PENDING_DOC' };
const CASES: Case[] = [
  // fromParam
  { name: 'GET /entities/:id/journal', resolver: 'param', kind: 'read', req: (i) => ({ method: 'GET', url: `/entities/${q(i.entity)}/journal` }) },
  { name: 'GET /entities/:id/events', resolver: 'param', kind: 'read', req: (i) => ({ method: 'GET', url: `/entities/${q(i.entity)}/events` }) },
  { name: 'GET /onboarding/:id', resolver: 'param', kind: 'read', req: (i) => ({ method: 'GET', url: `/onboarding/${q(i.entity)}` }) },
  { name: 'GET /entities/:id/reconciliation', resolver: 'param', kind: 'read', req: (i) => ({ method: 'GET', url: `/entities/${q(i.entity)}/reconciliation` }) },
  { name: 'POST /entities/:id/ingest', resolver: 'param', kind: 'write', req: (i) => ({ method: 'POST', url: `/entities/${q(i.entity)}/ingest` }) },
  { name: 'POST /entities/:id/period/lock', resolver: 'param', kind: 'write', req: (i) => ({ method: 'POST', url: `/entities/${q(i.entity)}/period/lock`, payload: { periodId: P } }) },
  { name: 'POST /entities/:id/prices', resolver: 'param', kind: 'write', req: (i) => ({ method: 'POST', url: `/entities/${q(i.entity)}/prices`, payload: { coinType: '0x2::sui::SUI', asOf: '2026-06-03', price: '1.00' } }) },
  { name: 'POST /entities/:id/onboarding/challenge', resolver: 'param', kind: 'write', req: (i) => ({ method: 'POST', url: `/entities/${q(i.entity)}/onboarding/challenge`, payload: { wallet: '0xabc' } }) },
  { name: 'POST /entities/:id/recon-breaks/:breakId/disposition', resolver: 'param', kind: 'write', req: (i) => ({ method: 'POST', url: `/entities/${q(i.entity)}/recon-breaks/${q(i.breakId)}/disposition`, payload: { state: 'dismissed', reasonCode: 'error' } }) },
  { name: 'POST /entities/:id/triage/run', resolver: 'param', kind: 'write', req: (i) => ({ method: 'POST', url: `/entities/${q(i.entity)}/triage/run`, payload: { periodId: P } }) },
  // fromEventParam
  { name: 'POST /reviews/:eventId/copilot', resolver: 'event', kind: 'read', req: (i) => ({ method: 'POST', url: `/reviews/${q(i.event)}/copilot` }) },
  { name: 'POST /events/:id/classify', resolver: 'event', kind: 'write', req: (i) => ({ method: 'POST', url: `/events/${q(i.event)}/classify` }) },
  { name: 'POST /reviews/:eventId/decide', resolver: 'event', kind: 'write', req: (i) => ({ method: 'POST', url: `/reviews/${q(i.event)}/decide`, payload: { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'X' } }) },
  // fromExceptionParam
  { name: 'POST /exceptions/:exceptionId/disposition', resolver: 'exception', kind: 'write', req: (i) => ({ method: 'POST', url: `/exceptions/${q(i.exception)}/disposition`, payload: decision }) },
  // fromProposalParam
  { name: 'POST /triage/proposals/:id/accept', resolver: 'proposal', kind: 'write', req: (i) => ({ method: 'POST', url: `/triage/proposals/${q(i.proposal)}/accept` }) },
  { name: 'POST /triage/proposals/:id/reject', resolver: 'proposal', kind: 'write', req: (i) => ({ method: 'POST', url: `/triage/proposals/${q(i.proposal)}/reject`, payload: {} }) },
  // fromQuery
  { name: 'GET /policy/active?entity', resolver: 'query', kind: 'read', req: (i) => ({ method: 'GET', url: `/policy/active?entity=${q(i.entity)}` }) },
  { name: 'GET /policy/history?entity', resolver: 'query', kind: 'read', req: (i) => ({ method: 'GET', url: `/policy/history?entity=${q(i.entity)}` }) },
  // fromBody
  { name: 'PATCH /policy/policy-set', resolver: 'body', kind: 'write', req: (i) => ({ method: 'PATCH', url: '/policy/policy-set', payload: { entity: i.entity, actor: 'a', reason: 'r', changes: { stakingIncomePolicy: 'OTHER_INCOME' } } }) },
  { name: 'PUT /policy/coa-mapping', resolver: 'body', kind: 'write', req: (i) => ({ method: 'PUT', url: '/policy/coa-mapping', payload: { entity: i.entity, actor: 'a', reason: 'r', rules: [{ eventType: 'X', leg: '*', account: 'Cash' }] } }) },
];

/** Hash of every row, in every table that has an entity_id column, belonging to one entity. */
function entityContentHash(db: Db, entityId: string): { hash: string; counts: Record<string, number> } {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
  const h = createHash('sha256');
  const counts: Record<string, number> = {};
  for (const t of tables) {
    const cols = (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('entity_id')) continue;
    const rows = (db.prepare(`SELECT * FROM ${t} WHERE entity_id = ?`).all(entityId) as object[]).map((r) => JSON.stringify(r)).sort();
    counts[t] = rows.length;
    h.update(`${t}\n${rows.join('\n')}\n`);
  }
  return { hash: h.digest('hex'), counts };
}

let app: App;
let A: Awaited<ReturnType<typeof loginAs>>;
let B: Awaited<ReturnType<typeof loginAs>>;
let real: Ids;
const unknown: Ids = { entity: 'no-such-co', event: 'evt-no-such', exception: 'CLASSIFY_REVIEW:evt-no-such', proposal: '987654', breakId: '0xnope|0xfake::x::X' };

beforeEach(async () => {
  app = await buildTestApp(true, needsReviewClient);
  A = await loginAs(app, { email: 'a@a.test' });
  B = await loginAs(app, { email: 'b@b.test' });
  insertEntity(app._db, { id: EA, displayName: 'Company A', chainObjectId: '0xa1', capObjectId: '0xa2', originalPackageId: '0xa3' });
  addTestMember(app._db, EA, A.accountId);
  addTestMember(app._db, EB, B.accountId);

  // EB content: classify everything into NEEDS_REVIEW (-> pending exceptions), then add a decided
  // exception, a triage proposal, a journal entry and a decided recon break.
  const ing = await app.rawInject({ method: 'POST', url: `/entities/${q(EB)}/ingest`, headers: { cookie: B.cookie } });
  expect(ing.statusCode).toBe(200);
  const review = listByStatus(app._db, EB, 'NEEDS_REVIEW');
  expect(review.length).toBeGreaterThanOrEqual(2);
  const [open, decided] = [review[0]!, review[1]!];
  applyDisposition(app._db, { entityId: EB, category: 'CLASSIFY_REVIEW', eventId: decided.id, to: 'deferred', reasonCode: 'PENDING_DOC', decidedBy: 'demo-controller', now: 1 });
  const prop = insertProposal(app._db, {
    exceptionId: `CLASSIFY_REVIEW:${open.id}`, eventId: open.id, entityId: EB, periodId: P,
    action: 'deferred', reasonCode: 'PENDING_DOC', reasonNote: null, rationale: 'r', confidence: 0.8, model: 'm', createdAt: 1,
  });
  insertJournalEntry(app._db, {
    id: 'je-eb', entityId: EB, eventId: open.id, idempotencyKey: 'idem-eb', leafHash: 'leaf-eb', periodId: P,
    jeJson: JSON.stringify({ idempotencyKey: 'idem-eb', lines: [] }),
  } as never);
  const brk = collectBreaks(app._db, EB, P).find((b) => b.material) ?? collectBreaks(app._db, EB, P)[0]!;
  applyReconDisposition(app._db, { entityId: EB, periodId: P, wallet: brk.wallet, coinType: brk.coinType, to: 'deferred', reasonCode: 'error', reasonNote: null, decidedBy: 'demo-controller', now: 1 });
  real = {
    entity: EB, event: open.id, exception: `CLASSIFY_REVIEW:${open.id}`, proposal: String(prop.id),
    breakId: `${brk.wallet}|${brk.coinType}`,
  };
});
afterEach(async () => { await app.close(); });

/** Replace ids with a placeholder so a response about a real id and one about a random id compare byte-for-byte. */
function normalise(body: string, ids: Ids): string {
  let out = body;
  for (const v of [ids.entity, ids.event, ids.proposal, ids.exception.split(':')[1]!]) out = out.split(v).join('<ID>');
  return out;
}

describe('cross-tenant isolation', () => {
  it('covers every resolver kind with at least one write and (where a read route exists) one read', () => {
    const by = (r: string, k: string) => CASES.filter((c) => c.resolver === r && c.kind === k).length;
    for (const r of ['param', 'event', 'query']) expect(by(r, 'read')).toBeGreaterThanOrEqual(1);
    for (const r of ['param', 'event', 'exception', 'proposal', 'body']) expect(by(r, 'write')).toBeGreaterThanOrEqual(1);
    // No read route exists for the exception/proposal/body resolvers (all their routes are writes);
    // the query resolver has only reads. Guard against a future route changing that unnoticed.
    expect(CASES.filter((c) => ['exception', 'proposal', 'body'].includes(c.resolver) && c.kind === 'read')).toHaveLength(0);
  });

  it('the fixture company really has the rows the isolation checks are about', () => {
    const { counts } = entityContentHash(app._db, EB);
    for (const t of ['events', 'journal_entries', 'exception_disposition', 'recon_break_disposition', 'triage_proposal']) {
      expect([t, counts[t]! > 0]).toEqual([t, true]);
    }
  });

  it.each(CASES.map((c) => [c.name, c] as const))("A gets exactly the not-found response on B's %s", async (_n, c) => {
    const asStranger = await app.rawInject({ ...c.req(real), headers: { cookie: A.cookie } });
    const missing = await app.rawInject({ ...c.req(unknown), headers: { cookie: A.cookie } });
    expect(asStranger.statusCode).toBe(404);
    expect(asStranger.json().error.code).toBe(missing.json().error.code);
    expect(asStranger.statusCode).toBe(missing.statusCode);
    expect(normalise(asStranger.body, real)).toBe(normalise(missing.body, unknown));
    expect(asStranger.headers['set-cookie']).toBeUndefined();
  });

  it("B can use the same routes on B's own ids (so the 404s above are the guard, not a broken URL)", async () => {
    for (const c of CASES.filter((x) => x.kind === 'read')) {
      const own = await app.rawInject({ ...c.req(real), headers: { cookie: B.cookie } });
      expect([c.name, own.statusCode >= 200 && own.statusCode < 300]).toEqual([c.name, true]);
    }
  });

  it("B's data is byte-identical after all of A's attempts (events, journal, dispositions, proposals, and every other entity_id table)", async () => {
    const before = entityContentHash(app._db, EB);
    for (const c of CASES) await app.rawInject({ ...c.req(real), headers: { cookie: A.cookie } });
    // and the same attempts with no session at all
    for (const c of CASES) await app.rawInject({ ...c.req(real) });
    const after = entityContentHash(app._db, EB);
    expect(after.counts).toEqual(before.counts);
    expect(after.hash).toBe(before.hash);
  });

  it("GET /entities lists only the caller's companies, same DTO shape", async () => {
    const a = await app.rawInject({ method: 'GET', url: '/entities', headers: { cookie: A.cookie } });
    const b = await app.rawInject({ method: 'GET', url: '/entities', headers: { cookie: B.cookie } });
    expect(a.json()).toEqual({ entities: [{ id: EA, displayName: 'Company A', chainObjectId: '0xa1', capObjectId: '0xa2', originalPackageId: '0xa3' }] });
    expect((b.json().entities as { id: string }[]).map((e) => e.id)).toEqual([EB]);
    expect(Object.keys(b.json().entities[0]).sort()).toEqual(['capObjectId', 'chainObjectId', 'displayName', 'id', 'originalPackageId']);
  });

  it("a removed member's every session is refused on the next request (membership is read per request)", async () => {
    const second = await loginAs(app, { email: 'b@b.test' }); // same account, second session
    const get = (cookie: string) => app.rawInject({ method: 'GET', url: `/entities/${q(EB)}/journal`, headers: { cookie } });
    expect((await get(B.cookie)).statusCode).toBe(200);
    expect((await get(second.cookie)).statusCode).toBe(200);
    app._db.prepare('DELETE FROM membership WHERE entity_id = ? AND account_id = ?').run(EB, B.accountId);
    expect((await get(B.cookie)).statusCode).toBe(404);
    expect((await get(second.cookie)).statusCode).toBe(404);
  });

  it('an authenticated account with no membership anywhere gets not-found, not an empty success', async () => {
    const C = await loginAs(app, { email: 'c@c.test' });
    const r = await app.rawInject({ method: 'GET', url: `/entities/${q(EB)}/journal`, headers: { cookie: C.cookie } });
    expect(r.statusCode).toBe(404);
    expect((await app.rawInject({ method: 'GET', url: '/entities', headers: { cookie: C.cookie } })).json()).toEqual({ entities: [] });
  });

  it('401 comes before any other check: no session + missing entity param, bad body or unknown ids all answer UNAUTHENTICATED', async () => {
    for (const req of [
      { method: 'GET', url: '/policy/active' }, { method: 'GET', url: '/policy/history' },
      { method: 'PATCH', url: '/policy/policy-set', payload: {} }, { method: 'PUT', url: '/policy/coa-mapping', payload: {} },
      { method: 'POST', url: '/exceptions/not-an-exception-id/disposition', payload: {} },
      { method: 'POST', url: '/triage/proposals/0x10/accept' }, { method: 'GET', url: '/entities/no-such-co/journal' },
    ] as const) {
      const r = await app.rawInject(req);
      expect([req.method, req.url, r.statusCode, r.json().error.code]).toEqual([req.method, req.url, 401, 'UNAUTHENTICATED']);
    }
  });

  it('missing/!well-formed locator on an authenticated request keeps the pre-existing 400 VALIDATION', async () => {
    const h = { cookie: B.cookie };
    for (const req of [
      { method: 'GET', url: '/policy/active' }, { method: 'GET', url: '/policy/history' },
      { method: 'PATCH', url: '/policy/policy-set', payload: {} }, { method: 'PUT', url: '/policy/coa-mapping', payload: {} },
      { method: 'POST', url: '/exceptions/not-an-exception-id/disposition', payload: {} },
    ] as const) {
      const r = await app.rawInject({ ...req, headers: h });
      expect([req.method, req.url, r.statusCode, r.json().error.code]).toEqual([req.method, req.url, 400, 'VALIDATION']);
    }
  });
});

// Second pattern: "own path, foreign object id". A is a member of EA only and calls EA's OWN routes,
// naming an object (snapshot) that belongs to EB. It must look exactly like an object that does not exist.
describe('cross-tenant isolation: foreign object id on own path', () => {
  const CA = 'co-a2', CB = 'co-b2';
  const WALLET = '0x' + '56'.repeat(32);
  const HASH = 'ab'.repeat(32), ROOT = 'cd'.repeat(32);
  const CHAIN_A = '0x' + '12'.repeat(32), CHAIN_B = '0x' + '13'.repeat(32);
  const PKG = '0x' + '78'.repeat(32);
  const anchorCfg = loadConfig({
    SUI_NETWORK: 'testnet', SUI_GRPC_URL: 'https://grpc', ANCHOR_PACKAGE_ID: PKG, ANCHOR_ORIGINAL_PACKAGE_ID: PKG,
    ENTITY_ID: CA, ENTITY_CHAIN_ID: CHAIN_A, ENTITY_CAP_ID: '0x' + '34'.repeat(32),
    GEMINI_API_KEY: 'k', AI_MODEL_CLASSIFY: 'm1', AI_MODEL_COPILOT: 'm2', AI_CONFIDENCE_THRESHOLD: '0.85',
    PORT: '8787', DB_PATH: ':memory:', EXPLORER_BASE: 'https://suiscan.xyz/testnet',
  });
  const snapId = (e: string) => `snap-${e}-${P}-1`;
  let a: App2;
  type App2 = ReturnType<typeof attachDefaultSession>;
  let db2: Db;
  let SA: Awaited<ReturnType<typeof loginAs>>;

  beforeEach(async () => {
    db2 = openDb(':memory:');
    const adapter = {
      async getChainState(chainObj: string) {
        return { entityRef: deriveEntityRef(chainObj === CHAIN_A ? CA : CB), latestLink: new Uint8Array(32), seq: 0n, capEpoch: 0n };
      },
      async getCapOwner() { return WALLET; },
      async waitForTransaction() { return; },
      async getAnchorEvent() { return { seq: 1n, link: new Uint8Array([7]) }; },
    } as never;
    const deps = testDeps({ db: db2, cfg: anchorCfg, anchorAdapter: adapter });
    a = attachDefaultSession(buildApp(deps), deps);
    await a.ready();
    insertEntity(db2, { id: CA, displayName: 'A', chainObjectId: CHAIN_A, capObjectId: '0x' + '34'.repeat(32), originalPackageId: PKG });
    insertEntity(db2, { id: CB, displayName: 'B', chainObjectId: CHAIN_B, capObjectId: '0x' + '35'.repeat(32), originalPackageId: PKG });
    for (const e of [CA, CB]) {
      insertSnapshot(db2, { id: snapId(e), entityId: e, periodId: P, manifestJson: '{}', manifestHash: HASH, merkleRoot: ROOT, leafCount: 1, supersedesSeq: 0, seq: 1 });
    }
    SA = await loginAs(a, { email: 'sa@a.test' });
    addTestMember(db2, CA, SA.accountId);
  });
  afterEach(async () => { await a.close(); });

  const call = (kind: 'prepare' | 'confirm', snapshotId: string) => a.rawInject({
    method: 'POST', url: `/entities/${CA}/anchor/${kind}`, headers: { cookie: SA.cookie },
    payload: kind === 'prepare' ? { snapshotId, walletAddress: WALLET } : { snapshotId, digest: 'd', expectedSeq: 0 },
  });

  it.each(['prepare', 'confirm'] as const)("anchor/%s with EB's FROZEN snapshot answers exactly as a snapshot that does not exist", async (kind) => {
    const before = entityContentHash(db2, CB);
    const foreign = await call(kind, snapId(CB));
    const missing = await call(kind, snapId('no-such-co'));
    expect(missing.statusCode).toBe(404);
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error.code).toBe('SNAPSHOT_NOT_FOUND');
    expect(foreign.body.split(snapId(CB)).join('<ID>')).toBe(missing.body.split(snapId('no-such-co')).join('<ID>'));
    // nothing of EB moved, nothing under EA points at EB's snapshot
    expect(getSnapshot(db2, snapId(CB))!.status).toBe('FROZEN');
    expect(hasAnchoredSnapshot(db2, CB)).toBe(false);
    expect(listAnchors(db2, CA).filter((r) => r.snapshotId === snapId(CB))).toEqual([]);
    expect(entityContentHash(db2, CB)).toEqual(before);
  });

  it("positive control: A can prepare and confirm EA's own snapshot (so the 404s above are the guard)", async () => {
    expect((await call('prepare', snapId(CA))).statusCode).toBe(200);
    expect((await call('confirm', snapId(CA))).statusCode).toBe(200);
    expect(getSnapshot(db2, snapId(CA))!.status).toBe('ANCHORED');
  });
});
