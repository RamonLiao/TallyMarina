import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfig } from './config.js';
import { openDb } from './store/db.js';
import { seed } from './store/seed.js';
import { DEFAULT_PERIOD } from './http/routes.js';
import { buildApp } from './app.js';
import { makeGeminiClient } from './ai/geminiClient.js';
import { makeEntityMutex } from '@subledger/anchor-svc';
import { makeGrpcAdapter } from './grpcClient.js';
import type { FixtureBundle } from './deps/ingestion.js';
import { makeTriageRunner, startTriageScheduler } from './triage/scheduler.js';
import { createMemoryClient } from './triage/memory/factory.js';
import { ApiError } from './http/errors.js';
import type { AuthDeps } from './auth/ports.js';

// Fail-closed placeholder until the real adapters land: every auth call is refused, nobody gets in.
const notConfigured = (): never => { throw new ApiError(503, 'AUTH_NOT_CONFIGURED', 'authentication is not configured'); };
const auth: AuthDeps = {
  idToken: { verify: notConfigured },
  zkAddress: { resolve: notConfigured },
  signatures: { isValid: notConfigured, schemeOf: notConfigured },
  now: () => Date.now(),
};

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const fixturePath = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'acme-pilot-001.events.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as FixtureBundle;
seed(db, {
  entityId: cfg.entityId,
  entityChainId: cfg.entityChainId,
  entityCapId: cfg.entityCapId,
  originalPackageId: cfg.anchorOriginalPackageId,
}, fixture);

const { grpc, adapter } = makeGrpcAdapter(cfg);
const ai = makeGeminiClient(cfg.geminiApiKey);
const mutex = makeEntityMutex();
const memory = createMemoryClient(cfg, db);
const triageRunner = makeTriageRunner({ db, cfg, client: ai, memory });
startTriageScheduler(triageRunner, cfg.triageIntervalMs, cfg.entityId, DEFAULT_PERIOD);

const app = buildApp({ db, cfg, classifyClient: ai, copilotClient: ai, anchorAdapter: adapter, grpc, mutex, triageRunner, memory, auth, webOrigins: ['http://localhost:5173'] });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => { void memory.close().finally(() => process.exit(0)); });
}

memory.probe()
  .then(() => app.listen({ port: cfg.port, host: '0.0.0.0' }))
  .then(() => app.log.info(`api on :${cfg.port}`))
  .catch((e) => { app.log.error(e); process.exit(1); });
