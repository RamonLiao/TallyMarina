/**
 * Shared Fastify test-app factory for route tests.
 * Mirrors the setup in routes.test.ts exactly; seeds entity "e1" using the real fixture.
 */
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { createRequire } from 'node:module';
import { openDb, type Db } from '../../src/store/db.js';
import { buildApp, type AppDeps } from '../../src/app.js';
import { listEntities } from '../../src/store/entityStore.js';
import { addMember } from '../../src/store/tenancyStore.js';
import { upsertCredential } from '../../src/store/authStore.js';
import { createSession, SESSION_COOKIE } from '../../src/auth/session.js';
import type { GeminiClient } from '../../src/ai/geminiClient.js';
import { loadConfig } from '../../src/config.js';
import { seed } from '../../src/store/seed.js';
import { seedDemoAddresses } from '../../src/store/addressStore.js';
import type { FixtureBundle } from '../../src/deps/ingestion.js';
import type { MemoryClient } from '../../src/triage/memory/types.js';
import { OffMemory } from '../../src/triage/memory/offMemory.js';
import { insertPricePoint } from '../../src/store/pricePointStore.js';
import { makeFakeAuth, makeTestSigner, type FakeAuth } from './auth.js';

const require = createRequire(import.meta.url);
const fixture = require('../../src/fixtures/acme-pilot-001.events.json') as unknown;

// Entity ID matches the fixture's rawJson so run-rules can produce JEs (rules engine
// checks event.entityId === runContext.entityId; fixture rawJson has 'acme:pilot-001').
export const TEST_ENTITY_ID = 'acme:pilot-001';

export const cfg = loadConfig({
  SUI_NETWORK: 'testnet', SUI_GRPC_URL: 'https://grpc', ANCHOR_PACKAGE_ID: '0xpkg',
  ANCHOR_ORIGINAL_PACKAGE_ID: '0xpkg', ENTITY_ID: TEST_ENTITY_ID,
  ENTITY_CHAIN_ID: '0xchain', ENTITY_CAP_ID: '0xcap',
  GEMINI_API_KEY: 'k', AI_MODEL_CLASSIFY: 'm1', AI_MODEL_COPILOT: 'm2',
  AI_CONFIDENCE_THRESHOLD: '0.85', PORT: '8787', DB_PATH: ':memory:',
  EXPLORER_BASE: 'https://suiscan.xyz/testnet',
});

/**
 * High-confidence TRUTHFUL stub → AUTO routing (0.92 ≥ 0.85 threshold).
 * Echoes the event's real eventType from the prompt: the deterministic AUTO gate (F3)
 * requires LLM agreement with the ingestion-normalized type, so a stub that always
 * answers RECEIPT would (correctly) route every payment to NEEDS_REVIEW.
 */
export const stubClassifyClient: GeminiClient = {
  async generateJson(_model: string, prompt: string) {
    const m = /"eventType"\s*:\s*"([A-Z_]+)"/.exec(prompt);
    if (!m) throw new Error('classify stub: eventType not found in prompt — prompt format changed?');
    return { eventType: m?.[1] ?? 'DIGITAL_ASSET_RECEIPT', economicPurpose: 'RECEIVABLE_SETTLEMENT', counterparty: null, confidence: 0.92, reasoning: 'r' } as never;
  },
};

export const needsReviewClient: GeminiClient = {
  async generateJson() {
    return { eventType: 'DIGITAL_ASSET_RECEIPT', economicPurpose: 'X', counterparty: null, confidence: 0.5, reasoning: 'r' } as never;
  },
};

// The default test account: created idempotently, member of every entity the helpers seed.
export const TEST_ACCOUNT_ID = 'acc_test_default';
export const TEST_ACCOUNT_EMAIL = 'test@example.com';

export interface TestSession { cookie: string; accountId: string; email: string; signer: ReturnType<typeof makeTestSigner> }
export type TestApp = FastifyInstance & {
  _db: Db; _auth: FakeAuth; rawInject: FastifyInstance['inject']; session: TestSession;
};

export function ensureTestAccount(db: Db): void {
  db.prepare('INSERT OR IGNORE INTO account (id, email, created_at) VALUES (?, ?, ?)')
    .run(TEST_ACCOUNT_ID, TEST_ACCOUNT_EMAIL, new Date(0).toISOString());
}

export function addTestMember(db: Db, entityId: string, accountId: string = TEST_ACCOUNT_ID): void {
  ensureTestAccount(db);
  addMember(db, entityId, accountId, Date.now());
}

/** The dependency set buildTestApp uses; tests that need their own app override pieces of it. */
export function testDeps(overrides: Partial<AppDeps> = {}): AppDeps {
  return {
    db: overrides.db ?? openDb(':memory:'), cfg, auth: makeFakeAuth(),
    classifyClient: stubClassifyClient, copilotClient: stubClassifyClient,
    anchorAdapter: null as never,
    mutex: { run: (_k: string, fn: () => Promise<never>) => fn() },
    memory: new OffMemory(),
    webOrigins: ['http://localhost:5173'],
    ...overrides,
  };
}

type Signer = ReturnType<typeof makeTestSigner>;

/**
 * Sends `opts` through `send`; when the server answers 401 ACTION_SIGNATURE_REQUIRED, repeats the same request
 * as a prepare, signs the returned statement with `signer`, and re-sends with the three approval headers.
 */
async function injectSigned(
  send: (o: InjectOptions) => Promise<LightMyRequestResponse>, opts: InjectOptions, signer: Signer,
): Promise<LightMyRequestResponse> {
  const first = await send(opts);
  if (first.statusCode !== 401 || (first.json() as { error?: { code?: string } }).error?.code !== 'ACTION_SIGNATURE_REQUIRED') return first;
  const prep = await send({ ...opts, headers: { ...(opts.headers ?? {}), 'x-action-prepare': '1' } });
  if (prep.statusCode !== 200) return prep;
  const { nonce, statement } = prep.json() as { nonce: string; statement: string };
  const signature = await signer.sign(statement);
  return send({
    ...opts,
    headers: { ...(opts.headers ?? {}), 'x-action-nonce': nonce, 'x-action-signature': signature, 'x-action-address': signer.address },
  });
}

/** For tests that use `rawInject` with another account: the same prepare -> sign -> submit dance as the default wrapper. */
export function signedInject(
  app: { rawInject: FastifyInstance['inject'] }, session: { cookie: string; signer: Signer }, opts: InjectOptions,
): Promise<LightMyRequestResponse> {
  const send = (o: InjectOptions) => app.rawInject({ ...o, headers: { ...(o.headers ?? {}), cookie: session.cookie } });
  return injectSigned(send, opts, session.signer);
}

/**
 * Gives `app` the default test session: `app.inject` adds the session cookie to any request that does
 * not set its own `cookie` header; `rawInject` is the untouched original.
 */
export function attachDefaultSession(app: FastifyInstance, deps: AppDeps): TestApp {
  const { db } = deps;
  ensureTestAccount(db);
  for (const e of listEntities(db)) addMember(db, e.id, TEST_ACCOUNT_ID, Date.now());
  const token = createSession(db, TEST_ACCOUNT_ID, deps.auth.now()).token;
  const session: TestSession = {
    cookie: `${SESSION_COOKIE}=${token}`, accountId: TEST_ACCOUNT_ID, email: TEST_ACCOUNT_EMAIL, signer: makeTestSigner(),
  };
  upsertCredential(db, { accountId: TEST_ACCOUNT_ID, address: session.signer.address, kind: 'wallet' }, deps.auth.now());
  const raw = app.inject.bind(app) as FastifyInstance['inject'];
  const wrapped = ((opts?: unknown, cb?: unknown) => {
    if (opts === undefined || typeof opts === 'function') return (raw as (...a: unknown[]) => unknown)(opts);
    const o = (typeof opts === 'string' ? { method: 'GET', url: opts } : opts) as InjectOptions;
    const hasCookie = Object.keys(o.headers ?? {}).some((k) => k.toLowerCase() === 'cookie');
    const next = hasCookie ? o : { ...o, headers: { ...(o.headers ?? {}), cookie: session.cookie } };
    // Only the default session's requests are auto-signed; a request carrying its own cookie is sent as-is.
    if (hasCookie || typeof cb === 'function') return (raw as (...a: unknown[]) => unknown)(next, cb);
    return injectSigned((x) => raw(x) as Promise<LightMyRequestResponse>, next, session.signer);
  }) as FastifyInstance['inject'];
  const t = app as TestApp;
  t._db = db;
  t._auth = deps.auth as FakeAuth;
  t.rawInject = raw;
  t.inject = wrapped;
  t.session = session;
  return t;
}

/** buildApp + default session, for tests that wire their own deps. Not yet ready(). */
export function buildSessionApp(overrides: Partial<AppDeps> & { db: Db }): TestApp {
  const deps = testDeps(overrides);
  return attachDefaultSession(buildApp(deps), deps);
}

export async function buildTestApp(
  seedFixture = true,
  client: GeminiClient = stubClassifyClient,
  memory: MemoryClient = new OffMemory(),
  // Default: no real serialization (matches prior behavior for every existing caller).
  // Pass a real makeEntityMutex() (from @subledger/anchor-svc) to test actual mutex-held
  // concurrency guarantees (see monkey.h2.test.ts concurrent-freeze-race scenario).
  mutex: { run<T>(key: string, fn: () => Promise<T>): Promise<T> } = { run: (_k: string, fn: () => Promise<never>) => fn() },
): Promise<TestApp> {
  const db = openDb(':memory:');
  // Seed entity "e1" with fixture events (same pattern as routes.test.ts).
  if (seedFixture) {
    seed(db, {
      entityId: TEST_ENTITY_ID,
      originalPackageId: '0xpkg',
    }, fixture as FixtureBundle);
    seedDemoAddresses(db, TEST_ENTITY_ID, Date.now());
    // seed() no longer writes chain ids (a company enables its own chain, 1b). The anchoring tests that predate that
    // still expect the fixture company to have one; Task 7 moves anchoring onto the new flow and removes this line.
    db.prepare("UPDATE entities SET chain_object_id = '0xchain', cap_object_id = '0xcap' WHERE id = ?").run(TEST_ENTITY_ID);
    // D14: the fixture's RECEIPT (2026-06-01) and PAYMENT (2026-06-02) events require
    // valuation — seed prices for both exact dates so every caller of this shared factory
    // keeps posting, same as the old hardcoded-100 behavior (assertions unchanged).
    insertPricePoint(db, {
      entityId: TEST_ENTITY_ID, coinType: '0x2::sui::SUI', asOf: '2026-06-01',
      priceMinor: '100', quoteCurrency: 'USD', principalMarket: 'manual', source: 'manual', level: 'LEVEL_2',
    });
    insertPricePoint(db, {
      entityId: TEST_ENTITY_ID, coinType: '0x2::sui::SUI', asOf: '2026-06-02',
      priceMinor: '100', quoteCurrency: 'USD', principalMarket: 'manual', source: 'manual', level: 'LEVEL_2',
    });
  }
  const deps = testDeps({ db, classifyClient: client, copilotClient: client, mutex, memory });
  const app = attachDefaultSession(buildApp(deps), deps);
  await app.ready();
  return app;
}
