import { describe, it, expect, afterEach } from 'vitest';
import { loginAs } from './helpers/auth.js';
import type { TestApp } from './helpers/app.js';
import { buildChainApp, createCompany } from './support/chainApp.js';
import type { FakeChain } from './support/fakeChain.js';
import { revokeCredential } from '../src/store/authStore.js';
import { createSession, SESSION_COOKIE } from '../src/auth/session.js';

// A member who is an on-chain signer (or about to become one) cannot be removed from the company or leave it:
// otherwise a stolen account could remove the only other signer, who then could not get in to veto it (design R6).

let app: TestApp;
let fake: FakeChain;
afterEach(async () => { await app.close(); });

type Person = Awaited<ReturnType<typeof loginAs>>;
const code = (r: { json(): unknown }) => (r.json() as { error: { code: string } }).error.code;
const message = (r: { json(): unknown }) => (r.json() as { error: { message: string } }).error.message;
const call = (cookie: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
  app.rawInject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
const members = (eid: string) => (app._db.prepare('SELECT account_id AS id FROM membership WHERE entity_id = ?').all(eid) as { id: string }[]).map((r) => r.id);
const del = (cookie: string, eid: string, accountId: string) => call(cookie, 'DELETE', `/entities/${eid}/members/${accountId}`);

/** Runs one chain intent as the default session account (alice) through the real routes. */
async function chainTx(eid: string, sender: string, intent: object, cookie = app.session.cookie): Promise<void> {
  const p = await call(cookie, 'POST', `/entities/${eid}/chain/tx`, { sender, intent });
  if (p.statusCode !== 200) throw new Error(`prepare failed: ${p.statusCode} ${p.body}`);
  const { digest } = p.json() as { digest: string };
  const x = await call(cookie, 'POST', `/entities/${eid}/chain/tx/execute`, { digest, signature: 'sig' });
  if (x.statusCode !== 200) throw new Error(`execute failed: ${x.statusCode} ${x.body}`);
}
async function invited(eid: string, email: string): Promise<Person> {
  await call(app.session.cookie, 'POST', `/entities/${eid}/invitations`, { email });
  return loginAs(app, { email });
}
/** alice (default session) enabled the chain; bob is a member and his address is on the chain list. */
async function aliceAndSignerBob() {
  ({ app, fake } = await buildChainApp());
  const eid = await createCompany(app);
  await chainTx(eid, app.session.signer.address, { kind: 'createChain' });
  const bob = await invited(eid, 'bob@corp.test');
  await chainTx(eid, app.session.signer.address, { kind: 'proposeAddSigner', credentialAddress: bob.signer.address });
  return { eid, bob };
}

describe('a signer cannot be removed from the company until removed on chain', () => {
  it('admin removal of a member whose address is on the chain list is 409 MEMBER_IS_SIGNER and the member stays', async () => {
    const { eid, bob } = await aliceAndSignerBob();
    const r = await del(app.session.cookie, eid, bob.accountId);
    expect([r.statusCode, code(r)]).toEqual([409, 'MEMBER_IS_SIGNER']);
    expect(message(r)).toMatch(/is a signer of the company chain/);
    expect(members(eid)).toContain(bob.accountId);
    expect((app._db.prepare("SELECT COUNT(*) AS n FROM membership_log WHERE entity_id = ? AND action IN ('remove','leave')").get(eid) as { n: number }).n).toBe(0);
  });

  it('leaving is refused the same way', async () => {
    const { eid, bob } = await aliceAndSignerBob();
    const r = await del(bob.cookie, eid, bob.accountId);
    expect([r.statusCode, code(r)]).toEqual([409, 'MEMBER_IS_SIGNER']);
    expect(members(eid)).toContain(bob.accountId);
  });

  it('the member code decides, not the credential table: a revoked credential whose address is still on the list is still protected', async () => {
    const { eid, bob } = await aliceAndSignerBob();
    expect(revokeCredential(app._db, bob.accountId, bob.signer.address, app._auth.now())).toBe(true);
    const r = await del(app.session.cookie, eid, bob.accountId);
    expect([r.statusCode, code(r)]).toEqual([409, 'MEMBER_IS_SIGNER']);
    expect(members(eid)).toContain(bob.accountId);
  });

  it('a member who is not a signer is removed as before, even when the chain is enabled', async () => {
    const { eid } = await aliceAndSignerBob();
    const carol = await invited(eid, 'carol@corp.test');
    const r = await del(app.session.cookie, eid, carol.accountId);
    expect(r.statusCode).toBe(204);
    expect(members(eid)).not.toContain(carol.accountId);
  });

  it('once every address of the member is removed on chain, removal succeeds', async () => {
    const { eid, bob } = await aliceAndSignerBob();
    expect((await del(app.session.cookie, eid, bob.accountId)).statusCode).toBe(409);
    // bob is recused from his own removal, so alice alone meets the count; the chain then waits out the removal delay (3 days).
    const sender = app.session.signer.address;
    await chainTx(eid, sender, { kind: 'proposeRemoveSigner', address: bob.signer.address });
    const view = (await call(app.session.cookie, 'GET', `/entities/${eid}/chain`)).json() as { proposals: { id: string }[] };
    expect((await del(app.session.cookie, eid, bob.accountId)).statusCode).toBe(409); // still on the list while the removal is pending
    app._auth.advance(3 * 86_400_000 + 1000);
    const fresh = `${SESSION_COOKIE}=${createSession(app._db, app.session.accountId, app._auth.now()).token}`; // the old session timed out meanwhile
    await chainTx(eid, sender, { kind: 'executeMatured', proposalId: view.proposals[0]!.id }, fresh);
    expect(fake.stateOf(fake.chainIds()[0]!).signers.map((s) => s.address)).not.toContain(bob.signer.address);
    const r = await del(fresh, eid, bob.accountId);
    expect(r.statusCode).toBe(204);
    expect(members(eid)).not.toContain(bob.accountId);
  });

  it('an OPEN proposal to add the member as a signer also blocks removal and leaving, and the message says it is pending', async () => {
    const { eid } = await aliceAndSignerBob();
    const carol = await invited(eid, 'carol@corp.test');
    // alice + bob are signers, threshold 2: alice's proposal stays open
    await chainTx(eid, app.session.signer.address, { kind: 'proposeAddSigner', credentialAddress: carol.signer.address });
    const rm = await del(app.session.cookie, eid, carol.accountId);
    expect([rm.statusCode, code(rm)]).toEqual([409, 'MEMBER_IS_SIGNER']);
    expect(message(rm)).toMatch(/pending/i);
    const leave = await del(carol.cookie, eid, carol.accountId);
    expect([leave.statusCode, code(leave)]).toEqual([409, 'MEMBER_IS_SIGNER']);
    expect(members(eid)).toContain(carol.accountId);
  });

  it('a signer addition prepared but not yet executed also blocks removal and leaving, with a message saying so', async () => {
    const { eid } = await aliceAndSignerBob();
    const carol = await invited(eid, 'carol@corp.test');
    const p = await call(app.session.cookie, 'POST', `/entities/${eid}/chain/tx`, { sender: app.session.signer.address, intent: { kind: 'proposeAddSigner', credentialAddress: carol.signer.address } });
    expect(p.statusCode).toBe(200);                       // prepared, not signed: nothing about carol is on chain yet
    const rm = await del(app.session.cookie, eid, carol.accountId);
    expect([rm.statusCode, code(rm)]).toEqual([409, 'MEMBER_IS_SIGNER']);
    expect(message(rm)).toMatch(/being signed or submitted/);
    const leave = await del(carol.cookie, eid, carol.accountId);
    expect([leave.statusCode, code(leave)]).toEqual([409, 'MEMBER_IS_SIGNER']);
    expect(members(eid)).toContain(carol.accountId);
  });

  it('a chain that cannot be read is never "not a signer": 5xx and the member stays', async () => {
    const { eid, bob } = await aliceAndSignerBob();
    fake.breakReads({ state: true });
    const r = await del(app.session.cookie, eid, bob.accountId);
    expect(r.statusCode).toBeGreaterThanOrEqual(500);
    expect(code(r)).toBe('CHAIN_UNREACHABLE');
    const leave = await del(bob.cookie, eid, bob.accountId);
    expect(leave.statusCode).toBeGreaterThanOrEqual(500);
    expect(members(eid)).toContain(bob.accountId);
  });

  it('a company without a chain behaves as in 1a and never reads the chain', async () => {
    ({ app, fake } = await buildChainApp());
    const eid = await createCompany(app);
    const bob = await invited(eid, 'bob@corp.test');
    const r = await del(app.session.cookie, eid, bob.accountId);
    expect(r.statusCode).toBe(204);
    const carol = await invited(eid, 'carol@corp.test');
    expect((await del(carol.cookie, eid, carol.accountId)).statusCode).toBe(204);
    expect(fake.stateReads).toBe(0);
  });

  it('answers do not reveal signer status to non-members: a stranger gets what a missing company gets', async () => {
    const { eid, bob } = await aliceAndSignerBob();
    const eve = await loginAs(app, { email: 'eve@corp.test' });
    const reads = fake.stateReads;
    const real = await del(eve.cookie, eid, bob.accountId);
    const missing = await del(eve.cookie, 'ent_doesnotexist', bob.accountId);
    expect(real.statusCode).toBe(404);
    expect(real.body.replace(eid, 'X')).toBe(missing.body.replace('ent_doesnotexist', 'X'));
    expect(fake.stateReads).toBe(reads);
    expect(members(eid)).toContain(bob.accountId);
  });

  it('a target that is not a member is MEMBER_NOT_FOUND with no chain read, whether or not that account is a signer elsewhere', async () => {
    const { eid } = await aliceAndSignerBob();
    const reads = fake.stateReads;
    const r = await del(app.session.cookie, eid, 'acc_0000000000000000');
    expect([r.statusCode, code(r)]).toEqual([404, 'MEMBER_NOT_FOUND']);
    expect(fake.stateReads).toBe(reads);
  });
});
