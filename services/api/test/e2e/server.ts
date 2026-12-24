/**
 * API entry point for the Playwright run ONLY (referenced from web/playwright.config.ts, nowhere else).
 * Production composition is src/server.ts. The only differences are the injected AuthDeps: the real id-token
 * verifier pointed at a fake IdP, an address resolver that trusts the (already verified) token's sui_address claim,
 * and the real Sui signature verifier; plus ONE fake chain per process (real clock) injected as both the chain
 * port and the gas-sponsor port, so a browser flow can enable a chain, add a signer and anchor without a network.
 * Nothing here weakens a check inside src/.
 */
import { createRequire } from 'node:module';
import { decodeJwt } from 'jose';
import { buildApp } from '../../src/app.js';
import { openDb } from '../../src/store/db.js';
import { seed } from '../../src/store/seed.js';
import { seedDemoAddresses } from '../../src/store/addressStore.js';
import { seedDemoMembers } from '../../src/store/invitationStore.js';
import { makeIdTokenVerifier } from '../../src/auth/adapters/idToken.js';
import { makeSuiSignatureVerifier } from '../../src/auth/adapters/suiSignature.js';
import type { AuthDeps } from '../../src/auth/ports.js';
import type { FixtureBundle } from '../../src/deps/ingestion.js';
import { cfg as baseCfg, needsReviewClient, TEST_ENTITY_ID } from '../helpers/app.js';
import { OffMemory } from '../../src/triage/memory/offMemory.js';
import { makeFakeChain } from '../support/fakeChain.js';
import type { SuiGrpcClient } from '@mysten/sui/grpc';
import { E2E_AUDIENCE, startFakeIdp } from './fakeIdp.js';

const API_PORT = 8787;
const IDP_PORT = 8788;
export const DEMO_MEMBER_EMAIL = 'demo@e2e.test';

const require = createRequire(import.meta.url);
const fixture = require('../../src/fixtures/acme-pilot-001.events.json') as FixtureBundle;

const idp = await startFakeIdp(IDP_PORT);
const db = openDb(':memory:');
seed(db, { entityId: TEST_ENTITY_ID, originalPackageId: '0xpkg' }, fixture);
seedDemoMembers(db, TEST_ENTITY_ID, [DEMO_MEMBER_EMAIL], Date.now());
seedDemoAddresses(db, TEST_ENTITY_ID, Date.now());

// The shared test config's package id ('0xpkg') is not a buildable Move package id; chain transactions need a real-shaped one.
// Only the id the fake chain's transactions target is replaced; the original (type-defining) id the rows are keyed by stays.
const cfg = { ...baseCfg, anchorPackageId: `0x${'ab'.repeat(32)}` };
const chain = makeFakeChain({ now: () => Date.now() });

// Asset registration asks the chain for coin metadata first. No chain here: answer exactly as a coin without
// metadata does (RpcError NOT_FOUND), which sends registration down its manual branch (decimals + symbol + reason).
const grpc = { stateService: { getCoinInfo: async () => {
  throw Object.assign(new Error('coin metadata not found'), { name: 'RpcError', code: 'NOT_FOUND' });
} } } as unknown as SuiGrpcClient;

const auth: AuthDeps = {
  idToken: makeIdTokenVerifier({ issuers: [idp.issuer], audience: E2E_AUDIENCE, jwks: idp.jwks }),
  // Runs only after idToken.verify accepted the same token, so the claim is signed by the fake IdP.
  zkAddress: { async resolve(jwt) {
    const a = decodeJwt(jwt)['sui_address'];
    if (typeof a !== 'string') throw new Error('token has no sui_address claim');
    return a;
  } },
  signatures: makeSuiSignatureVerifier(),
  now: () => Date.now(),
};

// Classification stub: every event routes to NEEDS_REVIEW, so the review/decide approval is reachable from the UI.
const app = buildApp({
  db, cfg, auth, classifyClient: needsReviewClient, copilotClient: needsReviewClient,
  anchorAdapter: null as never,
  chain, sponsor: chain, grpc,
  mutex: { run: (_k: string, fn: () => Promise<never>) => fn() },
  memory: new OffMemory(),
  webOrigins: ['http://localhost:5173'],
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => { void Promise.all([app.close(), idp.close()]).finally(() => process.exit(0)); });
}

await app.listen({ port: API_PORT, host: '127.0.0.1' });
console.log(`e2e api on :${API_PORT}, fake idp on :${IDP_PORT}`);
