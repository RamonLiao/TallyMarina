import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb, type Db } from '../../src/store/db.js';
import { seed } from '../../src/store/seed.js';
import { insertPricePoint } from '../../src/store/pricePointStore.js';
import { canonicalCoinType } from '../../src/assets/normalize.js';
import { buildApp as buildApiApp, type AppDeps } from '../../src/app.js';
import { OffMemory } from '../../src/triage/memory/offMemory.js';
import { makeFakeAuth } from '../../test/helpers/auth.js';
import { attachDefaultSession } from '../../test/helpers/app.js';
import { loadConfig, type ApiConfig } from '../../src/config.js';
import type { GeminiClient } from '../../src/ai/geminiClient.js';
import { makeGeminiClient } from '../../src/ai/geminiClient.js';
import { makeEntityMutex } from '@subledger/anchor-svc';
import { makeGrpcAdapter } from '../../src/grpcClient.js';
import type { FixtureBundle } from '../../src/deps/ingestion.js';

const SUI = '0x2::sui::SUI';
const FIX = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'fixtures');

// Deterministic stub: high-confidence AUTO for every event (control scenarios don't need real AI).
export const stubClassify: GeminiClient = {
  async generateJson() {
    return { eventType: 'DIGITAL_ASSET_RECEIPT', economicPurpose: 'TRADING',
      counterparty: null, confidence: 0.95, reasoning: 'stub' } as never;
  },
};
// Stub that forces ONE event below threshold → NEEDS_REVIEW (for S2).
export function lowConfidenceOnce(): GeminiClient {
  let n = 0;
  return { async generateJson() {
    const low = n++ === 0;
    return { eventType: 'DIGITAL_ASSET_RECEIPT', economicPurpose: 'TRADING',
      counterparty: null, confidence: low ? 0.10 : 0.95, reasoning: 'stub' } as never;
  } };
}

export interface BuildOpts { realChain?: boolean; classifyClient?: GeminiClient; }

export async function buildApp(opts: BuildOpts = {}): Promise<{ app: FastifyInstance; db: Db; cfg: ApiConfig; grpc?: ReturnType<typeof makeGrpcAdapter> }> {
  const cfg = loadConfig(); // reads real env (.env) — needs GEMINI_API_KEY; SUI_* for realChain
  const db = openDb(':memory:');
  const fixture = JSON.parse(readFileSync(join(FIX, 'acme-pilot-001.events.json'), 'utf8')) as FixtureBundle;
  seed(db, { entityId: cfg.entityId, originalPackageId: cfg.anchorOriginalPackageId }, fixture);
  // Posting looks a price up under the spelling the events carry; the month-end revaluation under the long form, which
  // is what the price route stores.
  for (const [asOf, coinType] of [['2026-06-01', SUI], ['2026-06-02', SUI], ['2026-06-30', canonicalCoinType(SUI)]] as const) {
    insertPricePoint(db, {
      entityId: cfg.entityId, coinType, asOf, priceMinor: '100', quoteCurrency: 'USD',
      principalMarket: 'manual', source: 'manual', level: 'LEVEL_2',
    });
  }

  let anchorAdapter: unknown = null;
  let grpc: ReturnType<typeof makeGrpcAdapter> | undefined;
  if (opts.realChain) { grpc = makeGrpcAdapter(cfg); anchorAdapter = grpc.adapter; }

  const classifyClient = opts.classifyClient ?? stubClassify;
  // Same wiring as the tests: real auth routes + access guard, a default test session on app.inject.
  const deps: AppDeps = {
    db, cfg, classifyClient, copilotClient: stubClassify,
    anchorAdapter: anchorAdapter as never, mutex: makeEntityMutex(),
    memory: new OffMemory(), auth: makeFakeAuth(), webOrigins: ['http://localhost:5173'],
  };
  const app = attachDefaultSession(buildApiApp(deps), deps);
  await app.ready();
  return { app, db, cfg, grpc };
}

export async function inject(app: FastifyInstance, method: 'GET' | 'POST', url: string, payload?: unknown) {
  const opts = payload !== undefined ? { method, url, payload: payload as object } : { method, url };
  const res = await app.inject(opts);
  return { status: res.statusCode, body: res.json() as any };
}

export function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
export function expectErr(res: { status: number; body: any }, status: number, code: string) {
  assert(res.status === status, `expected HTTP ${status}, got ${res.status} (body=${JSON.stringify(res.body)})`);
  assert(res.body?.error?.code === code, `expected error code ${code}, got ${res.body?.error?.code}`);
}
export { makeGeminiClient };
