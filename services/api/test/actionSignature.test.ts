/**
 * WHY: nine routes are human judgement / sign-off. A session cookie alone is not evidence that a person
 * approved THIS action on THIS company with THIS payload. Each action needs a signature, made with a credential
 * bound to the account, over a statement the server built from the request (company, action, target, body
 * hash), and that evidence must commit in the same transaction as the action (all or nothing, single use).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import type { InjectOptions } from 'fastify';
import { openDb, type Db } from '../src/store/db.js';
import { seed } from '../src/store/seed.js';
import { insertPricePoint } from '../src/store/pricePointStore.js';
import { insertProposal } from '../src/store/proposalStore.js';
import { upsertReconDisposition } from '../src/store/reconBreakStore.js';
import { addMember } from '../src/store/tenancyStore.js';
import { consumeAuthChallenge } from '../src/store/authStore.js';
import { lockPeriod } from '../src/periodLock/store.js';
import { createReopenRequest } from '../src/periodLock/reopenRequests.js';
import { DEMO_COA_RULES } from '../src/http/policyConstants.js';
import { entityAccess, fromParam } from '../src/http/access.js';
import { buildActionStatement, canonicalJson, sha256Hex } from '../src/auth/statements.js';
import { commitActionSignature } from '../src/auth/actionSignature.js';
import { ApiError } from '../src/http/errors.js';
import type { FixtureBundle } from '../src/deps/ingestion.js';
import { buildSessionApp, testDeps, attachDefaultSession, stubClassifyClient, TEST_ACCOUNT_EMAIL, TEST_ACCOUNT_ID, type TestApp } from './helpers/app.js';
import { buildApp } from '../src/app.js';
import { loginAs } from './helpers/auth.js';
import { registerAcmeFixtureAssets } from './helpers/registerTestAsset.js';
import { makeRevaluationGreen } from './helpers/revaluation.js';
import { OffMemory } from '../src/triage/memory/offMemory.js';

const require = createRequire(import.meta.url);
const fixture = require('../src/fixtures/acme-pilot-001.events.json') as unknown;
const E = 'acme:pilot-001';
const P = '2026-06';

async function mkApp(): Promise<TestApp> {
  const db = openDb(':memory:');
  seedAll(db);
  const app = buildSessionApp({ db, classifyClient: stubClassifyClient, copilotClient: stubClassifyClient, memory: new OffMemory() });
  await app.ready();
  return app;
}
function seedAll(db: Db): void {
  seed(db, { entityId: E, originalPackageId: '0xpkg' }, fixture as FixtureBundle);
  for (const asOf of ['2026-06-01', '2026-06-02']) {
    insertPricePoint(db, {
      entityId: E, coinType: '0x2::sui::SUI', asOf, priceMinor: '100', quoteCurrency: 'USD',
      principalMarket: 'manual', source: 'manual', level: 'LEVEL_2',
    });
  }
  registerAcmeFixtureAssets(db, E);
}
function seedReviewEvent(db: Db, id: string): void {
  db.prepare(
    "INSERT INTO events (id, entity_id, raw_json, ai_event_type, ai_confidence, ai_reasoning, status, period_id) VALUES (?, ?, ?, 'DIGITAL_ASSET_RECEIPT', 0.4, 'unsure', 'NEEDS_REVIEW', ?)",
  ).run(id, E, JSON.stringify({ eventType: 'DIGITAL_ASSET_RECEIPT', amount: '100', entityId: E }), P);
}
function seedProposal(db: Db, eventId: string): number {
  return insertProposal(db, {
    exceptionId: `CLASSIFY_REVIEW:${eventId}`, eventId, entityId: E, periodId: P,
    action: 'deferred', reasonCode: 'PENDING_DOC', reasonNote: null,
    rationale: 'needs doc', confidence: 0.8, model: 'm2', createdAt: 1,
  }).id;
}
const count = (db: Db, sql: string): number => (db.prepare(sql).get() as { n: number }).n;
const sigRows = (db: Db) => count(db, 'SELECT COUNT(*) AS n FROM action_signature');
const actionChallenges = (db: Db) => count(db, "SELECT COUNT(*) AS n FROM auth_challenge WHERE purpose = 'action'");
const code = (r: { json(): unknown }) => (r.json() as { error: { code: string } }).error.code;

/** A request filed by the default account on a locked period, straight into the store: it leaves no signature row. */
function fileReopen(db: Db, periodId: string): string {
  lockPeriod(db, { entityId: E, periodId, lightsSnapshot: '[]', lockedBy: 'seed', now: Date.UTC(2026, 7, 1) });
  return createReopenRequest(db, {
    entityId: E, periodId, reasonCode: 'ERROR_CORRECTION', restatementReason: 'fix', affectedAmountEstimate: null,
    actor: { accountId: TEST_ACCOUNT_ID, email: TEST_ACCOUNT_EMAIL }, now: Date.UTC(2026, 7, 1) + 1,
  }).id;
}

interface Case {
  action: string; target: string;
  req: InjectOptions;
  /** same body, different target (null when the target is constant for the route) */
  otherTarget: InjectOptions | null;
  applied(db: Db): boolean;
  setup?(app: TestApp): Promise<void>;
}

const BREAK = (k: string) => `/entities/${E}/recon-breaks/${encodeURIComponent(k)}/disposition`;
const cases: Array<[string, (db: Db) => Case]> = [
  ['review.decide', (db) => {
    seedReviewEvent(db, 'ev1'); seedReviewEvent(db, 'ev2');
    const payload = { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'RECEIVABLE_SETTLEMENT' };
    return {
      action: 'review.decide', target: 'event:ev1',
      req: { method: 'POST', url: '/reviews/ev1/decide', payload },
      otherTarget: { method: 'POST', url: '/reviews/ev2/decide', payload },
      applied: (d) => count(d, "SELECT COUNT(*) AS n FROM events WHERE id = 'ev1' AND status = 'APPROVED'") === 1,
    };
  }],
  ['period.lock', () => ({
    action: 'period.lock', target: `period:${P}`,
    req: { method: 'POST', url: `/entities/${E}/period/lock`, payload: { periodId: P } },
    otherTarget: { method: 'POST', url: `/entities/${E}/period/lock`, payload: { periodId: '2026-07' } },
    applied: (d) => count(d, `SELECT COUNT(*) AS n FROM period_lock WHERE period_id = '${P}' AND status = 'LOCKED'`) === 1,
    setup: async (app) => {
      await app.inject({ method: 'POST', url: `/entities/${E}/ingest`, payload: {} });
      await app.inject({ method: 'POST', url: `/entities/${E}/run-rules`, payload: { periodId: P } });
      for (const key of ['0xacmeTreasury|0x2::sui::SUI', '0xacmeTreasury|0xbeef::usdc::USDC', '0xacmeTreasury|0xcafe::weth::WETH', '0xacmeTreasury|0xdead::usdt::USDT']) {
        const [wallet, coinType] = key.split('|') as [string, string];
        upsertReconDisposition(app._db, { entityId: E, periodId: P, wallet, coinType, state: 'dismissed', reasonCode: 'unidentified', reasonNote: null, decidedBy: 'test', decidedAt: Date.now() });
      }
      await makeRevaluationGreen(app, E, P);
    },
  })],
  ['period.reopen.request', (db) => {
    lockPeriod(db, { entityId: E, periodId: P, lightsSnapshot: '[]', lockedBy: 'seed', now: Date.UTC(2026, 7, 1) });
    const body = { restatementReason: 'fix', reasonCode: 'ERROR_CORRECTION' };
    const url = `/entities/${E}/period/reopen-requests`;
    return {
      action: 'period.reopen.request', target: `period:${P}`,
      req: { method: 'POST', url, payload: { periodId: P, ...body } },
      otherTarget: { method: 'POST', url, payload: { periodId: '2026-07', ...body } },
      applied: (d) => count(d, `SELECT COUNT(*) AS n FROM reopen_request WHERE period_id = '${P}' AND status = 'OPEN'`) === 1,
    };
  }],
  ['period.reopen.approve', (db) => {
    // Only the month right before the active one can open again, so the later request is the one to approve.
    const id2 = fileReopen(db, P); const id = fileReopen(db, '2026-07');
    const url = (r: string) => `/entities/${E}/period/reopen-requests/${r}/approve`;
    return {
      action: 'period.reopen.approve', target: `reopen_request:${id}`,
      req: { method: 'POST', url: url(id) },
      otherTarget: { method: 'POST', url: url(id2) },
      applied: (d) => count(d, `SELECT COUNT(*) AS n FROM period_lock WHERE period_id = '2026-07' AND status = 'OPEN'`) === 1,
    };
  }],
  ['period.reopen.close', (db) => {
    const id = fileReopen(db, P); const id2 = fileReopen(db, '2026-07');
    const url = (r: string) => `/entities/${E}/period/reopen-requests/${r}/close`;
    return {
      action: 'period.reopen.close', target: `reopen_request:${id}`,
      req: { method: 'POST', url: url(id) },
      otherTarget: { method: 'POST', url: url(id2) },
      applied: (d) => count(d, `SELECT COUNT(*) AS n FROM reopen_request WHERE id = '${id}' AND status = 'WITHDRAWN'`) === 1,
    };
  }],
  ['exception.dispose', (db) => {
    seedReviewEvent(db, 'ev-d1'); seedReviewEvent(db, 'ev-d2');
    const payload = { periodId: P, state: 'dismissed', reasonCode: 'RECLASSIFIED' };
    const url = (id: string) => `/exceptions/${encodeURIComponent(`CLASSIFY_REVIEW:${id}`)}/disposition`;
    return {
      action: 'exception.dispose', target: 'exception:CLASSIFY_REVIEW:ev-d1',
      req: { method: 'POST', url: url('ev-d1'), payload },
      otherTarget: { method: 'POST', url: url('ev-d2'), payload },
      applied: (d) => count(d, "SELECT COUNT(*) AS n FROM exception_disposition WHERE event_id = 'ev-d1'") === 1,
    };
  }],
  ['recon.dispose', () => {
    const payload = { periodId: P, state: 'resolved', reasonCode: 'error', reasonNote: 'x' };
    return {
      action: 'recon.dispose', target: 'recon:0xacmeTreasury|0x2::sui::SUI',
      req: { method: 'POST', url: BREAK('0xacmeTreasury|0x2::sui::SUI'), payload },
      otherTarget: { method: 'POST', url: BREAK('0xacmeTreasury|0xbeef::usdc::USDC'), payload },
      applied: (d) => count(d, 'SELECT COUNT(*) AS n FROM recon_break_disposition') === 1,
    };
  }],
  ['triage.accept', (db) => {
    seedReviewEvent(db, 'ev-a1'); seedReviewEvent(db, 'ev-a2');
    const id1 = seedProposal(db, 'ev-a1'); const id2 = seedProposal(db, 'ev-a2');
    return {
      action: 'triage.accept', target: `proposal:${id1}`,
      req: { method: 'POST', url: `/triage/proposals/${id1}/accept` },
      otherTarget: { method: 'POST', url: `/triage/proposals/${id2}/accept` },
      applied: (d) => count(d, `SELECT COUNT(*) AS n FROM triage_proposal WHERE id = ${id1} AND status = 'accepted'`) === 1,
    };
  }],
  ['triage.reject', (db) => {
    seedReviewEvent(db, 'ev-r1'); seedReviewEvent(db, 'ev-r2');
    const id1 = seedProposal(db, 'ev-r1'); const id2 = seedProposal(db, 'ev-r2');
    return {
      action: 'triage.reject', target: `proposal:${id1}`,
      req: { method: 'POST', url: `/triage/proposals/${id1}/reject`, payload: { note: 'no' } },
      otherTarget: { method: 'POST', url: `/triage/proposals/${id2}/reject`, payload: { note: 'no' } },
      applied: (d) => count(d, `SELECT COUNT(*) AS n FROM triage_proposal WHERE id = ${id1} AND status = 'rejected'`) === 1,
    };
  }],
  ['policy.patch', () => ({
    action: 'policy.patch', target: 'policy-set',
    req: { method: 'PATCH', url: '/policy/policy-set', payload: { entity: E, reason: 'r', changes: { accountingStandard: 'US_GAAP' } } },
    otherTarget: null,
    applied: (d) => count(d, 'SELECT COUNT(*) AS n FROM policy_sets') === 2,
  })],
  ['coa.put', () => ({
    action: 'coa.put', target: 'coa-mapping',
    req: {
      method: 'PUT', url: '/policy/coa-mapping',
      payload: { entity: E, reason: 'r', rules: DEMO_COA_RULES.map((r) => (r.eventType === 'GAS_FEE' && r.leg === 'NETWORK_FEE' ? { ...r, account: 'GasRebateIncome' } : r)) },
    },
    otherTarget: null,
    applied: (d) => count(d, 'SELECT COUNT(*) AS n FROM coa_mapping_sets') === 2,
  })],
];

let app: TestApp;
afterEach(async () => { await app.close(); });

const withCookie = (o: InjectOptions, cookie: string, h: Record<string, string> = {}): InjectOptions =>
  ({ ...o, headers: { ...(o.headers ?? {}), cookie, ...h } });

async function prepare(a: TestApp, o: InjectOptions, cookie = a.session.cookie) {
  const r = await a.rawInject(withCookie(o, cookie, { 'x-action-prepare': '1' }));
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { nonce: string; statement: string; expiresAt: number };
}
async function submit(
  a: TestApp, o: InjectOptions, nonce: string, signature: string, address: string, cookie = a.session.cookie,
) {
  return a.rawInject(withCookie(o, cookie, { 'x-action-nonce': nonce, 'x-action-signature': signature, 'x-action-address': address }));
}

describe.each(cases)('signed action %s', (_name, make) => {
  let c: Case;
  beforeEach(async () => {
    app = await mkApp();
    c = make(app._db);
    await c.setup?.(app);
  });
  const signer = () => app.session.signer;

  it('applies the action and records exactly one signature row when correctly signed', async () => {
    const p = await prepare(app, c.req);
    const r = await submit(app, c.req, p.nonce, await signer().sign(p.statement), signer().address);
    expect(r.statusCode, r.body).toBeLessThan(300);
    expect(c.applied(app._db)).toBe(true);
    const rows = app._db.prepare('SELECT * FROM action_signature').all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      account_id: app.session.accountId, credential_address: signer().address, action: c.action,
      target: c.target, statement: p.statement, nonce: p.nonce, entity_id: E, scheme: 'ED25519',
    });
    expect(p.statement).toContain(`action: ${c.action}`);
    expect(p.statement).toContain(`target: ${c.target}`);
    expect(app._db.prepare('SELECT consumed_at FROM auth_challenge WHERE nonce = ?').get(p.nonce)).not.toEqual({ consumed_at: null });
  });

  it('401 ACTION_SIGNATURE_REQUIRED with no headers; the action is not applied', async () => {
    const r = await app.rawInject(withCookie(c.req, app.session.cookie));
    expect(r.statusCode).toBe(401);
    expect(code(r)).toBe('ACTION_SIGNATURE_REQUIRED');
    expect(c.applied(app._db)).toBe(false);
    expect(sigRows(app._db)).toBe(0);
  });

  it('401 INVALID_SIGNATURE when one byte of the signature is flipped; not applied', async () => {
    const p = await prepare(app, c.req);
    const good = await signer().sign(p.statement);
    const bad = `${good.slice(0, 20)}${good[20] === 'A' ? 'B' : 'A'}${good.slice(21)}`;
    const r = await submit(app, c.req, p.nonce, bad, signer().address);
    expect(r.statusCode).toBe(401);
    expect(code(r)).toBe('INVALID_SIGNATURE');
    expect(c.applied(app._db)).toBe(false);
    expect(sigRows(app._db)).toBe(0);
  });

  it("403 CREDENTIAL_NOT_BOUND when signed by another account's credential; not applied", async () => {
    const other = await loginAs(app, { email: 'other@x.test' });   // other's signer is bound to other, not to the default account
    const p = await prepare(app, c.req);
    const r = await submit(app, c.req, p.nonce, await other.signer.sign(p.statement), other.signer.address);
    expect(r.statusCode).toBe(403);
    expect(code(r)).toBe('CREDENTIAL_NOT_BOUND');
    expect(c.applied(app._db)).toBe(false);
    expect(sigRows(app._db)).toBe(0);
  });

  it('409 ACTION_NONCE_USED on replay of an applied request; applied exactly once', async () => {
    const p = await prepare(app, c.req);
    const sig = await signer().sign(p.statement);
    const first = await submit(app, c.req, p.nonce, sig, signer().address);
    expect(first.statusCode, first.body).toBeLessThan(300);
    const again = await submit(app, c.req, p.nonce, sig, signer().address);
    expect(again.statusCode).toBe(409);
    expect(code(again)).toBe('ACTION_NONCE_USED');
    expect(sigRows(app._db)).toBe(1);
  });

  it('a signature over the prepared statement is refused (400 ACTION_CHALLENGE_MISMATCH) when the target differs', async () => {
    // a target-only difference (same body) exists only for routes whose target comes from the URL;
    // period.lock / period.reopen.request carry the target in the body, policy.patch / coa.put have a constant target.
    const other = c.otherTarget;
    if (other === null) return;
    const p = await prepare(app, other);
    const r = await submit(app, c.req, p.nonce, await signer().sign(p.statement), signer().address);
    expect(r.statusCode).toBe(400);
    expect(code(r)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect(c.applied(app._db)).toBe(false);
    expect(sigRows(app._db)).toBe(0);
  });

  it('a signature over the prepared statement is refused (400 ACTION_CHALLENGE_MISMATCH) when the body changed after prepare', async () => {
    const p = await prepare(app, c.req);
    const changed = { ...c.req, payload: { ...(c.req.payload as object | undefined ?? {}), zz: 1 } };
    const r = await submit(app, changed, p.nonce, await signer().sign(p.statement), signer().address);
    expect(r.statusCode).toBe(400);
    expect(code(r)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect(c.applied(app._db)).toBe(false);
    expect(sigRows(app._db)).toBe(0);
  });

  // Isolated guard tests: the client signs ITS OWN statement for the request as submitted, so the signature is
  // valid for what is sent and only the challenge-row comparison (body hash / target) can refuse it.
  const selfStatement = (target: string, body: unknown, p: { nonce: string; expiresAt: number }) =>
    buildActionStatement({ entityId: E, action: c.action, target, bodySha256: sha256Hex(canonicalJson(body ?? {})), nonce: p.nonce, expiresAt: p.expiresAt });

  it('400 ACTION_CHALLENGE_MISMATCH when the nonce was prepared for another body, even with a valid signature over the submitted request', async () => {
    const prepared = { ...c.req, payload: { ...(c.req.payload as object | undefined ?? {}), zz: 1 } };   // same target, other body
    const p = await prepare(app, prepared);
    const sig = await signer().sign(selfStatement(c.target, c.req.payload, p));
    const r = await submit(app, c.req, p.nonce, sig, signer().address);
    expect(r.statusCode, r.body).toBe(400);
    expect(code(r)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect(c.applied(app._db)).toBe(false);
    expect(sigRows(app._db)).toBe(0);
    expect(app._db.prepare('SELECT consumed_at FROM auth_challenge WHERE nonce = ?').get(p.nonce)).toEqual({ consumed_at: null });
  });

  it('400 ACTION_CHALLENGE_MISMATCH when the nonce was prepared for another target, even with a valid signature over the submitted request', async () => {
    // only for routes whose target comes from the URL (same body, other target); see the note on the test above
    const other = c.otherTarget;
    if (other === null || other.url === c.req.url) return;
    const p = await prepare(app, other);
    const sig = await signer().sign(selfStatement(c.target, c.req.payload, p));
    const r = await submit(app, c.req, p.nonce, sig, signer().address);
    expect(r.statusCode, r.body).toBe(400);
    expect(code(r)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect(c.applied(app._db)).toBe(false);
    expect(sigRows(app._db)).toBe(0);
    expect(app._db.prepare('SELECT consumed_at FROM auth_challenge WHERE nonce = ?').get(p.nonce)).toEqual({ consumed_at: null });
  });

  it('400 ACTION_CHALLENGE_MISMATCH when the challenge is older than 5 minutes', async () => {
    const p = await prepare(app, c.req);
    app._auth.advance(5 * 60 * 1000 + 1);
    const r = await submit(app, c.req, p.nonce, await signer().sign(p.statement), signer().address);
    expect(r.statusCode).toBe(400);
    expect(code(r)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect(c.applied(app._db)).toBe(false);
  });

  it('a prepare request never applies the action', async () => {
    const before = sigRows(app._db);
    const p = await prepare(app, c.req);
    expect(p.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(c.applied(app._db)).toBe(false);
    expect(sigRows(app._db)).toBe(before);
    expect(app._db.prepare('SELECT consumed_at FROM auth_challenge WHERE nonce = ?').get(p.nonce)).toEqual({ consumed_at: null });
  });

  it('the default test wrapper signs the same request transparently', async () => {
    const r = await app.inject(c.req);
    expect(r.statusCode, r.body).toBeLessThan(300);
    expect(c.applied(app._db)).toBe(true);
    expect(sigRows(app._db)).toBe(1);
  });
});

describe('signed actions, cross-cutting', () => {
  beforeEach(async () => { app = await mkApp(); });
  const lockReq: InjectOptions = { method: 'POST', url: `/entities/${E}/period/lock`, payload: { periodId: P } };

  it('same body with different key order and a unicode note still matches', async () => {
    seedReviewEvent(app._db, 'ev-u');
    const url = `/exceptions/${encodeURIComponent('CLASSIFY_REVIEW:ev-u')}/disposition`;
    const prepared: InjectOptions = { method: 'POST', url, payload: '{"periodId":"2026-06","reasonCode":"OTHER","state":"dismissed","reasonNote":"對帳 🧾"}', headers: { 'content-type': 'application/json' } };
    const sent: InjectOptions = { method: 'POST', url, payload: '{"reasonNote":"對帳 🧾","state":"dismissed","reasonCode":"OTHER","periodId":"2026-06"}', headers: { 'content-type': 'application/json' } };
    const p = await prepare(app, prepared);
    const r = await submit(app, sent, p.nonce, await app.session.signer.sign(p.statement), app.session.signer.address);
    expect(r.statusCode, r.body).toBe(200);
    expect(sigRows(app._db)).toBe(1);
  });

  it("if the handler's write fails, no signature row is written and the nonce is not consumed", async () => {
    // the period is OPEN, so createReopenRequest throws ILLEGAL_TRANSITION inside the write transaction
    const req: InjectOptions = { method: 'POST', url: `/entities/${E}/period/reopen-requests`, payload: { periodId: P, restatementReason: 'fix', reasonCode: 'ERROR_CORRECTION' } };
    const p = await prepare(app, req);
    const r = await submit(app, req, p.nonce, await app.session.signer.sign(p.statement), app.session.signer.address);
    expect(r.statusCode).toBe(409);
    expect(code(r)).toBe('ILLEGAL_TRANSITION');
    expect(sigRows(app._db)).toBe(0);
    expect(app._db.prepare('SELECT consumed_at FROM auth_challenge WHERE nonce = ?').get(p.nonce)).toEqual({ consumed_at: null });
  });

  it('503 SIGNATURE_VERIFY_UNAVAILABLE when the verifier throws; not applied, nonce unconsumed', async () => {
    seedReviewEvent(app._db, 'ev-v');
    const req: InjectOptions = { method: 'POST', url: '/reviews/ev-v/decide', payload: { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'X' } };
    const p = await prepare(app, req);
    app._auth.failSignatureVerification(true);
    const r = await submit(app, req, p.nonce, await app.session.signer.sign(p.statement), app.session.signer.address);
    expect(r.statusCode).toBe(503);
    expect(code(r)).toBe('SIGNATURE_VERIFY_UNAVAILABLE');
    expect(count(app._db, "SELECT COUNT(*) AS n FROM events WHERE id = 'ev-v' AND status = 'APPROVED'")).toBe(0);
    expect(app._db.prepare('SELECT consumed_at FROM auth_challenge WHERE nonce = ?').get(p.nonce)).toEqual({ consumed_at: null });
  });

  it('an unauthenticated caller gets 401 UNAUTHENTICATED and no challenge is written', async () => {
    const r = await app.rawInject({ ...lockReq, headers: { 'x-action-prepare': '1' } });
    expect(r.statusCode).toBe(401);
    expect(code(r)).toBe('UNAUTHENTICATED');
    expect(actionChallenges(app._db)).toBe(0);
  });

  it('a non-member preparing a signed route gets the not-found response and no challenge row (access runs before signature)', async () => {
    const outsider = await loginAs(app, { email: 'outsider@x.test' });
    const r = await app.rawInject(withCookie(lockReq, outsider.cookie, { 'x-action-prepare': '1' }));
    const ghost = await app.rawInject(withCookie({ ...lockReq, url: '/entities/nope/period/lock' }, outsider.cookie, { 'x-action-prepare': '1' }));
    expect(r.statusCode).toBe(404);
    expect(code(r)).toBe('ENTITY_NOT_FOUND');
    expect(ghost.statusCode).toBe(404);
    expect(code(ghost)).toBe('ENTITY_NOT_FOUND');
    expect(actionChallenges(app._db)).toBe(0);
  });

  it("account Y cannot submit account X's nonce, even with Y's own bound credential and a valid signature", async () => {
    seedReviewEvent(app._db, 'ev-x');
    const req: InjectOptions = { method: 'POST', url: '/reviews/ev-x/decide', payload: { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'RECEIVABLE_SETTLEMENT' } };
    const y = await loginAs(app, { email: 'y@x.test' });
    addMember(app._db, E, y.accountId, Date.now());
    const p = await prepare(app, req);                                 // prepared by X = default account
    const r = await submit(app, req, p.nonce, await y.signer.sign(p.statement), y.signer.address, y.cookie);
    expect(r.statusCode).toBe(400);
    expect(code(r)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect(count(app._db, "SELECT COUNT(*) AS n FROM events WHERE id = 'ev-x' AND status = 'APPROVED'")).toBe(0);
    expect(sigRows(app._db)).toBe(0);
  });

  it('a revoked credential cannot sign', async () => {
    seedReviewEvent(app._db, 'ev-rv');
    const req: InjectOptions = { method: 'POST', url: '/reviews/ev-rv/decide', payload: { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'RECEIVABLE_SETTLEMENT' } };
    const p = await prepare(app, req);
    app._db.prepare('UPDATE credential SET revoked_at = ? WHERE address = ?').run('2026-01-01T00:00:00.000Z', app.session.signer.address);
    const r = await submit(app, req, p.nonce, await app.session.signer.sign(p.statement), app.session.signer.address);
    expect(r.statusCode).toBe(403);
    expect(code(r)).toBe('CREDENTIAL_NOT_BOUND');
  });

  it('signature headers and prepare together, or only some of the three, are refused', async () => {
    const both = await app.rawInject(withCookie(lockReq, app.session.cookie, { 'x-action-prepare': '1', 'x-action-nonce': 'n' }));
    expect(both.statusCode).toBe(400);
    const partial = await app.rawInject(withCookie(lockReq, app.session.cookie, { 'x-action-nonce': 'n' }));
    expect(partial.statusCode).toBe(400);
    const odd = await app.rawInject(withCookie(lockReq, app.session.cookie, { 'x-action-prepare': 'true' }));
    expect(odd.statusCode).toBe(401);
    expect(code(odd)).toBe('ACTION_SIGNATURE_REQUIRED');
    expect(actionChallenges(app._db)).toBe(0);
  });
});

describe('signed route plumbing (throwaway routes on a fresh app)', () => {
  function freshApp(): TestApp {
    const db = openDb(':memory:');
    seedAll(db);
    const deps = testDeps({ db });
    const a = buildApp(deps);
    return attachDefaultSession(a, deps);
  }
  const spec = { action: 't.do', target: () => 'thing' };

  it('a signed route that answers success without commitActionSignature becomes 500 ACTION_SIGNATURE_NOT_COMMITTED', async () => {
    app = freshApp();
    app.post('/__t/:id/forgot', { config: { access: entityAccess(fromParam('id')), signed: spec } }, async () => ({ ok: true }));
    await app.ready();
    const r = await app.inject({ method: 'POST', url: `/__t/${E}/forgot`, payload: {} });
    expect(r.statusCode).toBe(500);
    expect(code(r)).toBe('ACTION_SIGNATURE_NOT_COMMITTED');
  });

  it('a handler that commits in its write transaction answers normally and records the evidence', async () => {
    app = freshApp();
    app._db.exec('CREATE TABLE t_write (v TEXT)');
    app.post('/__t/:id/ok', { config: { access: entityAccess(fromParam('id')), signed: spec } }, async (req) => {
      app._db.transaction(() => { app._db.prepare("INSERT INTO t_write VALUES ('x')").run(); commitActionSignature(app._db, req); })();
      return { ok: true };
    });
    await app.ready();
    const r = await app.inject({ method: 'POST', url: `/__t/${E}/ok`, payload: {} });
    expect(r.statusCode, r.body).toBe(200);
    expect(sigRows(app._db)).toBe(1);
  });

  it("if the nonce is consumed after verification (concurrent use), the handler's write rolls back", async () => {
    app = freshApp();
    app._db.exec('CREATE TABLE t_write (v TEXT)');
    app.post('/__t/:id/race', { config: { access: entityAccess(fromParam('id')), signed: spec } }, async (req) => {
      const nonce = req.headers['x-action-nonce'] as string;
      consumeAuthChallenge(app._db, nonce, app._auth.now());           // another request wins the nonce
      app._db.transaction(() => { app._db.prepare("INSERT INTO t_write VALUES ('x')").run(); commitActionSignature(app._db, req); })();
      return { ok: true };
    });
    await app.ready();
    const r = await app.inject({ method: 'POST', url: `/__t/${E}/race`, payload: {} });
    expect(r.statusCode).toBe(409);
    expect(code(r)).toBe('ACTION_NONCE_USED');
    expect(count(app._db, 'SELECT COUNT(*) AS n FROM t_write')).toBe(0);
    expect(sigRows(app._db)).toBe(0);
  });

  it('an ApiError thrown by the verifier is passed through unchanged', async () => {
    app = freshApp();
    app.post('/__t/:id/x', { config: { access: entityAccess(fromParam('id')), signed: spec } }, async (req) => { commitActionSignature(app._db, req); return {}; });
    app._auth.signatures.isValid = async () => { throw new ApiError(502, 'UPSTREAM_X', 'x'); };
    await app.ready();
    const r = await app.rawInject({ method: 'POST', url: `/__t/${E}/x`, payload: {}, headers: { cookie: app.session.cookie, 'x-action-prepare': '1' } });
    const { nonce, statement } = r.json() as { nonce: string; statement: string };
    const res = await app.rawInject({
      method: 'POST', url: `/__t/${E}/x`, payload: {},
      headers: { cookie: app.session.cookie, 'x-action-nonce': nonce, 'x-action-signature': await app.session.signer.sign(statement), 'x-action-address': app.session.signer.address },
    });
    expect(res.statusCode).toBe(502);
    expect(code(res)).toBe('UPSTREAM_X');
  });

  it('registering a signed route without entity access refuses to start', () => {
    app = freshApp();
    expect(() => app.post('/__t/bad', { config: { access: { kind: 'account' }, signed: spec } }, async () => ({}))).toThrow(/entity access/);
  });
});
