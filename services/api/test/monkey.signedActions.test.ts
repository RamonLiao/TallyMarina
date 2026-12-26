/**
 * Monkey tests: the two-phase signed approvals on the nine REAL signed routes.
 * WHY: a signature is the only evidence that a person approved THIS action on THIS company with THIS payload.
 * Hostile headers, bodies, nonces, clocks and races must never produce: a 5xx; a change after a refusal; an applied
 * action that differs from what was signed; a double apply; or an approval used across accounts or companies.
 * Invariants asserted per case: (1) never 5xx; (2) a refusal changes no row (the nonce stays unconsumed);
 * (3) nothing crosses accounts or companies; (4) an accepted action is applied once and leaves exactly one action_signature row.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { openDb, type Db } from '../src/store/db.js';
import { seed } from '../src/store/seed.js';
import { insertPricePoint } from '../src/store/pricePointStore.js';
import { insertProposal } from '../src/store/proposalStore.js';
import { upsertReconDisposition } from '../src/store/reconBreakStore.js';
import { addMember } from '../src/store/tenancyStore.js';
import { lockPeriod } from '../src/periodLock/store.js';
import { createReopenRequest } from '../src/periodLock/reopenRequests.js';
import { DEMO_COA_RULES } from '../src/http/policyConstants.js';
import type { FixtureBundle } from '../src/deps/ingestion.js';
import { buildSessionApp, stubClassifyClient, TEST_ACCOUNT_EMAIL, TEST_ACCOUNT_ID, type TestApp } from './helpers/app.js';
import { loginAs, makeTestSigner } from './helpers/auth.js';
import { registerAcmeFixtureAssets } from './helpers/registerTestAsset.js';
import { makeRevaluationGreen } from './helpers/revaluation.js';
import { OffMemory } from '../src/triage/memory/offMemory.js';
import { ACTION_CHALLENGE_TTL_MS } from '../src/auth/actionSignature.js';
import { withPeriods } from './helpers/periods.js';

const require = createRequire(import.meta.url);
const fixture = require('../src/fixtures/acme-pilot-001.events.json') as unknown;
const E = 'acme:pilot-001';
const P = '2026-06';
const JSON_CT = { 'content-type': 'application/json' };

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
async function mkApp(): Promise<TestApp> {
  const db = openDb(':memory:');
  seedAll(db);
  const app = buildSessionApp({ db, classifyClient: stubClassifyClient, copilotClient: stubClassifyClient, memory: new OffMemory() });
  await app.ready();
  return app;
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
const n = (db: Db, sql: string): number => (db.prepare(sql).get() as { n: number }).n;
const sigRows = (db: Db) => n(db, 'SELECT COUNT(*) AS n FROM action_signature');
const code = (r: { json(): unknown }) => (r.json() as { error?: { code?: string } }).error?.code;
/** Every row of every table except the two that are legitimately touched by merely trying (challenges, session last_seen). */
function world(db: Db): string {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map((t) => t.name).filter((t) => t !== 'auth_challenge' && t !== 'session');
  return JSON.stringify(tables.map((t) => db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all()));
}
const consumedAt = (db: Db, nonce: string) => (db.prepare('SELECT consumed_at AS c FROM auth_challenge WHERE nonce = ?').get(nonce) as { c: number | null } | undefined)?.c;

/** A request filed by the default account on a locked period, straight into the store: it leaves no signature row. */
function fileReopen(db: Db, periodId: string): string {
  lockPeriod(db, { entityId: E, periodId, lightsSnapshot: '[]', lockedBy: 'seed', now: Date.UTC(2026, 7, 1) });
  return createReopenRequest(db, {
    entityId: E, periodId, reasonCode: 'ERROR_CORRECTION', restatementReason: 'fix', affectedAmountEstimate: null,
    actor: { accountId: TEST_ACCOUNT_ID, email: TEST_ACCOUNT_EMAIL }, now: Date.UTC(2026, 7, 1) + 1,
  }).id;
}

interface Case {
  action: string; target: string; req: InjectOptions; applied(db: Db): boolean; setup?(app: TestApp): Promise<void>;
}
const BREAK = (k: string) => `/entities/${E}/recon-breaks/${encodeURIComponent(k)}/disposition`;
const cases: Array<[string, (db: Db) => Case]> = [
  ['review.decide', (db) => {
    seedReviewEvent(db, 'ev1');
    return {
      action: 'review.decide', target: 'event:ev1',
      req: { method: 'POST', url: '/reviews/ev1/decide', payload: { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'RECEIVABLE_SETTLEMENT' } },
      applied: (d) => n(d, "SELECT COUNT(*) AS n FROM events WHERE id = 'ev1' AND status = 'APPROVED'") === 1,
    };
  }],
  ['period.lock', () => ({
    action: 'period.lock', target: `period:${P}`,
    req: { method: 'POST', url: `/entities/${E}/period/lock`, payload: { periodId: P } },
    applied: (d) => n(d, `SELECT COUNT(*) AS n FROM period_lock WHERE period_id = '${P}' AND status = 'LOCKED'`) === 1,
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
    return {
      action: 'period.reopen.request', target: `period:${P}`,
      req: { method: 'POST', url: `/entities/${E}/period/reopen-requests`, payload: { periodId: P, restatementReason: 'fix', reasonCode: 'ERROR_CORRECTION', affectedAmountEstimate: '1' } },
      applied: (d) => n(d, `SELECT COUNT(*) AS n FROM reopen_request WHERE period_id = '${P}' AND status = 'OPEN'`) === 1,
    };
  }],
  ['period.reopen.approve', (db) => {
    const id = fileReopen(db, P);
    return {
      action: 'period.reopen.approve', target: `reopen_request:${id}`,
      req: { method: 'POST', url: `/entities/${E}/period/reopen-requests/${id}/approve` },
      applied: (d) => n(d, `SELECT COUNT(*) AS n FROM period_lock WHERE period_id = '${P}' AND status = 'OPEN'`) === 1,
    };
  }],
  ['period.reopen.close', (db) => {
    const id = fileReopen(db, P);
    return {
      action: 'period.reopen.close', target: `reopen_request:${id}`,
      req: { method: 'POST', url: `/entities/${E}/period/reopen-requests/${id}/close` },
      applied: (d) => n(d, `SELECT COUNT(*) AS n FROM reopen_request WHERE id = '${id}' AND status = 'WITHDRAWN'`) === 1,
    };
  }],
  ['exception.dispose', (db) => {
    seedReviewEvent(db, 'ev-d1');
    return {
      action: 'exception.dispose', target: 'exception:CLASSIFY_REVIEW:ev-d1',
      req: { method: 'POST', url: `/exceptions/${encodeURIComponent('CLASSIFY_REVIEW:ev-d1')}/disposition`, payload: { state: 'dismissed', reasonCode: 'RECLASSIFIED', reasonNote: 'n', periodId: P } },
      applied: (d) => n(d, "SELECT COUNT(*) AS n FROM exception_disposition WHERE event_id = 'ev-d1'") === 1,
    };
  }],
  ['recon.dispose', () => ({
    action: 'recon.dispose', target: 'recon:0xacmeTreasury|0x2::sui::SUI',
    req: { method: 'POST', url: BREAK('0xacmeTreasury|0x2::sui::SUI'), payload: { state: 'resolved', reasonCode: 'error', reasonNote: 'x', periodId: P } },
    applied: (d) => n(d, 'SELECT COUNT(*) AS n FROM recon_break_disposition') === 1,
  })],
  ['triage.accept', (db) => {
    seedReviewEvent(db, 'ev-a1');
    const id = seedProposal(db, 'ev-a1');
    return {
      action: 'triage.accept', target: `proposal:${id}`, req: { method: 'POST', url: `/triage/proposals/${id}/accept` },
      applied: (d) => n(d, `SELECT COUNT(*) AS n FROM triage_proposal WHERE id = ${id} AND status = 'accepted'`) === 1,
    };
  }],
  ['triage.reject', (db) => {
    seedReviewEvent(db, 'ev-r1');
    const id = seedProposal(db, 'ev-r1');
    return {
      action: 'triage.reject', target: `proposal:${id}`, req: { method: 'POST', url: `/triage/proposals/${id}/reject`, payload: { note: 'no' } },
      applied: (d) => n(d, `SELECT COUNT(*) AS n FROM triage_proposal WHERE id = ${id} AND status = 'rejected'`) === 1,
    };
  }],
  ['policy.patch', () => ({
    action: 'policy.patch', target: 'policy-set',
    req: { method: 'PATCH', url: '/policy/policy-set', payload: { entity: E, reason: 'r', changes: { accountingStandard: 'US_GAAP' } } },
    applied: (d) => n(d, 'SELECT COUNT(*) AS n FROM policy_sets') === 2,
  })],
  ['coa.put', () => ({
    action: 'coa.put', target: 'coa-mapping',
    req: {
      method: 'PUT', url: '/policy/coa-mapping',
      payload: { entity: E, reason: 'r', rules: DEMO_COA_RULES.map((r) => (r.eventType === 'GAS_FEE' && r.leg === 'NETWORK_FEE' ? { ...r, account: 'GasRebateIncome' } : r)) },
    },
    applied: (d) => n(d, 'SELECT COUNT(*) AS n FROM coa_mapping_sets') === 2,
  })],
];

let app: TestApp;
afterEach(async () => { await app.close(); });

const withHeaders = (o: InjectOptions, h: Record<string, unknown>): InjectOptions => ({ ...o, headers: { ...(o.headers ?? {}), ...h } as never });
const asDefault = (o: InjectOptions, h: Record<string, unknown> = {}) => withHeaders(o, { cookie: app.session.cookie, ...h });
async function prepare(o: InjectOptions, cookie = app.session.cookie) {
  const r = await app.rawInject(withHeaders(o, { cookie, 'x-action-prepare': '1' }));
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { nonce: string; statement: string; expiresAt: number };
}
type Creds = { nonce: unknown; signature: unknown; address: unknown };
const submit = (o: InjectOptions, c: Creds, cookie = app.session.cookie) =>
  app.rawInject(withHeaders(o, { cookie, 'x-action-nonce': c.nonce, 'x-action-signature': c.signature, 'x-action-address': c.address }));
async function good(o: InjectOptions) {
  const p = await prepare(o);
  return { p, creds: { nonce: p.nonce, signature: await app.session.signer.sign(p.statement), address: app.session.signer.address } };
}

/**
 * The invariant every outcome must satisfy: no 5xx; a refusal changed nothing (not even consuming the nonce);
 * an acceptance applied the case's action exactly once and left exactly one signature row.
 */
function expectConsistent(c: Case, r: LightMyRequestResponse, worldBefore: string, nonce?: string): void {
  expect(r.statusCode, r.body).toBeLessThan(500);
  if (r.statusCode < 300) {
    expect(c.applied(app._db)).toBe(true);
    expect(sigRows(app._db)).toBe(1);
  } else {
    expect(world(app._db)).toBe(worldBefore);
    if (nonce !== undefined) expect(consumedAt(app._db, nonce)).toBeNull();
  }
}

describe.each(cases)('monkey: hostile header values on %s', (_name, make) => {
  let c: Case;
  beforeEach(async () => { app = await mkApp(); c = make(app._db); await c.setup?.(app); });

  it('duplicated or array-valued x-action-* headers: refused or applied exactly once, never 5xx, nothing half-done; the real approval still works after', async () => {
    const { p, creds } = await good(c.req);
    const w = world(app._db);
    const s = creds.signature as string; const a = creds.address as string;
    const variants: Creds[] = [
      { ...creds, nonce: `${p.nonce}, ${p.nonce}` }, { ...creds, nonce: `${p.nonce},${p.nonce}` }, { ...creds, nonce: `${p.nonce}, deadbeef` },
      { ...creds, signature: `${s}, ${s}` }, { ...creds, address: `${a}, ${a}` },
      { nonce: [p.nonce, p.nonce], signature: [s, s], address: [a, a] },
      { ...creds, nonce: [p.nonce, 'x'] }, { ...creds, signature: [s, 'x'] }, { ...creds, address: [a, 'x'] },
    ];
    for (const v of variants) {
      const r = await submit(c.req, v);
      expect(r.statusCode, JSON.stringify(v)).toBeLessThan(500);
      expect(r.statusCode, `duplicated headers must not be accepted: ${JSON.stringify(v).slice(0, 80)}`).toBeGreaterThanOrEqual(400);
      expect(world(app._db)).toBe(w);
      expect(consumedAt(app._db, p.nonce)).toBeNull();
    }
    const ok = await submit(c.req, creds);
    expect(ok.statusCode, ok.body).toBeLessThan(300);
    expect(c.applied(app._db)).toBe(true);
    expect(sigRows(app._db)).toBe(1);
  });

  it('25 identical correctly signed requests at once: exactly one 2xx, the action applied once, exactly one action_signature row, no 5xx', async () => {
    const { p, creds } = await good(c.req);
    const rs = await Promise.all(Array.from({ length: 25 }, () => submit(c.req, creds)));
    expect(rs.filter((r) => r.statusCode >= 500).map((r) => r.body)).toEqual([]);
    expect(rs.filter((r) => r.statusCode < 300)).toHaveLength(1);
    expect(c.applied(app._db)).toBe(true);
    expect(sigRows(app._db)).toBe(1);
    expect(consumedAt(app._db, p.nonce)).not.toBeNull();
  });

  it('prepare in one request, then the same request sent with a nonce prepared one millisecond earlier or later: each nonce signs only its own statement', async () => {
    const first = await prepare(c.req);
    app._auth.advance(1);
    const second = await prepare(c.req);
    expect(first.nonce).not.toBe(second.nonce);
    expect(first.statement).not.toBe(second.statement);
    const w = world(app._db);
    // signature over the second statement presented with the first nonce: the server rebuilds the statement from the challenge
    const r = await submit(c.req, { nonce: first.nonce, signature: await app.session.signer.sign(second.statement), address: app.session.signer.address });
    expect(r.statusCode).toBe(401);
    expect(code(r)).toBe('INVALID_SIGNATURE');
    expect(world(app._db)).toBe(w);
  });
});

describe('monkey: nonce, signature and address values', () => {
  let c: Case;
  beforeEach(async () => { app = await mkApp(); c = cases[0]![1](app._db); });
  const hex = 'a'.repeat(64);
  const mutate: Array<[string, (g: { p: { nonce: string; statement: string }; creds: Creds }) => Promise<Creds> | Creds]> = [
    ['nonce 1 MB', (g) => ({ ...g.creds, nonce: 'n'.repeat(1_000_000) })],
    ['nonce unicode', (g) => ({ ...g.creds, nonce: '🙂日本語' })],
    ['nonce NUL', (g) => ({ ...g.creds, nonce: `${g.p.nonce}\u0000` })],
    ['nonce with SQL', (g) => ({ ...g.creds, nonce: "' OR '1'='1" })],
    ['nonce upper-cased', (g) => ({ ...g.creds, nonce: g.p.nonce.toUpperCase() })],
    ['nonce padded', (g) => ({ ...g.creds, nonce: ` ${g.p.nonce} ` })],
    ['nonce unknown', (g) => ({ ...g.creds, nonce: 'f'.repeat(32) })],
    ['signature not base64', (g) => ({ ...g.creds, signature: '!!! not base64 !!!' })],
    ['signature truncated', (g) => ({ ...g.creds, signature: (g.creds.signature as string).slice(0, 12) })],
    ['signature truncated to one char', (g) => ({ ...g.creds, signature: 'A' })],
    ['signature 1 MB', (g) => ({ ...g.creds, signature: 'A'.repeat(1_000_000) })],
    ['signature wrong-length ed25519 body', (g) => ({ ...g.creds, signature: Buffer.concat([Buffer.from([0]), Buffer.alloc(200, 7)]).toString('base64') })],
    ['signature of another statement', async (g) => ({ ...g.creds, signature: await app.session.signer.sign(`${g.p.statement}\n`) })],
    ['signature of another key over the right statement', async (g) => ({ ...g.creds, signature: await makeTestSigner().sign(g.p.statement) })],
    ['address not hex', (g) => ({ ...g.creds, address: '0xnothex' })],
    ['address 0x only', (g) => ({ ...g.creds, address: '0x' })],
    ['address short', (g) => ({ ...g.creds, address: '0x1' })],
    ['address over-long', (g) => ({ ...g.creds, address: `0x${hex}a` })],
    ['address 1 MB', (g) => ({ ...g.creds, address: `0x${'a'.repeat(1_000_000)}` })],
    ['address unicode', (g) => ({ ...g.creds, address: '0x１２３' })],
    ['address with SQL', (g) => ({ ...g.creds, address: "0x1' OR '1'='1" })],
  ];
  it.each(mutate)('%s: refused (4xx), nothing changed, the nonce stays usable and the real approval then applies once', async (_name, f) => {
    const g = await good(c.req);
    const w = world(app._db);
    const r = await submit(c.req, await f(g));
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(r.statusCode).toBeLessThan(500);
    expect(world(app._db)).toBe(w);
    expect(consumedAt(app._db, g.p.nonce)).toBeNull();
    const ok = await submit(c.req, g.creds);
    expect(ok.statusCode, ok.body).toBeLessThan(300);
    expect(c.applied(app._db)).toBe(true);
    expect(sigRows(app._db)).toBe(1);
  });

  it("another account's bound address, a revoked address and an address bound to nobody are all refused 403 and change nothing", async () => {
    const other = await loginAs(app, { email: 'other@x.test' });
    const g = await good(c.req);
    const w = world(app._db);
    for (const signer of [other.signer, makeTestSigner()]) {
      const r = await submit(c.req, { nonce: g.p.nonce, signature: await signer.sign(g.p.statement), address: signer.address });
      expect(r.statusCode).toBe(403);
      expect(code(r)).toBe('CREDENTIAL_NOT_BOUND');
    }
    expect(world(app._db)).toBe(w);
    expect(consumedAt(app._db, g.p.nonce)).toBeNull();
  });
});

describe('monkey: nonces used across accounts, companies, actions and targets', () => {
  beforeEach(async () => { app = await mkApp(); });

  it("another account's nonce (both are members of the company): refused 400, nothing applied, and the owner can still use it", async () => {
    const c = cases[0]![1](app._db);
    const other = await loginAs(app, { email: 'other@x.test' });
    addMember(app._db, E, other.accountId, Date.now());
    const g = await good(c.req);
    const w = world(app._db);
    const r = await submit(c.req, { nonce: g.p.nonce, signature: await other.signer.sign(g.p.statement), address: other.signer.address }, other.cookie);
    expect(r.statusCode).toBe(400);
    expect(code(r)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect(world(app._db)).toBe(w);
    expect((await submit(c.req, g.creds)).statusCode).toBeLessThan(300);
    expect(sigRows(app._db)).toBe(1);
  });

  it("another company's nonce: a policy approval prepared for company 2 cannot be used on company 1, and cannot be replayed on company 2 under a different body", async () => {
    const c = cases.find(([k]) => k === 'policy.patch')![1](app._db);
    const created = await app.rawInject({ method: 'POST', url: '/entities', headers: { cookie: app.session.cookie }, payload: { displayName: 'Second' } });
    const e2 = (created.json() as { entity: { id: string } }).entity.id;
    const forSecond: InjectOptions = { ...c.req, payload: { entity: e2, reason: 'r', changes: { accountingStandard: 'US_GAAP' } } };
    const g = await good(forSecond);
    expect(g.p.statement).toContain(`entity: ${e2}`);
    const w = world(app._db);
    const r = await submit(c.req, g.creds);   // same account, same signature, but the request names company 1
    expect(r.statusCode).toBe(400);
    expect(code(r)).toBe('ACTION_CHALLENGE_MISMATCH');
    const r2 = await submit({ ...forSecond, payload: { entity: e2, reason: 'r', changes: { accountingStandard: 'IFRS' } } }, g.creds);
    expect(r2.statusCode).toBe(400);
    expect(world(app._db)).toBe(w);
    expect(sigRows(app._db)).toBe(0);
  });

  it("a member of company 2 only cannot prepare or submit anything on company 1, with a nonce of their own or of someone else's", async () => {
    const c = cases.find(([k]) => k === 'policy.patch')![1](app._db);
    const outsider = await loginAs(app, { email: 'outsider@x.test' });
    const g = await good(c.req);
    const w = world(app._db);
    const chBefore = n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge');
    const prep = await app.rawInject(withHeaders(c.req, { cookie: outsider.cookie, 'x-action-prepare': '1' }));
    expect(prep.statusCode).toBe(404);
    const r = await submit(c.req, { nonce: g.p.nonce, signature: await outsider.signer.sign(g.p.statement), address: outsider.signer.address }, outsider.cookie);
    expect(r.statusCode).toBe(404);
    expect(world(app._db)).toBe(w);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge')).toBe(chBefore);
  });

  it('a nonce prepared for accept cannot approve reject of the same proposal (same target, other action), even with a valid signature over the submitted action', async () => {
    seedReviewEvent(app._db, 'ev-x');
    const id = seedProposal(app._db, 'ev-x');
    const accept: InjectOptions = { method: 'POST', url: `/triage/proposals/${id}/accept` };
    const reject: InjectOptions = { method: 'POST', url: `/triage/proposals/${id}/reject` };
    const g = await good(accept);
    const w = world(app._db);
    const r = await submit(reject, g.creds);
    expect(r.statusCode).toBe(400);
    expect(code(r)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect(world(app._db)).toBe(w);
    expect(consumedAt(app._db, g.p.nonce)).toBeNull();
  });

  it('a nonce prepared for lock cannot sign a reopen request for the same period with the same body', async () => {
    lockPeriod(app._db, { entityId: E, periodId: P, lightsSnapshot: '[]', lockedBy: 'seed', now: Date.UTC(2026, 7, 1) });
    const body = { periodId: P, restatementReason: 'fix', reasonCode: 'ERROR_CORRECTION' };
    const lock: InjectOptions = { method: 'POST', url: `/entities/${E}/period/lock`, payload: body };
    const reopen: InjectOptions = { method: 'POST', url: `/entities/${E}/period/reopen-requests`, payload: body };
    const g = await good(lock);
    const w = world(app._db);
    const r = await submit(reopen, g.creds);
    expect(r.statusCode).toBe(400);
    expect(code(r)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect(world(app._db)).toBe(w);
    expect(n(app._db, `SELECT COUNT(*) AS n FROM period_lock WHERE period_id = '${P}' AND status = 'LOCKED'`)).toBe(1);
  });

  it('a nonce prepared for event ev1 cannot approve event ev2, and a nonce of a login or bind challenge cannot approve anything', async () => {
    seedReviewEvent(app._db, 'ev1'); seedReviewEvent(app._db, 'ev2');
    const payload = { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'RECEIVABLE_SETTLEMENT' };
    const g = await good({ method: 'POST', url: '/reviews/ev1/decide', payload });
    const login = (await app.rawInject({ method: 'POST', url: '/auth/login-challenge' })).json() as { nonce: string; statement: string };
    const w = world(app._db);
    expect((await submit({ method: 'POST', url: '/reviews/ev2/decide', payload }, g.creds)).statusCode).toBe(400);
    const viaLogin = await submit({ method: 'POST', url: '/reviews/ev1/decide', payload }, { nonce: login.nonce, signature: await app.session.signer.sign(login.statement), address: app.session.signer.address });
    expect(viaLogin.statusCode).toBe(400);
    expect(world(app._db)).toBe(w);
    expect(n(app._db, "SELECT COUNT(*) AS n FROM events WHERE status = 'APPROVED'")).toBe(0);
  });
});

describe('monkey: the body that was signed is the body that runs', () => {
  const disposeUrl = () => `/exceptions/${encodeURIComponent('CLASSIFY_REVIEW:ev-d1')}/disposition`;
  const raw = (url: string, json: string): InjectOptions => ({ method: 'POST', url, payload: json, headers: JSON_CT });
  beforeEach(async () => { app = await mkApp(); seedReviewEvent(app._db, 'ev-d1'); });
  const applied = () => n(app._db, "SELECT COUNT(*) AS n FROM exception_disposition WHERE event_id = 'ev-d1'") === 1;
  const note = () => (app._db.prepare("SELECT reason_note AS n FROM exception_disposition WHERE event_id = 'ev-d1'").get() as { n: unknown } | undefined)?.n;
  const base = '{"state":"dismissed","periodId":"2026-06","reasonCode":"RECLASSIFIED","reasonNote":NOTE}';

  it('key order, whitespace and a trailing newline do not change the meaning: accepted, applied once, with the signed values', async () => {
    const p = await prepare(raw(disposeUrl(), base.replace('NOTE', '"n"')));
    const sent = raw(disposeUrl(), '\n {  "reasonNote" : "n",\t"periodId":"2026-06","reasonCode":"RECLASSIFIED" , "state":"dismissed"}\n\n');
    const r = await submit(sent, { nonce: p.nonce, signature: await app.session.signer.sign(p.statement), address: app.session.signer.address });
    expect(r.statusCode, r.body).toBeLessThan(300);
    expect(note()).toBe('n');
    expect(sigRows(app._db)).toBe(1);
  });

  const N = '{"state":"dismissed","periodId":"2026-06","reasonCode":"RECLASSIFIED","reasonNote":"n"}';
  it.each([
    ['an extra ignored field', N, '{"state":"dismissed","periodId":"2026-06","reasonCode":"RECLASSIFIED","reasonNote":"n","zz":1}'],
    ['the digits as a string where a number was signed', base.replace('NOTE', '7'), base.replace('NOTE', '"7"')],
    ['a number where the same digits as a string were signed', base.replace('NOTE', '"7"'), base.replace('NOTE', '7')],
    ['a different note', N, '{"state":"dismissed","periodId":"2026-06","reasonCode":"RECLASSIFIED","reasonNote":"m"}'],
    ['the note removed', N, '{"state":"dismissed","periodId":"2026-06","reasonCode":"RECLASSIFIED"}'],
    ['a different state', N, '{"state":"deferred","periodId":"2026-06","reasonCode":"RECLASSIFIED","reasonNote":"n"}'],
    ['a zero-width character appended to the note', N, '{"state":"dismissed","periodId":"2026-06","reasonCode":"RECLASSIFIED","reasonNote":"n\u200b"}'],
  ])('prepared for one body, submitted with %s: refused 400 ACTION_CHALLENGE_MISMATCH, nothing applied', async (_name, prepared, submitted) => {
    const p = await prepare(raw(disposeUrl(), prepared));
    const w = world(app._db);
    const r = await submit(raw(disposeUrl(), submitted), { nonce: p.nonce, signature: await app.session.signer.sign(p.statement), address: app.session.signer.address });
    expect(r.statusCode, r.body).toBe(400);
    expect(code(r)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect(world(app._db)).toBe(w);
    expect(applied()).toBe(false);
  });

  it('a duplicated JSON key is the same body to the parser (last value wins): what runs is the value that was signed', async () => {
    const p = await prepare(raw(disposeUrl(), N));
    const r = await submit(raw(disposeUrl(), '{"state":"deferred","state":"dismissed","periodId":"2026-06","reasonCode":"RECLASSIFIED","reasonNote":"n"}'),
      { nonce: p.nonce, signature: await app.session.signer.sign(p.statement), address: app.session.signer.address });
    expect(r.statusCode, r.body).toBeLessThan(500);
    if (r.statusCode < 300) expect((app._db.prepare("SELECT state FROM exception_disposition WHERE event_id = 'ev-d1'").get() as { state: string }).state).toBe('dismissed');
    else expect(applied()).toBe(false);
  });

  it('1e999 signed as null: the approval for "note: null" must never run a body whose note is the number 1e999', async () => {
    const p = await prepare(raw(disposeUrl(), base.replace('NOTE', 'null')));
    const w = world(app._db);
    const r = await submit(raw(disposeUrl(), base.replace('NOTE', '1e999')), { nonce: p.nonce, signature: await app.session.signer.sign(p.statement), address: app.session.signer.address });
    expect(r.statusCode, r.body).toBeLessThan(500);
    expect(r.statusCode, 'a body that is not what was signed must be refused').toBeGreaterThanOrEqual(400);
    expect(world(app._db)).toBe(w);
    expect(applied()).toBe(false);
    expect(sigRows(app._db)).toBe(0);
  });

  it('1e999 and -1e999 anywhere in a signed body are refused up front (a number that JSON cannot carry has no stable hash), never applied', async () => {
    for (const value of ['1e999', '-1e999', '[1e999]', '{"a":1e999}']) {
      const body = base.replace('NOTE', value);
      const w = world(app._db);
      const prep = await app.rawInject(asDefault(raw(disposeUrl(), body), { 'x-action-prepare': '1' }));
      expect(prep.statusCode, `${value}: ${prep.body}`).toBeGreaterThanOrEqual(400);
      expect(prep.statusCode).toBeLessThan(500);
      expect(world(app._db)).toBe(w);
    }
    expect(n(app._db, "SELECT COUNT(*) AS n FROM auth_challenge WHERE purpose = 'action'")).toBe(0);
  });

  it('-0 signed as 0: whatever the server decides, it never 5xx, and it either refuses with no change or applies once', async () => {
    const mk = (v: string) => raw(disposeUrl(), base.replace('NOTE', v));
    const p = await prepare(mk('0'));
    const w = world(app._db);
    const r = await submit(mk('-0'), { nonce: p.nonce, signature: await app.session.signer.sign(p.statement), address: app.session.signer.address });
    expect(r.statusCode, r.body).toBeLessThan(500);
    if (r.statusCode < 300) expect(sigRows(app._db)).toBe(1); else { expect(world(app._db)).toBe(w); expect(sigRows(app._db)).toBe(0); }
  });

  it.each([
    ['text/plain string', 'text/plain', 'hello'],
    ['text/plain that looks like JSON', 'text/plain', '{"state":"dismissed","periodId":"2026-06","reasonCode":"RECLASSIFIED"}'],
    ['JSON array', 'application/json', '[{"state":"dismissed","periodId":"2026-06","reasonCode":"RECLASSIFIED"}]'],
    ['JSON bare string', 'application/json', '"resolved"'],
    ['JSON bare number', 'application/json', '5'],
    ['JSON null', 'application/json', 'null'],
    ['JSON true', 'application/json', 'true'],
    ['empty text/plain', 'text/plain', ''],
  ])('%s body on a signed route: no 5xx; refused with nothing changed, or applied once', async (_name, contentType, body) => {
    const req: InjectOptions = { method: 'POST', url: disposeUrl(), payload: body, headers: { 'content-type': contentType } };
    const w0 = world(app._db);
    const prep = await app.rawInject(asDefault(req, { 'x-action-prepare': '1' }));
    expect(prep.statusCode, prep.body).toBeLessThan(500);
    if (prep.statusCode !== 200) { expect(world(app._db)).toBe(w0); return; }
    const p = prep.json() as { nonce: string; statement: string };
    const r = await submit(req, { nonce: p.nonce, signature: await app.session.signer.sign(p.statement), address: app.session.signer.address });
    expect(r.statusCode, r.body).toBeLessThan(500);
    if (r.statusCode < 300) expect(sigRows(app._db)).toBe(1); else { expect(world(app._db)).toBe(w0); expect(sigRows(app._db)).toBe(0); }
    // the body that was signed is the body that runs: switching the content type or text after prepare is refused
    const p2 = await prepare(req);
    const other = await submit({ ...req, payload: `${body}x` }, { nonce: p2.nonce, signature: await app.session.signer.sign(p2.statement), address: app.session.signer.address });
    expect(other.statusCode).toBeLessThan(500);
    expect(other.statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe('monkey: a body too deep or too big to hash', () => {
  beforeEach(async () => { app = await mkApp(); seedReviewEvent(app._db, 'ev1'); });
  it.each([
    ['100k nested arrays', `${'['.repeat(100_000)}${']'.repeat(100_000)}`],
    ['50k nested objects', `${'{"a":'.repeat(50_000)}1${'}'.repeat(50_000)}`],
    ['nested 400 deep (legal JSON, just silly)', `${'['.repeat(400)}${']'.repeat(400)}`],
    ['a 900 KB array of numbers', `[${Array.from({ length: 200_000 }, (_v, i) => i).join(',')}]`],
    ['100k keys', `{${Array.from({ length: 50_000 }, (_v, i) => `"k${i}":${i}`).join(',')}}`],
  ])('%s on a signed route: no 5xx, no challenge for a refused prepare, nothing applied', async (_name, body) => {
    const req: InjectOptions = { method: 'POST', url: '/reviews/ev1/decide', payload: body, headers: JSON_CT };
    const w = world(app._db);
    const prep = await app.rawInject(asDefault(req, { 'x-action-prepare': '1' }));
    expect(prep.statusCode, prep.body.slice(0, 200)).toBeLessThan(500);
    if (prep.statusCode === 200) {
      const p = prep.json() as { nonce: string; statement: string };
      const r = await submit(req, { nonce: p.nonce, signature: await app.session.signer.sign(p.statement), address: app.session.signer.address });
      expect(r.statusCode, r.body.slice(0, 200)).toBeLessThan(500);
      expect(r.statusCode).toBeGreaterThanOrEqual(400);   // none of these bodies is a valid decision
    }
    expect(world(app._db)).toBe(w);
    expect(n(app._db, "SELECT COUNT(*) AS n FROM events WHERE status = 'APPROVED'")).toBe(0);
  });
});

describe('monkey: type confusion in every field of every signed body', () => {
  // Each field of each signed body is replaced by values of the wrong type or size, through the whole signed flow.
  const hostile = ['null', 'true', 'false', '0', '-0', '5', '5.5', '""', '" "', '[]', '{}', '[1]', '{"a":1}', '"\\u0000"', `"${'x'.repeat(100_000)}"`, '"🙂"', '"__proto__"'];
  describe.each(cases.filter(([k]) => k !== 'period.lock'))('%s', (_n, make) => {
    let c: Case;
    beforeEach(async () => { app = await mkApp(); c = make(app._db); });
    it('never 5xx; a refusal changes nothing; an acceptance leaves one signature row', async () => {
      const body = c.req.payload;
      if (body === undefined || typeof body !== 'object') return;
      const failures: string[] = [];
      for (const key of Object.keys(body as object)) {
        for (const v of hostile) {
          const text = JSON.stringify(body).replace(new RegExp(`"${key}":(?:"(?:[^"\\\\]|\\\\.)*"|\\[.*?\\]|\\{.*?\\}|[^,}]+)`), `"${key}":${v}`);
          const req: InjectOptions = { ...c.req, payload: text, headers: JSON_CT };
          // each attempt runs inside an outer transaction that is rolled back, so every value meets the same untouched world
          app._db.exec('BEGIN');
          try {
            const w = world(app._db); const rows = sigRows(app._db);
            const prep = await app.rawInject(asDefault(req, { 'x-action-prepare': '1' }));
            if (prep.statusCode !== 200) { if (prep.statusCode >= 500) failures.push(`prepare ${key}=${v.slice(0, 20)}: ${prep.statusCode}`); continue; }
            const p = prep.json() as { nonce: string; statement: string };
            const r = await submit(req, { nonce: p.nonce, signature: await app.session.signer.sign(p.statement), address: app.session.signer.address });
            if (r.statusCode >= 500) failures.push(`${key}=${v.slice(0, 20)}: ${r.statusCode} ${r.body.slice(0, 80)}`);
            else if (r.statusCode >= 300 && (world(app._db) !== w || sigRows(app._db) !== rows)) failures.push(`${key}=${v.slice(0, 20)}: refused ${r.statusCode} but changed rows`);
            else if (r.statusCode < 300 && sigRows(app._db) !== rows + 1) failures.push(`${key}=${v.slice(0, 20)}: accepted but ${sigRows(app._db) - rows} signature rows`);
          } finally { app._db.exec('ROLLBACK'); }
        }
      }
      expect(failures).toEqual([]);
    });
  });
});

describe('monkey: period lock / reopen request name one period; the statement and the handler must agree', () => {
  /** Periods whose lock status differs between two snapshots. */
  const statuses = (db: Db, entity: string) => Object.fromEntries((db.prepare('SELECT period_id AS p, status AS s FROM period_lock WHERE entity_id = ?').all(entity) as { p: string; s: string }[]).map((r) => [r.p, r.s]));
  const changed = (a: Record<string, string>, b: Record<string, string>) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
  const hostile: Array<[string, string]> = [
    ['5', '5'], ['0', '0'], ['-0', '-0'], ['empty string', '""'], ['space', '" "'], ['true', 'true'], ['false', 'false'], ['empty array', '[]'], ['array of the period', `["${P}"]`],
    ['empty object', '{}'], ['1e999', '1e999'], ['null', 'null'], ['very long', `"${'p'.repeat(100_000)}"`], ['unicode', '"2026-06🙂"'], ['NUL', '"2026-06\\u0000"'], ['sql', `"${P}' OR '1'='1"`],
  ];
  let e2: string;
  beforeEach(async () => {
    app = await mkApp();
    const created = await app.rawInject({ method: 'POST', url: '/entities', headers: { cookie: app.session.cookie }, payload: { displayName: 'Periods' } });
    e2 = (created.json() as { entity: { id: string } }).entity.id;
    withPeriods(app._db, e2);
  });

  async function signedSend(req: InjectOptions) {
    const prep = await app.rawInject(asDefault(req, { 'x-action-prepare': '1' }));
    if (prep.statusCode !== 200) return { prep, res: null as LightMyRequestResponse | null };
    const p = prep.json() as { nonce: string; statement: string };
    const res = await submit(req, { nonce: p.nonce, signature: await app.session.signer.sign(p.statement), address: app.session.signer.address });
    return { prep, res };
  }

  it.each(hostile)('reopen request with periodId %s: no 5xx; only the period the signed statement names may be asked for, and a refusal changes nothing', async (_name, value) => {
    // locked rows for every period a hostile value could be coerced into
    for (const periodId of [P, '5', '0', '', ' ', 'true', 'false', 'Infinity', 'inf', '1e999', '[]', '{}', '[object Object]']) {
      // raw: lockPeriod itself refuses an id that is not one of the company's months
      app._db.prepare("INSERT INTO period_lock (entity_id, period_id, status, locked_at, locked_by, lights_snapshot) VALUES (?, ?, 'LOCKED', 1, 'seed', '[]')").run(e2, periodId);
    }
    const before = statuses(app._db, e2); const w = world(app._db);
    const req: InjectOptions = {
      method: 'POST', url: `/entities/${e2}/period/reopen-requests`, headers: JSON_CT,
      payload: `{"periodId":${value},"restatementReason":"fix","reasonCode":"ERROR_CORRECTION"}`,
    };
    const { prep, res } = await signedSend(req);
    expect(prep.statusCode, prep.body).toBeLessThan(500);
    if (res === null) { expect(world(app._db)).toBe(w); return; }
    expect(res.statusCode, res.body).toBeLessThan(500);
    const after = statuses(app._db, e2);
    if (res.statusCode >= 300) { expect(world(app._db)).toBe(w); expect(sigRows(app._db)).toBe(0); return; }
    // a request does not move the period: what must agree with the signed statement is the period it was filed for
    const signed = (app._db.prepare('SELECT target FROM action_signature').get() as { target: string }).target;
    expect(changed(before, after)).toEqual([]);
    const filed = app._db.prepare('SELECT period_id AS p FROM reopen_request').all() as { p: string }[];
    expect(filed.map((r) => `period:${r.p}`)).toEqual([signed]);
  });

  it.each(hostile)('lock with periodId %s: no 5xx and a refusal changes nothing (the period is not closeable, so a lock must not appear)', async (_name, value) => {
    const w = world(app._db);
    const req: InjectOptions = { method: 'POST', url: `/entities/${e2}/period/lock`, headers: JSON_CT, payload: `{"periodId":${value}}` };
    const { prep, res } = await signedSend(req);
    expect(prep.statusCode, prep.body).toBeLessThan(500);
    if (res === null) { expect(world(app._db)).toBe(w); return; }
    expect(res.statusCode, res.body).toBeLessThan(500);
    if (res.statusCode >= 300) { expect(world(app._db)).toBe(w); expect(sigRows(app._db)).toBe(0); return; }
    const signed = (app._db.prepare('SELECT target FROM action_signature').get() as { target: string }).target;
    expect(Object.keys(statuses(app._db, e2))).toEqual([signed.replace(/^period:/, '')]);
  });

  it('lock of the real, closeable period with periodId given in its normal form still works once and signs period:<id> (the guard is not a blanket refusal)', async () => {
    const c = cases[1]![1](app._db);
    await c.setup!(app);
    const r = await app.inject(c.req);
    expect(r.statusCode, r.body).toBe(200);
    expect(c.applied(app._db)).toBe(true);
    expect((app._db.prepare('SELECT target FROM action_signature').get() as { target: string }).target).toBe(`period:${P}`);
  });

  // REVERSED by the reopen separation-of-duties design (§6): the removed one-call route fell back to the default period;
  // a reopen request must name its period, so an omitted one is refused before anything is signed or changed.
  it('reopen request with no periodId is refused: nothing defaults, nothing is signed, nothing changes', async () => {
    lockPeriod(app._db, { entityId: e2, periodId: P, lightsSnapshot: '[]', lockedBy: 'seed', now: Date.UTC(2026, 7, 1) });
    const w = world(app._db); const ch = n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge');
    const r = await app.inject({ method: 'POST', url: `/entities/${e2}/period/reopen-requests`, payload: { restatementReason: 'fix', reasonCode: 'ERROR_CORRECTION' } });
    expect(r.statusCode, r.body).toBe(400);
    expect(code(r)).toBe('PERIOD_ID_REQUIRED');
    expect(world(app._db)).toBe(w);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge')).toBe(ch);
    expect(statuses(app._db, e2)).toEqual({ [P]: 'LOCKED' });
  });
});

describe('monkey: time, storms and changed circumstances', () => {
  let c: Case;
  beforeEach(async () => { app = await mkApp(); c = cases[0]![1](app._db); });

  it('a prepare storm (1000 prepares, no submit) leaves the action unapplied and one normal approval then works exactly once', async () => {
    const w = world(app._db);
    for (let i = 0; i < 10; i++) {
      const rs = await Promise.all(Array.from({ length: 100 }, () => app.rawInject(asDefault(c.req, { 'x-action-prepare': '1' }))));
      expect(rs.every((r) => r.statusCode === 200)).toBe(true);
    }
    expect(n(app._db, "SELECT COUNT(*) AS n FROM auth_challenge WHERE purpose = 'action' AND consumed_at IS NULL")).toBe(1000);
    expect(world(app._db)).toBe(w);
    const r = await app.inject(c.req);
    expect(r.statusCode, r.body).toBeLessThan(300);
    expect(c.applied(app._db)).toBe(true);
    expect(sigRows(app._db)).toBe(1);
  });

  it('expiry at the exact millisecond: usable at expiresAt - 1, refused (400) at expiresAt; the refusal leaves the nonce unconsumed and nothing applied', async () => {
    const g1 = await good(c.req);
    expect(g1.p.expiresAt - app._auth.now()).toBe(ACTION_CHALLENGE_TTL_MS);
    app._auth.setNow(g1.p.expiresAt);
    const w = world(app._db);
    const late = await submit(c.req, g1.creds);
    expect(late.statusCode).toBe(400);
    expect(code(late)).toBe('ACTION_CHALLENGE_MISMATCH');
    expect(world(app._db)).toBe(w);
    expect(consumedAt(app._db, g1.p.nonce)).toBeNull();
    app._auth.setNow(g1.p.expiresAt + 1);
    expect((await submit(c.req, g1.creds)).statusCode).toBe(400);
    app._auth.setNow(g1.p.expiresAt - 1);
    const onTime = await submit(c.req, g1.creds);
    expect(onTime.statusCode, onTime.body).toBeLessThan(300);
    expect(c.applied(app._db)).toBe(true);
    expect(sigRows(app._db)).toBe(1);
  });

  it('the clock moved backwards between prepare and submit: still one valid approval, no 5xx, applied once', async () => {
    const g = await good(c.req);
    app._auth.advance(-60_000);
    const r = await submit(c.req, g.creds);
    expect(r.statusCode, r.body).toBeLessThan(500);
    expect(sigRows(app._db)).toBe(r.statusCode < 300 ? 1 : 0);
  });

  it('a credential revoked between prepare and submit: 403, nothing applied, nonce unconsumed; binding it back makes the SAME nonce work once', async () => {
    const g = await good(c.req);
    const addr = app.session.signer.address;
    expect((await app.rawInject({ method: 'DELETE', url: `/auth/credentials/${addr}`, headers: { cookie: app.session.cookie } })).statusCode).toBe(204);
    const w = world(app._db);
    const r = await submit(c.req, g.creds);
    expect(r.statusCode).toBe(403);
    expect(code(r)).toBe('CREDENTIAL_NOT_BOUND');
    expect(world(app._db)).toBe(w);
    expect(consumedAt(app._db, g.p.nonce)).toBeNull();
    app._db.prepare('INSERT INTO credential (address, account_id, kind, added_at, revoked_at) VALUES (?, ?, ?, ?, NULL)').run(addr, app.session.accountId, 'wallet', new Date(0).toISOString());
    expect((await submit(c.req, g.creds)).statusCode).toBeLessThan(300);
    expect(sigRows(app._db)).toBe(1);
  });

  it('the member removed between prepare and submit: 404 (the company is gone to them), nothing applied; a removed member also cannot prepare', async () => {
    const other = await loginAs(app, { email: 'keeper@x.test' });
    addMember(app._db, E, other.accountId, Date.now());
    const g = await good(c.req);
    const removed = await app.rawInject({ method: 'DELETE', url: `/entities/${E}/members/${app.session.accountId}`, headers: { cookie: other.cookie } });
    expect(removed.statusCode).toBe(204);
    const w = world(app._db);
    const r = await submit(c.req, g.creds);
    expect(r.statusCode).toBe(404);
    expect(world(app._db)).toBe(w);
    const prep = await app.rawInject(asDefault(c.req, { 'x-action-prepare': '1' }));
    expect(prep.statusCode).toBe(404);
    expect(c.applied(app._db)).toBe(false);
    expect(sigRows(app._db)).toBe(0);
  });

  it('the session logged out between prepare and submit: 401, nothing applied', async () => {
    const g = await good(c.req);
    expect((await app.rawInject({ method: 'POST', url: '/auth/logout', headers: { cookie: app.session.cookie } })).statusCode).toBe(204);
    const w = world(app._db);
    const r = await submit(c.req, g.creds);
    expect(r.statusCode).toBe(401);
    expect(world(app._db)).toBe(w);
    expect(sigRows(app._db)).toBe(0);
  });

  it('the verifier going down for a moment: 503 and nothing consumed; once it is back the same nonce works once', async () => {
    const g = await good(c.req);
    app._auth.failSignatureVerification(true);
    const w = world(app._db);
    expect((await submit(c.req, g.creds)).statusCode).toBe(503);
    expect(world(app._db)).toBe(w);
    expect(consumedAt(app._db, g.p.nonce)).toBeNull();
    app._auth.failSignatureVerification(false);
    expect((await submit(c.req, g.creds)).statusCode).toBeLessThan(300);
    expect(sigRows(app._db)).toBe(1);
  });

  it('25 different nonces, each correctly signed, for the same decision, all at once: every approval is its own row, no 5xx, and the decision stays applied', async () => {
    const gs = await Promise.all(Array.from({ length: 25 }, () => good(c.req)));
    const rs = await Promise.all(gs.map((g) => submit(c.req, g.creds)));
    expect(rs.filter((r) => r.statusCode >= 500)).toEqual([]);
    expect(c.applied(app._db)).toBe(true);
    expect(sigRows(app._db)).toBe(rs.filter((r) => r.statusCode < 300).length);
    expect(sigRows(app._db)).toBeGreaterThanOrEqual(1);
  });
});
