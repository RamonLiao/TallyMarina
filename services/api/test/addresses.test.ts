import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { buildTestApp, TEST_ACCOUNT_EMAIL, TEST_ENTITY_ID } from './helpers/app.js';
import { loginAs } from './helpers/auth.js';
import { insertEvent } from '../src/store/eventStore.js';
import { parseSuiAddress, seedDemoAddresses } from '../src/store/addressStore.js';
import { DEMO_OWNED_WALLET } from '../src/onboarding/constants.js';
import { encodeOwnershipMessage } from '../src/onboarding/message.js';

type App = Awaited<ReturnType<typeof buildTestApp>>;
let app: App;
let EA: string;
beforeEach(async () => {
  app = await buildTestApp(false);
  EA = await createCompany(app.session.cookie, 'Company A');
});
afterEach(async () => { await app.close(); });

const now = () => app._auth.now();
const code = (r: { json(): unknown }) => (r.json() as { error: { code: string } }).error.code;
const call = (cookie: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
  app.rawInject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
async function createCompany(cookie: string, displayName: string): Promise<string> {
  const res = await app.rawInject({ method: 'POST', url: '/entities', headers: { cookie }, payload: { displayName } });
  expect(res.statusCode).toBe(201);
  return (res.json() as { entity: { id: string } }).entity.id;
}
interface Addr { id: string; chain: string; address: string; label: string | null; addedBy: string; addedAt: string; ownership: { verified: boolean; verifiedAt: string | null } }
const list = async (cookie: string, eid: string) => (await call(cookie, 'GET', `/entities/${eid}/addresses`)).json() as { addresses: Addr[] };
const add = (cookie: string, eid: string, body: unknown) => call(cookie, 'POST', `/entities/${eid}/addresses`, body);
const A = '0x' + 'a'.repeat(64);
const B = '0x' + 'b'.repeat(64);
const addEvent = (eid: string, id: string, wallet: string) =>
  insertEvent(app._db, { id, entityId: eid, rawJson: JSON.stringify({ wallet, eventTime: '2026-12-01T00:00:00Z' }) }, Date.now());
const rows = (eid: string) => app._db.prepare('SELECT address, added_by AS addedBy, removed_at AS removedAt FROM entity_address WHERE entity_id = ? ORDER BY address, id').all(eid);
async function attest(cookie: string, eid: string, kp: Ed25519Keypair) {
  const wallet = kp.toSuiAddress();
  const { nonce, expiresAt } = (await call(cookie, 'POST', `/entities/${eid}/onboarding/challenge`, { wallet })).json() as { nonce: string; expiresAt: number };
  const { signature } = await kp.signPersonalMessage(encodeOwnershipMessage({ entityId: eid, wallet, nonce, expiresAt }));
  const v = await call(cookie, 'POST', `/entities/${eid}/onboarding/verify`, { wallet, nonce, signature, connectedAccount: wallet });
  expect(v.statusCode).toBe(200);
}

describe('parseSuiAddress', () => {
  it.each([
    ['0x2', true], ['  0xABCdef  ', true], ['0x' + 'a'.repeat(64), true],
    ['abcdef', false], ['0x', false], ['0xzz', false], ['0x' + 'a'.repeat(65), false], ['', false],
  ])('parseSuiAddress(%j) accepted=%s', (input, ok) => {
    const out = parseSuiAddress(input);
    expect(out !== null).toBe(ok);
    if (out !== null) expect(out).toBe(normalizeSuiAddress(input.trim()).toLowerCase());
  });
});

describe('POST /entities/:id/addresses', () => {
  it('registers a pasted address normalised and lower-cased, unverified, added by the session email', async () => {
    const res = await add(app.session.cookie, EA, { address: '  0xABC  ', label: '  Treasury ' });
    expect(res.statusCode).toBe(201);
    const l = await list(app.session.cookie, EA);
    expect(l.addresses).toEqual([{
      id: expect.stringMatching(/^addr_[0-9a-f]{16}$/), chain: 'sui', address: '0x' + '0'.repeat(61) + 'abc', label: 'Treasury',
      addedBy: TEST_ACCOUNT_EMAIL, addedAt: new Date(now()).toISOString(), ownership: { verified: false, verifiedAt: null },
    }]);
  });

  it.each(['abcdef', '0xzz', '', '0x', 42, null, undefined])('rejects %j with 400 INVALID_ADDRESS and stores nothing', async (address) => {
    const res = await add(app.session.cookie, EA, { address });
    expect([res.statusCode, code(res)]).toEqual([400, 'INVALID_ADDRESS']);
    expect(rows(EA)).toEqual([]);
  });

  it('binding the short and the padded form of one address is a duplicate', async () => {
    expect((await add(app.session.cookie, EA, { address: '0x2' })).statusCode).toBe(201);
    const dup = await add(app.session.cookie, EA, { address: normalizeSuiAddress('0x2').toUpperCase().replace('0X', '0x') });
    expect([dup.statusCode, code(dup)]).toEqual([409, 'ADDRESS_ALREADY_BOUND']);
    expect(rows(EA)).toHaveLength(1);
  });

  it('an empty label is stored as NULL; a 60-code-point label is accepted; control, format and over-long labels are 400 VALIDATION', async () => {
    expect((await add(app.session.cookie, EA, { address: '0x1', label: '   ' })).statusCode).toBe(201);
    expect((await add(app.session.cookie, EA, { address: '0x3', label: '😀'.repeat(60) })).statusCode).toBe(201);
    const l = await list(app.session.cookie, EA);
    expect(l.addresses.find((a) => a.address.endsWith('1'))!.label).toBeNull();
    expect([...l.addresses.find((a) => a.address.endsWith('3'))!.label!]).toHaveLength(60);
    for (const label of ['😀'.repeat(61), 'a\nb', 'a\u0000b', 'a​b', 7]) {
      const res = await add(app.session.cookie, EA, { address: '0x4', label });
      expect([res.statusCode, code(res)]).toEqual([400, 'VALIDATION']);
    }
    expect(rows(EA)).toHaveLength(2);
  });

  it('a removed address can be registered again as a new row', async () => {
    await add(app.session.cookie, EA, { address: A });
    const first = (await list(app.session.cookie, EA)).addresses[0]!;
    expect((await call(app.session.cookie, 'DELETE', `/entities/${EA}/addresses/${first.id}`)).statusCode).toBe(204);
    expect((await add(app.session.cookie, EA, { address: A })).statusCode).toBe(201);
    const l = await list(app.session.cookie, EA);
    expect(l.addresses).toHaveLength(1);
    expect(l.addresses[0]!.id).not.toBe(first.id);
    expect(rows(EA)).toHaveLength(2);
  });
});

describe('ownership status', () => {
  it('is unverified until an attestation exists for this company, then verified with its time', async () => {
    const kp = new Ed25519Keypair();
    await add(app.session.cookie, EA, { address: kp.toSuiAddress() });
    expect((await list(app.session.cookie, EA)).addresses[0]!.ownership).toEqual({ verified: false, verifiedAt: null });
    await attest(app.session.cookie, EA, kp);
    const o = (await list(app.session.cookie, EA)).addresses[0]!.ownership;
    const stored = (app._db.prepare('SELECT verified_at AS v FROM wallet_ownership_attestation').get() as { v: number }).v;
    expect(o).toEqual({ verified: true, verifiedAt: new Date(stored).toISOString() });
  });

  it('another company\'s attestation of the same address does not verify it here', async () => {
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    const EB = await createCompany(bob.cookie, 'Company B');
    const kp = new Ed25519Keypair();
    await attest(bob.cookie, EB, kp);
    await add(app.session.cookie, EA, { address: kp.toSuiAddress() });
    expect((await list(app.session.cookie, EA)).addresses[0]!.ownership).toEqual({ verified: false, verifiedAt: null });
    await add(bob.cookie, EB, { address: kp.toSuiAddress() });
    expect((await list(bob.cookie, EB)).addresses[0]!.ownership.verified).toBe(true);
  });

  it('ownership challenge and verify use the company in the path and record the acting account', async () => {
    const kp = new Ed25519Keypair();
    await attest(app.session.cookie, EA, kp);
    expect(app._db.prepare('SELECT entity_id AS e, initiated_by AS i FROM wallet_ownership_attestation').all())
      .toEqual([{ e: EA, i: TEST_ACCOUNT_EMAIL }]);
    // attesting does not require, and does not create, a registered address
    expect(rows(EA)).toEqual([]);
  });
});

describe('the address list and GET /onboarding/:id', () => {
  it('the list comes only from entity_address: an address seen in events but not bound is absent', async () => {
    addEvent(EA, 'ev1', B);
    await add(app.session.cookie, EA, { address: A });
    const sources = ((await call(app.session.cookie, 'GET', `/onboarding/${EA}`)).json() as { sources: { wallet: string; eventCount: number; isDemoOwned: boolean }[] }).sources;
    expect(sources).toEqual([{ wallet: A, eventCount: 0, isDemoOwned: false, ownership: { verified: false } }]);
  });

  it('counts events per bound address, and marks the demo wallet', async () => {
    addEvent(EA, 'ev1', A); addEvent(EA, 'ev2', A); addEvent(EA, 'ev3', B);
    addEvent(EA, 'ev4', 'not-a-wallet');
    insertEvent(app._db, { id: 'ev5', entityId: EA, rawJson: '{"eventTime":"2026-12-01T00:00:00Z"}' }, Date.now());
    await add(app.session.cookie, EA, { address: A });
    await add(app.session.cookie, EA, { address: DEMO_OWNED_WALLET });
    const body = (await call(app.session.cookie, 'GET', `/onboarding/${EA}`)).json() as { sources: { wallet: string; eventCount: number; isDemoOwned: boolean }[] };
    expect(body.sources.map((s) => [s.wallet, s.eventCount, s.isDemoOwned])).toEqual(
      [[A, 2, false], [DEMO_OWNED_WALLET, 0, true]].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    );
  });

  it('an unbound address disappears from the list; its past events remain', async () => {
    addEvent(EA, 'ev1', A);
    await add(app.session.cookie, EA, { address: A });
    const id = (await list(app.session.cookie, EA)).addresses[0]!.id;
    expect((await call(app.session.cookie, 'DELETE', `/entities/${EA}/addresses/${id}`)).statusCode).toBe(204);
    expect((await list(app.session.cookie, EA)).addresses).toEqual([]);
    const sources = ((await call(app.session.cookie, 'GET', `/onboarding/${EA}`)).json() as { sources: unknown[] }).sources;
    expect(sources).toEqual([]);
    expect(app._db.prepare('SELECT COUNT(*) AS n FROM events WHERE entity_id = ?').get(EA)).toEqual({ n: 1 });
    expect(rows(EA)).toEqual([{ address: A, addedBy: TEST_ACCOUNT_EMAIL, removedAt: expect.any(String) }]);
  });
});

describe('DELETE /entities/:id/addresses/:addressId', () => {
  it('a removed or random address id is 404 ADDRESS_NOT_FOUND', async () => {
    await add(app.session.cookie, EA, { address: A });
    const id = (await list(app.session.cookie, EA)).addresses[0]!.id;
    await call(app.session.cookie, 'DELETE', `/entities/${EA}/addresses/${id}`);
    const again = await call(app.session.cookie, 'DELETE', `/entities/${EA}/addresses/${id}`);
    const random = await call(app.session.cookie, 'DELETE', `/entities/${EA}/addresses/addr_ffffffffffffffff`);
    expect([again.statusCode, code(again)]).toEqual([404, 'ADDRESS_NOT_FOUND']);
    expect(again.body.replace(id, 'X')).toBe(random.body.replace('addr_ffffffffffffffff', 'X'));
  });

  it('own path, foreign object id: a member of A cannot remove B\'s address, and the answer equals a random id', async () => {
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    const EB = await createCompany(bob.cookie, 'Company B');
    await add(bob.cookie, EB, { address: A });
    const foreign = (await list(bob.cookie, EB)).addresses[0]!;
    const res = await call(app.session.cookie, 'DELETE', `/entities/${EA}/addresses/${foreign.id}`);
    const random = await call(app.session.cookie, 'DELETE', `/entities/${EA}/addresses/addr_ffffffffffffffff`);
    expect([res.statusCode, code(res)]).toEqual([404, 'ADDRESS_NOT_FOUND']);
    expect(res.body.replace(foreign.id, 'X')).toBe(random.body.replace('addr_ffffffffffffffff', 'X'));
    expect(rows(EB)).toEqual([{ address: A, addedBy: 'bob@corp.com', removedAt: null }]);
  });
});

describe('isolation between companies (C4)', () => {
  it('two companies can bind the same address and neither can read the other', async () => {
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    const EB = await createCompany(bob.cookie, 'Company B');
    await add(bob.cookie, EB, { address: A, label: 'bob secret' });
    const before = await Promise.all(['addresses', 'members', 'journal'].map((p) => call(app.session.cookie, 'GET', `/entities/${EB}/${p}`)));
    expect((await add(app.session.cookie, EA, { address: A })).statusCode).toBe(201);
    const random = await Promise.all(['addresses', 'members', 'journal'].map((p) => call(app.session.cookie, 'GET', `/entities/ent_ffffffffffffffff/${p}`)));
    const after = await Promise.all(['addresses', 'members', 'journal'].map((p) => call(app.session.cookie, 'GET', `/entities/${EB}/${p}`)));
    for (const r of [...before, ...after]) expect([r.statusCode, code(r)]).toEqual([404, 'ENTITY_NOT_FOUND']);
    expect(after.map((r) => r.body.replace(EB, 'X'))).toEqual(random.map((r) => r.body.replace('ent_ffffffffffffffff', 'X')));
    const mine = await list(app.session.cookie, EA);
    expect(mine.addresses.map((a) => [a.address, a.label, a.addedBy])).toEqual([[A, null, TEST_ACCOUNT_EMAIL]]);
    expect((await call(app.session.cookie, 'POST', `/entities/${EB}/addresses`, { address: B })).statusCode).toBe(404);
    expect(rows(EB)).toEqual([{ address: A, addedBy: 'bob@corp.com', removedAt: null }]);
  });

  it('non-members and anonymous callers get the not-found / 401 responses on all three routes', async () => {
    await add(app.session.cookie, EA, { address: A });
    const id = (await list(app.session.cookie, EA)).addresses[0]!.id;
    const bob = await loginAs(app, { email: 'bob@corp.com' });
    const reqs: [('GET' | 'POST' | 'DELETE'), string, unknown?][] = [
      ['GET', `/entities/${EA}/addresses`], ['POST', `/entities/${EA}/addresses`, { address: B }], ['DELETE', `/entities/${EA}/addresses/${id}`],
    ];
    for (const [m, u, p] of reqs) {
      const stranger = await call(bob.cookie, m, u, p);
      expect([stranger.statusCode, code(stranger)]).toEqual([404, 'ENTITY_NOT_FOUND']);
      const anon = await app.rawInject({ method: m, url: u, ...(p ? { payload: p as object } : {}) });
      expect([anon.statusCode, code(anon)]).toEqual([401, 'UNAUTHENTICATED']);
    }
    expect(rows(EA)).toEqual([{ address: A, addedBy: TEST_ACCOUNT_EMAIL, removedAt: null }]);
  });
});

describe('seedDemoAddresses', () => {
  it('binds the demo wallet and every distinct wallet seen in the company\'s events, once, as seed', async () => {
    addEvent(EA, 'ev1', '0xDEF'); addEvent(EA, 'ev2', '0xdef'); addEvent(EA, 'ev3', B);
    addEvent(EA, 'ev4', 'not-a-wallet');
    insertEvent(app._db, { id: 'ev5', entityId: EA, rawJson: '{"eventTime":"2026-12-01T00:00:00Z"}' }, Date.now());
    const first = seedDemoAddresses(app._db, EA, now());
    expect(seedDemoAddresses(app._db, EA, now())).toEqual({ bound: [], nonCanonical: [] });
    expect(first.nonCanonical).toEqual(['not-a-wallet']);
    const want = [...new Set([DEMO_OWNED_WALLET, normalizeSuiAddress('0xdef'), B, 'not-a-wallet'])].sort();
    expect(rows(EA)).toEqual(want.map((address) => ({ address, addedBy: 'seed', removedAt: null })).sort((a, b) => a.address.localeCompare(b.address)));
  });

  it('a removed address is not re-added by a restart', async () => {
    seedDemoAddresses(app._db, EA, now());
    const l = await list(app.session.cookie, EA);
    for (const a of l.addresses) await call(app.session.cookie, 'DELETE', `/entities/${EA}/addresses/${a.id}`);
    seedDemoAddresses(app._db, EA, now());
    expect((await list(app.session.cookie, EA)).addresses).toEqual([]);
  });

  it('wallets of events ingested after the first run are not bound by a later run', async () => {
    seedDemoAddresses(app._db, EA, now());
    addEvent(EA, 'late', B);
    seedDemoAddresses(app._db, EA, now());
    expect((await list(app.session.cookie, EA)).addresses.map((a) => a.address)).toEqual([DEMO_OWNED_WALLET]);
  });

  it('does nothing for a company that already has an address registered by a member', async () => {
    await add(app.session.cookie, EA, { address: A });
    seedDemoAddresses(app._db, EA, now());
    expect((await list(app.session.cookie, EA)).addresses.map((a) => a.address)).toEqual([A]);
  });

  it('returns nonCanonical = [] when every event wallet is a valid address', async () => {
    addEvent(EA, 'ev1', B);
    const r = seedDemoAddresses(app._db, EA, now());
    expect(r.nonCanonical).toEqual([]);
    expect(r.bound.sort()).toEqual([...new Set([DEMO_OWNED_WALLET, B])].sort());
  });

  it('a blank event wallet is skipped and counted nowhere', async () => {
    addEvent(EA, 'ev1', '   ');
    expect(seedDemoAddresses(app._db, EA, now()).nonCanonical).toEqual([]);
    expect(rows(EA).map((r) => (r as { address: string }).address)).toEqual([DEMO_OWNED_WALLET]);
  });

  it('throws at boot when the demo wallet is not a valid Sui address, binding nothing', async () => {
    expect(() => seedDemoAddresses(app._db, EA, now(), 'not-hex')).toThrow('invalid ONBOARDING_DEMO_WALLET');
    expect(rows(EA)).toEqual([]);
  });
});

describe('the real demo fixture company', () => {
  const FIX = '0xacmeTreasury';
  beforeEach(async () => { await app.close(); app = await buildTestApp(); });

  it('lists the canonical demo wallet and the verbatim fixture wallet, unverified; onboarding shows it with 3 events and not demo-owned', async () => {
    const l = await list(app.session.cookie, TEST_ENTITY_ID);
    expect(l.addresses.map((a) => a.address).sort()).toEqual([DEMO_OWNED_WALLET, FIX].sort());
    expect(l.addresses.every((a) => a.addedBy === 'seed' && !a.ownership.verified)).toBe(true);
    const body = (await call(app.session.cookie, 'GET', `/onboarding/${TEST_ENTITY_ID}`)).json() as { sources: { wallet: string; eventCount: number; isDemoOwned: boolean }[] };
    expect(body.sources.find((s) => s.wallet === FIX)).toMatchObject({ wallet: FIX, eventCount: 3, isDemoOwned: false });
    expect(body.sources.find((s) => s.wallet === DEMO_OWNED_WALLET)).toMatchObject({ eventCount: 0, isDemoOwned: true });
  });

  it('seedDemoAddresses reports the fixture wallet as nonCanonical on a fresh copy of the company', async () => {
    app._db.prepare('DELETE FROM entity_address WHERE entity_id = ?').run(TEST_ENTITY_ID);
    const r = seedDemoAddresses(app._db, TEST_ENTITY_ID, now());
    expect(r.nonCanonical).toEqual([FIX]);
    expect(r.bound).toContain(FIX);
  });

  it('the request path still rejects the same string', async () => {
    const res = await add(app.session.cookie, TEST_ENTITY_ID, { address: FIX });
    expect([res.statusCode, code(res)]).toEqual([400, 'INVALID_ADDRESS']);
  });

  it('the verbatim row can be removed by id and a second seed does not re-add it', async () => {
    const row = (await list(app.session.cookie, TEST_ENTITY_ID)).addresses.find((a) => a.address === FIX)!;
    expect((await call(app.session.cookie, 'DELETE', `/entities/${TEST_ENTITY_ID}/addresses/${row.id}`)).statusCode).toBe(204);
    expect(seedDemoAddresses(app._db, TEST_ENTITY_ID, now())).toEqual({ bound: [], nonCanonical: [] });
    expect((await list(app.session.cookie, TEST_ENTITY_ID)).addresses.map((a) => a.address)).toEqual([DEMO_OWNED_WALLET]);
  });
});
