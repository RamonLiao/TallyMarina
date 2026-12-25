import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfig } from './config.js';
import { seedDemoAddresses } from './store/addressStore.js';
import { seedDemoMembers } from './store/invitationStore.js';
import { openDb } from './store/db.js';
import { seed } from './store/seed.js';
import { activePeriodId } from './period/store.js';
import { buildApp } from './app.js';
import { makeGeminiClient } from './ai/geminiClient.js';
import { makeEntityMutex } from '@subledger/anchor-svc';
import { makeGrpcAdapter } from './grpcClient.js';
import { makeEnokiSponsor, unavailableSponsor } from './chain/enokiSponsor.js';
import type { FixtureBundle } from './deps/ingestion.js';
import { makeTriageRunner, startTriageScheduler } from './triage/scheduler.js';
import { createMemoryClient } from './triage/memory/factory.js';
import { loadAuthConfig } from './auth/config.js';
import { makeGoogleIdTokenVerifier } from './auth/adapters/idToken.js';
import { makeEnokiAddressResolver } from './auth/adapters/enokiAddress.js';
import { makeSuiSignatureVerifier } from './auth/adapters/suiSignature.js';
import type { AuthDeps } from './auth/ports.js';

function sponsorNetwork(n: string): 'mainnet' | 'testnet' | 'devnet' {
  if (n === 'mainnet' || n === 'testnet' || n === 'devnet') return n;
  throw new Error(`SUI_NETWORK ${n} cannot be sponsored by Enoki (mainnet|testnet|devnet)`);
}

const cfg = loadConfig();
const authCfg = loadAuthConfig();
const db = openDb(cfg.dbPath);
const fixturePath = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'acme-pilot-001.events.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as FixtureBundle;
seed(db, {
  entityId: cfg.entityId,
  originalPackageId: cfg.anchorOriginalPackageId,
}, fixture);
seedDemoMembers(db, cfg.entityId, authCfg.demoMemberEmails, Date.now());
const seededAddresses = seedDemoAddresses(db, cfg.entityId, Date.now());
if (seededAddresses.nonCanonical.length > 0) {
  console.warn(`seed: ${seededAddresses.nonCanonical.length} seed address(es) are not valid Sui addresses and can never be ownership-verified`);
}

const { grpc, adapter } = makeGrpcAdapter(cfg);
const auth: AuthDeps = {
  idToken: makeGoogleIdTokenVerifier(authCfg.googleClientId),
  zkAddress: makeEnokiAddressResolver(authCfg.enokiSecretKey),
  signatures: makeSuiSignatureVerifier(grpc),
  now: () => Date.now(),
};
const ai = makeGeminiClient(cfg.geminiApiKey);
const mutex = makeEntityMutex();
const memory = createMemoryClient(cfg, db);
const triageRunner = makeTriageRunner({ db, cfg, client: ai, memory });
startTriageScheduler(triageRunner, cfg.triageIntervalMs, cfg.entityId, () => activePeriodId(db, cfg.entityId, auth.now()));

// No key -> the app still boots; chain writes answer 503 SPONSOR_UNAVAILABLE (there is no other way to pay gas).
const sponsor = cfg.enokiSponsorKey
  ? makeEnokiSponsor({ apiKey: cfg.enokiSponsorKey, network: sponsorNetwork(cfg.suiNetwork) })
  : unavailableSponsor;
if (!cfg.enokiSponsorKey) console.warn('ENOKI_SPONSOR_KEY is not set: chain write routes answer 503 SPONSOR_UNAVAILABLE');

const app = buildApp({ db, cfg, classifyClient: ai, copilotClient: ai, anchorAdapter: adapter, chain: adapter, sponsor, grpc, mutex, triageRunner, memory, auth, webOrigins: authCfg.webOrigins });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => { void memory.close().finally(() => process.exit(0)); });
}

memory.probe()
  .then(() => app.listen({ port: cfg.port, host: '0.0.0.0' }))
  .then(() => app.log.info(`api on :${cfg.port}`))
  .catch((e) => { app.log.error(e); process.exit(1); });
