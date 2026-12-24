/** Shared setup for the chain tests: a database with companies/accounts/credentials, a fake chain and a service deps object. */
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { makeEntityMutex } from '@subledger/anchor-svc';
import { openDb, type Db } from '../../src/store/db.js';
import { insertEntity } from '../../src/store/entityStore.js';
import { addMember } from '../../src/store/tenancyStore.js';
import { upsertCredential } from '../../src/store/authStore.js';
import { loadConfig, type ApiConfig } from '../../src/config.js';
import type { ChainDeps } from '../../src/chain/chainService.js';
import { makeFakeChain, type FakeChain } from './fakeChain.js';

export const PKG = '0x' + 'ab'.repeat(32);
export const ORIGINAL_PKG = '0x' + 'cd'.repeat(32);
export const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export function chainCfg(extra: Partial<ApiConfig> = {}): ApiConfig {
  return {
    ...loadConfig({
      SUI_NETWORK: 'testnet', SUI_GRPC_URL: 'https://grpc', ANCHOR_PACKAGE_ID: PKG, ANCHOR_ORIGINAL_PACKAGE_ID: ORIGINAL_PKG,
      ENTITY_ID: 'demo', GEMINI_API_KEY: 'k', AI_MODEL_CLASSIFY: 'm1', AI_MODEL_COPILOT: 'm2',
      AI_CONFIDENCE_THRESHOLD: '0.85', PORT: '8787', DB_PATH: ':memory:', EXPLORER_BASE: 'https://suiscan.xyz/testnet',
    }),
    ...extra,
  };
}

export interface Person { accountId: string; email: string; signers: { address: string; kp: Ed25519Keypair }[] }

export interface Harness {
  db: Db; fake: FakeChain; deps: ChainDeps; clock: { ms: number };
  /** Everything the sponsor port was asked, in order. */
  sponsorLog: { txKind: string; sender: string; allowedMoveCallTargets: string[] }[];
  outcomeLog: { digest: string; pkg: string }[];
  company(entityId: string): string;
  person(accountId: string, email?: string): Person;
  /** Another credential for the same person (unrevoked). */
  credential(p: Person, kind?: 'zklogin' | 'wallet'): string;
  join(entityId: string, p: Person): void;
}

export function makeHarness(cfgExtra: Partial<ApiConfig> = {}, o: { db?: Db } = {}): Harness {
  const clock = { ms: T0 };
  const db = o.db ?? openDb(':memory:');
  const fake = makeFakeChain({ now: () => clock.ms });
  const sponsorLog: Harness['sponsorLog'] = [];
  const outcomeLog: Harness['outcomeLog'] = [];
  // Spies on the two ports; the fake itself stays the one source of behaviour.
  const sponsor = {
    sponsor: (i: Parameters<typeof fake.sponsor>[0]) => { sponsorLog.push(i); return fake.sponsor(i); },
    execute: (i: Parameters<typeof fake.execute>[0]) => fake.execute(i),
  };
  const chain = {
    getChainState: (id: string) => fake.getChainState(id),
    getChainInitialSharedVersion: (id: string) => fake.getChainInitialSharedVersion(id),
    getTxOutcome: (digest: string, pkg: string, opts?: { timeoutMs?: number }) => { outcomeLog.push({ digest, pkg }); return fake.getTxOutcome(digest, pkg, opts); },
  };
  const deps: ChainDeps = {
    db, chain, sponsor, cfg: chainCfg(cfgExtra), mutex: makeEntityMutex(), now: () => new Date(clock.ms), sleep: async () => {},
  };
  const h: Harness = {
    db, fake, deps, clock, sponsorLog, outcomeLog,
    company(entityId) {
      insertEntity(db, { id: entityId, displayName: entityId, chainObjectId: null, originalPackageId: null });
      return entityId;
    },
    person(accountId, email = `${accountId}@corp.test`) {
      db.prepare('INSERT OR IGNORE INTO account (id, email, created_at) VALUES (?, ?, ?)').run(accountId, email, new Date(0).toISOString());
      const p: Person = { accountId, email, signers: [] };
      h.credential(p);
      return p;
    },
    credential(p, kind = 'wallet') {
      const kp = Ed25519Keypair.generate();
      const address = kp.toSuiAddress();
      upsertCredential(db, { accountId: p.accountId, address, kind }, clock.ms);
      p.signers.push({ address, kp });
      return address;
    },
    join(entityId, p) { addMember(db, entityId, p.accountId, clock.ms); },
  };
  return h;
}
