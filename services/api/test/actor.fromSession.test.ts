/**
 * WHY: every audit "who did this" column used to be a hard-coded constant or a value taken from the request
 * body, so anyone could record an action under any name. The audit trail is only evidence if the actor is the
 * authenticated session account. Each row fires one request that carries a forged actor ('mallory' in every
 * actor-like body field) and then dumps the rows the action wrote.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'node:module';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import type { SuiGrpcClient } from '@mysten/sui/grpc';
import { openDb, type Db } from '../src/store/db.js';
import { seed } from '../src/store/seed.js';
import { loadConfig } from '../src/config.js';
import { OffMemory } from '../src/triage/memory/offMemory.js';
import { insertPricePoint } from '../src/store/pricePointStore.js';
import { insertProposal } from '../src/store/proposalStore.js';
import { DEMO_COA_RULES } from '../src/http/policyConstants.js';
import { encodeOwnershipMessage } from '../src/onboarding/message.js';
import { addMember } from '../src/store/tenancyStore.js';
import type { FixtureBundle } from '../src/deps/ingestion.js';
import type { TestApp } from './helpers/app.js';
import { buildSessionApp, signedInject, stubClassifyClient } from './helpers/app.js';
import { loginAs } from './helpers/auth.js';
import { registerAcmeFixtureAssets } from './helpers/registerTestAsset.js';
import { makeRevaluationGreen } from './helpers/revaluation.js';
import { upsertReconDisposition } from '../src/store/reconBreakStore.js';

const require = createRequire(import.meta.url);
const fixture = require('../src/fixtures/acme-pilot-001.events.json') as unknown;

const E = 'acme:pilot-001';
const P = '2026-06';
const ME = 'test@example.com';
const COIN = '0xabc::foo::FOO';

const cfg = loadConfig({
  SUI_NETWORK: 'testnet', SUI_GRPC_URL: 'https://grpc', ANCHOR_PACKAGE_ID: '0xpkg',
  ANCHOR_ORIGINAL_PACKAGE_ID: '0xpkg', ENTITY_ID: E,
  ENTITY_CHAIN_ID: '0xchain', ENTITY_CAP_ID: '0xcap',
  GEMINI_API_KEY: 'k', AI_MODEL_CLASSIFY: 'm1', AI_MODEL_COPILOT: 'm2',
  AI_CONFIDENCE_THRESHOLD: '0.85', PORT: '8787', DB_PATH: ':memory:',
  EXPLORER_BASE: 'https://suiscan.xyz/testnet',
});

// chain says FOO has 6 decimals, so the asset registers without any manual (client) input
const grpc = {
  stateService: {
    getCoinInfo: async () => ({ response: { metadata: { decimals: 6, symbol: 'FOO', name: 'Foo', id: '0x1', metadataCapState: 3 } } }),
  },
} as unknown as SuiGrpcClient;

async function mkApp(): Promise<TestApp> {
  const db = openDb(':memory:');
  seed(db, { entityId: E, originalPackageId: '0xpkg' }, fixture as FixtureBundle);
  for (const asOf of ['2026-06-01', '2026-06-02']) {
    insertPricePoint(db, {
      entityId: E, coinType: '0x2::sui::SUI', asOf,
      priceMinor: '100', quoteCurrency: 'USD', principalMarket: 'manual', source: 'manual', level: 'LEVEL_2',
    });
  }
  registerAcmeFixtureAssets(db, E);
  const app = buildSessionApp({
    db, cfg, classifyClient: stubClassifyClient, copilotClient: stubClassifyClient,
    anchorAdapter: null as never,
    mutex: { run: (_k: string, fn: () => Promise<never>) => fn() },
    memory: new OffMemory(), grpc,
  });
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

function dump(db: Db, ...sql: string[]): { actors: unknown[]; all: string } {
  const rows = sql.flatMap((q) => db.prepare(q).all() as Record<string, unknown>[]);
  return { actors: rows.flatMap((r) => Object.values(r)), all: JSON.stringify(rows) };
}

// Forged identity in every actor-like body field a client ever sent (or might send).
const FORGED = {
  actor: 'mallory', decidedBy: 'mallory', lockedBy: 'mallory', requestedBy: 'mallory',
  approvedBy: 'mallory', initiatedBy: 'mallory', createdBy: 'mallory',
};

const post = (app: TestApp, url: string, payload: unknown) => app.inject({ method: 'POST', url, payload: payload as object });

describe('actor columns come from the session, never from the request body', () => {
  describe('entity with open period', () => {
    let app: TestApp;
    let acceptId: number; let rejectId: number;
    beforeAll(async () => {
      app = await mkApp();
      seedReviewEvent(app._db, 'ev-disp'); seedReviewEvent(app._db, 'ev-acc'); seedReviewEvent(app._db, 'ev-rej');
      acceptId = seedProposal(app._db, 'ev-acc'); rejectId = seedProposal(app._db, 'ev-rej');
    });

    it.each([
      ['asset register', () => post(app, `/entities/${E}/assets`, { coinType: COIN, ...FORGED }), 201,
        ['SELECT * FROM asset_registry WHERE coin_type LIKE \'%foo::FOO\'', 'SELECT * FROM asset_registry_log WHERE coin_type LIKE \'%foo::FOO\''],
        ['SELECT actor FROM asset_registry_log WHERE coin_type LIKE \'%foo::FOO\'']],
      ['asset correct', () => app.inject({ method: 'DELETE', url: `/entities/${E}/assets/${encodeURIComponent(COIN)}`, payload: FORGED }), 200,
        ['SELECT * FROM asset_registry_log WHERE outcome = \'corrected\''],
        ['SELECT actor FROM asset_registry_log WHERE outcome = \'corrected\'']],
      ['policy patch', () => app.inject({ method: 'PATCH', url: '/policy/policy-set', payload: { entity: E, reason: 'r', changes: { accountingStandard: 'US_GAAP' }, actor: 'mallory' } }), 200,
        ['SELECT * FROM policy_sets', 'SELECT * FROM change_log'],
        ['SELECT created_by FROM policy_sets WHERE version = 2', 'SELECT actor FROM change_log']],
      ['coa mapping', () => app.inject({ method: 'PUT', url: '/policy/coa-mapping', payload: { entity: E, reason: 'r', rules: DEMO_COA_RULES.map((r) => (r.eventType === 'GAS_FEE' && r.leg === 'NETWORK_FEE' ? { ...r, account: 'GasRebateIncome' } : r)), actor: 'mallory' } }), 200,
        ['SELECT * FROM coa_mapping_sets', 'SELECT * FROM policy_sets', 'SELECT * FROM change_log'],
        ['SELECT created_by FROM coa_mapping_sets WHERE version = 2', 'SELECT created_by FROM policy_sets WHERE version = 3']],
      ['exception disposition', () => post(app, `/exceptions/${encodeURIComponent('CLASSIFY_REVIEW:ev-disp')}/disposition`, { state: 'dismissed', reasonCode: 'RECLASSIFIED', periodId: P, ...FORGED }), 200,
        ['SELECT * FROM exception_disposition', 'SELECT * FROM exception_disposition_log'],
        ['SELECT decided_by FROM exception_disposition WHERE event_id = \'ev-disp\'', 'SELECT decided_by FROM exception_disposition_log WHERE event_id = \'ev-disp\'']],
      ['recon disposition', () => post(app, `/entities/${E}/recon-breaks/${encodeURIComponent('0xacmeTreasury|0x2::sui::SUI')}/disposition`, { state: 'resolved', reasonCode: 'error', reasonNote: 'x', periodId: P, ...FORGED }), 200,
        ['SELECT * FROM recon_break_disposition', 'SELECT * FROM recon_break_disposition_log'],
        ['SELECT decided_by FROM recon_break_disposition', 'SELECT decided_by FROM recon_break_disposition_log']],
      ['triage proposal accept', () => post(app, `/triage/proposals/${acceptId}/accept`, FORGED), 200,
        ['SELECT * FROM triage_proposal', 'SELECT * FROM triage_proposal_log', 'SELECT * FROM exception_disposition WHERE event_id = \'ev-acc\'', 'SELECT * FROM exception_disposition_log WHERE event_id = \'ev-acc\''],
        ['SELECT decided_by FROM triage_proposal WHERE event_id = \'ev-acc\'', 'SELECT decided_by FROM triage_proposal_log WHERE status = \'accepted\'', 'SELECT decided_by FROM exception_disposition WHERE event_id = \'ev-acc\'', 'SELECT decided_by FROM exception_disposition_log WHERE event_id = \'ev-acc\'']],
      ['triage proposal reject', () => post(app, `/triage/proposals/${rejectId}/reject`, { note: 'no', ...FORGED }), 200,
        ['SELECT * FROM triage_proposal WHERE event_id = \'ev-rej\'', 'SELECT * FROM triage_proposal_log WHERE status = \'rejected\''],
        ['SELECT decided_by FROM triage_proposal WHERE event_id = \'ev-rej\'', 'SELECT decided_by FROM triage_proposal_log WHERE status = \'rejected\'']],
    ] as const)('%s stores the session email, not the client-supplied actor', async (_n, run, status, dumpSql, actorSql) => {
      const r = await run();
      expect(r.statusCode, r.body).toBe(status);
      expect(dump(app._db, ...dumpSql).all).not.toContain('mallory');
      const cells = dump(app._db, ...actorSql).actors;
      expect(cells.length).toBeGreaterThan(0);
      expect(cells.every((c) => c === ME)).toBe(true);
      expect(r.body).not.toContain('mallory');
    });

    it('onboarding attestation initiated_by is the session email (verifier stays the system component)', async () => {
      const kp = new Ed25519Keypair();
      const wallet = kp.toSuiAddress();
      const ch = await post(app, `/entities/${E}/onboarding/challenge`, { wallet, ...FORGED });
      const { nonce, expiresAt } = ch.json();
      const { signature } = await kp.signPersonalMessage(encodeOwnershipMessage({ entityId: E, wallet, nonce, expiresAt }));
      const v = await post(app, `/entities/${E}/onboarding/verify`, { wallet, nonce, signature, connectedAccount: wallet, ...FORGED });
      expect(v.statusCode, v.body).toBe(200);
      expect(dump(app._db, 'SELECT * FROM wallet_ownership_attestation').all).not.toContain('mallory');
      expect(dump(app._db, 'SELECT initiated_by FROM wallet_ownership_attestation').actors).toEqual([ME]);
      expect(dump(app._db, 'SELECT verifier FROM wallet_ownership_attestation').actors).toEqual(['subledger-api/onboarding-verifier@v1']);
    });

    it('a second account is recorded under its own email (the value follows the session, not a new constant)', async () => {
      const other = await loginAs(app, { email: 'second@example.com' });
      addMember(app._db, E, other.accountId, Date.now());
      seedReviewEvent(app._db, 'ev-second');
      // a request with its own cookie is not auto-signed by the default wrapper; sign it with that account's own signer
      const r = await signedInject(app, other, {
        method: 'POST', url: `/exceptions/${encodeURIComponent('CLASSIFY_REVIEW:ev-second')}/disposition`,
        payload: { state: 'dismissed', reasonCode: 'RECLASSIFIED', ...FORGED, periodId: '2026-06' },
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(dump(app._db, 'SELECT decided_by FROM exception_disposition WHERE event_id = \'ev-second\'').actors).toEqual(['second@example.com']);
      expect(dump(app._db, 'SELECT decided_by FROM exception_disposition_log WHERE event_id = \'ev-second\'').actors).toEqual(['second@example.com']);
    });
  });

  describe('period close', () => {
    let app: TestApp;
    beforeAll(async () => {
      app = await mkApp();
      await post(app, `/entities/${E}/ingest`, {});
      await post(app, `/entities/${E}/run-rules`, { periodId: P });
      for (const key of ['0xacmeTreasury|0x2::sui::SUI', '0xacmeTreasury|0xbeef::usdc::USDC', '0xacmeTreasury|0xcafe::weth::WETH', '0xacmeTreasury|0xdead::usdt::USDT']) {
        const [wallet, coinType] = key.split('|') as [string, string];
        upsertReconDisposition(app._db, { entityId: E, periodId: P, wallet, coinType, state: 'dismissed', reasonCode: 'unidentified', reasonNote: null, decidedBy: 'test', decidedAt: Date.now() });
      }
      await makeRevaluationGreen(app, E, P);
    });

    it('period lock, reopen request and approval store the session emails (lock also stales proposals under it)', async () => {
      // an open proposal on a fixture event: the lock sweeps it stale without turning any light red
      const evId = (app._db.prepare("SELECT id FROM events LIMIT 1").get() as { id: string }).id;
      const proposalId = seedProposal(app._db, evId);
      const lock = await post(app, `/entities/${E}/period/lock`, { periodId: P, ...FORGED });
      expect(lock.statusCode, lock.body).toBe(200);
      expect(dump(app._db, 'SELECT * FROM period_lock').all).not.toContain('mallory');
      expect(dump(app._db, 'SELECT locked_by FROM period_lock').actors).toEqual([ME]);
      expect(dump(app._db, `SELECT decided_by FROM triage_proposal WHERE id = ${proposalId}`).actors).toEqual([ME]);
      expect(dump(app._db, `SELECT decided_by FROM triage_proposal_log WHERE proposal_id = ${proposalId} AND status = 'stale'`).actors).toEqual([ME]);

      // two accounts: one asks, the other approves, both sending forged actor fields
      const other = await loginAs(app, { email: 'approver@example.com' });
      addMember(app._db, E, other.accountId, Date.now());
      const filed = await post(app, `/entities/${E}/period/reopen-requests`, { periodId: P, restatementReason: 'fix', reasonCode: 'ERROR_CORRECTION', ...FORGED });
      expect(filed.statusCode, filed.body).toBe(201);
      const { request } = filed.json() as { request: { id: string } };
      const reopen = await signedInject(app, other, { method: 'POST', url: `/entities/${E}/period/reopen-requests/${request.id}/approve`, payload: FORGED });
      expect(reopen.statusCode, reopen.body).toBe(200);
      expect(filed.body + reopen.body).not.toContain('mallory');
      expect(dump(app._db, 'SELECT * FROM period_lock', 'SELECT * FROM reopen_request').all).not.toContain('mallory');
      expect(dump(app._db, 'SELECT requested_by, approved_by FROM period_lock').actors).toEqual([ME, 'approver@example.com']);
      expect(dump(app._db, 'SELECT requested_by, decided_by FROM reopen_request').actors).toEqual([ME, 'approver@example.com']);
    });
  });
});
