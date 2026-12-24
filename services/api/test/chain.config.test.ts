import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/store/db.js';
import { seed } from '../src/store/seed.js';
import { getEntity } from '../src/store/entityStore.js';
import type { FixtureBundle } from '../src/deps/ingestion.js';
import { deriveMemberRef } from '../src/chain/memberRef.js';

const fixture = createRequire(import.meta.url)('../src/fixtures/acme-pilot-001.events.json') as FixtureBundle;
const base = {
  SUI_NETWORK: 'testnet', SUI_GRPC_URL: 'u', ANCHOR_PACKAGE_ID: '0x1', ANCHOR_ORIGINAL_PACKAGE_ID: '0x1', ENTITY_ID: 'e',
  GEMINI_API_KEY: 'g', AI_MODEL_CLASSIFY: 'm', AI_MODEL_COPILOT: 'm', AI_CONFIDENCE_THRESHOLD: '0.85', PORT: '1', DB_PATH: ':memory:', EXPLORER_BASE: 'x',
};

describe('chain configuration', () => {
  it('the sponsor key is optional; the pending-record lifetime defaults to 60 s, the window Enoki accepts a sponsored transaction in', () => {
    const c = loadConfig(base);
    expect([c.enokiSponsorKey, c.chainTxTtlSeconds]).toEqual([undefined, 60]);
    expect(loadConfig({ ...base, ENOKI_SPONSOR_KEY: 'k', CHAIN_TX_TTL_SECONDS: '600' })).toMatchObject({ enokiSponsorKey: 'k', chainTxTtlSeconds: 600 });
    expect(loadConfig({ ...base, ENOKI_SPONSOR_KEY: '' }).enokiSponsorKey).toBeUndefined();
  });

  it('a lifetime that is not a positive integer stops the app at start', () => {
    for (const v of ['0', '-5', '1.5', 'abc']) expect(() => loadConfig({ ...base, CHAIN_TX_TTL_SECONDS: v })).toThrow(/CHAIN_TX_TTL_SECONDS/);
  });

  it('the old fixed-chain and server-key variables are gone from the config', () => {
    const c = loadConfig({ ...base, ENTITY_CHAIN_ID: '0xold', ENTITY_CAP_ID: '0xcap', SUI_PK: 'suiprivkey1xyz' }) as unknown as Record<string, unknown>;
    for (const k of ['entityChainId', 'entityCapId', 'suiPk']) expect(k in c).toBe(false);
    expect(JSON.stringify(c)).not.toMatch(/0xold|0xcap|suiprivkey/);
  });

  it('the seeded demo company starts without a chain: it enables its own', () => {
    const db = openDb(':memory:');
    seed(db, { entityId: 'acme:pilot-001', originalPackageId: '0xpkg' }, fixture);
    expect(getEntity(db, 'acme:pilot-001')).toMatchObject({ chainObjectId: null });
    expect(db.prepare('SELECT cap_object_id AS c FROM entities').get()).toEqual({ c: null });
  });
});

describe('deriveMemberRef', () => {
  it('is sha256 of the fixed text, 32 bytes, and differs per company and per account', () => {
    const r = deriveMemberRef('co-1', 'acc_1');
    expect(r).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(r).toString('hex')).toBe(createHash('sha256').update('subledger:member:v1:co-1:acc_1').digest('hex'));
    expect(r).toHaveLength(32);
    expect(Buffer.from(deriveMemberRef('co-2', 'acc_1')).toString('hex')).not.toBe(Buffer.from(r).toString('hex'));
    expect(Buffer.from(deriveMemberRef('co-1', 'acc_2')).toString('hex')).not.toBe(Buffer.from(r).toString('hex'));
  });
});
