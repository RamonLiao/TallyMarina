import { describe, it, expect, afterEach } from 'vitest';
import { normalizeAddress } from '@subledger/anchor-svc';
import { loginAs } from './helpers/auth.js';
import { addMember } from '../src/store/tenancyStore.js';
import { insertEntity } from '../src/store/entityStore.js';
import type { TestApp } from './helpers/app.js';
import { buildChainApp, createCompany } from './support/chainApp.js';
import type { FakeChain } from './support/fakeChain.js';

let app: TestApp;
let fake: FakeChain;
afterEach(async () => { await app.close(); });

const tx = (entityId: string, payload: unknown, cookie?: string) =>
  (cookie === undefined ? app.inject : app.rawInject.bind(app))({ method: 'POST', url: `/entities/${entityId}/chain/tx`, payload: payload as object, ...(cookie ? { headers: { cookie } } : {}) } as never);
const code = (r: { json(): unknown }) => (r.json() as { error: { code: string } }).error.code;

describe('chain routes', () => {
  it('all three routes answer 401 without a session', async () => {
    ({ app, fake } = await buildChainApp());
    const id = await createCompany(app);
    for (const [method, url, payload] of [
      ['GET', `/entities/${id}/chain`, undefined],
      ['POST', `/entities/${id}/chain/tx`, { sender: '0x1', intent: { kind: 'createChain' } }],
      ['POST', `/entities/${id}/chain/tx/execute`, { digest: 'd', signature: 's' }],
    ] as const) {
      const r = await app.rawInject({ method, url, ...(payload ? { payload } : {}) });
      expect([r.statusCode, code(r)]).toEqual([401, 'UNAUTHENTICATED']);
    }
    expect(fake.sponsorCalls).toBe(0);
  });

  it('a non-member gets exactly what a missing company gets, on all three routes, and nothing is sponsored', async () => {
    ({ app, fake } = await buildChainApp());
    const id = await createCompany(app);
    const eve = await loginAs(app, { email: 'eve@corp.test' });
    const reqs = (entity: string) => [
      { method: 'GET', url: `/entities/${entity}/chain` },
      { method: 'POST', url: `/entities/${entity}/chain/tx`, payload: { sender: eve.signer.address, intent: { kind: 'createChain' } } },
      { method: 'POST', url: `/entities/${entity}/chain/tx/execute`, payload: { digest: 'd', signature: 's' } },
    ] as const;
    const stranger = await Promise.all(reqs(id).map((r) => app.rawInject({ ...r, headers: { cookie: eve.cookie } } as never)));
    const missing = await Promise.all(reqs('ent_doesnotexist').map((r) => app.rawInject({ ...r, headers: { cookie: eve.cookie } } as never)));
    for (let i = 0; i < 3; i++) {
      expect(stranger[i]!.statusCode).toBe(404);
      expect(stranger[i]!.body.replace(id, 'X')).toBe(missing[i]!.body.replace('ent_doesnotexist', 'X'));
    }
    expect(fake.sponsorCalls).toBe(0);
  });

  it('enable the chain over HTTP: prepare -> execute -> GET shows it', async () => {
    ({ app, fake } = await buildChainApp());
    const id = await createCompany(app);
    expect((await app.inject({ method: 'GET', url: `/entities/${id}/chain` })).json()).toMatchObject({ enabled: false });
    const prepared = await tx(id, { sender: app.session.signer.address, intent: { kind: 'createChain' } });
    expect(prepared.statusCode).toBe(200);
    const { bytes, digest } = prepared.json() as { bytes: string; digest: string };
    expect([typeof bytes, typeof digest]).toEqual(['string', 'string']);
    const done = await app.inject({ method: 'POST', url: `/entities/${id}/chain/tx/execute`, payload: { digest, signature: 'sig' } });
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ status: 'SUCCEEDED', anchor: null, chain: { enabled: true } });
    const got = (await app.inject({ method: 'GET', url: `/entities/${id}/chain` })).json() as { enabled: boolean; signers: { memberEmail: string }[] };
    expect([got.enabled, got.signers.map((s) => s.memberEmail)]).toEqual([true, ['test@example.com']]);
  });

  it('a transaction that never lands is 202 { status: SUBMITTED }', async () => {
    ({ app, fake } = await buildChainApp());
    const id = await createCompany(app);
    const { digest } = (await tx(id, { sender: app.session.signer.address, intent: { kind: 'createChain' } })).json() as { digest: string };
    fake.nextExecute('neverLands');
    const r = await app.inject({ method: 'POST', url: `/entities/${id}/chain/tx/execute`, payload: { digest, signature: 'sig' } });
    expect([r.statusCode, r.json()]).toEqual([202, { status: 'SUBMITTED' }]);
  });

  it('an on-chain abort is 409 CHAIN_TX_ABORTED carrying the reason', async () => {
    ({ app, fake } = await buildChainApp());
    const id = await createCompany(app);
    const { digest } = (await tx(id, { sender: app.session.signer.address, intent: { kind: 'createChain' } })).json() as { digest: string };
    fake.nextExecute('aborts', 'EWrongVersion');
    const r = await app.inject({ method: 'POST', url: `/entities/${id}/chain/tx/execute`, payload: { digest, signature: 'sig' } });
    expect([r.statusCode, code(r)]).toEqual([409, 'CHAIN_TX_ABORTED']);
    expect((r.json() as { error: { message: string } }).error.message).toContain('EWrongVersion');
  });

  it('with no sponsor configured the app is up, reads work, and every write is 503 SPONSOR_UNAVAILABLE', async () => {
    ({ app, fake } = await buildChainApp({ sponsor: null }));
    const id = await createCompany(app);
    expect((await app.inject({ method: 'GET', url: `/entities/${id}/chain` })).statusCode).toBe(200);
    const r = await tx(id, { sender: app.session.signer.address, intent: { kind: 'createChain' } });
    expect([r.statusCode, code(r)]).toEqual([503, 'SPONSOR_UNAVAILABLE']);
    expect(fake.sponsorCalls).toBe(0);
    expect(fake.chainIds()).toEqual([]);
  });

  it('a sender that is not the session account\'s credential is 403 CREDENTIAL_NOT_OWNED', async () => {
    ({ app, fake } = await buildChainApp());
    const id = await createCompany(app);
    const eve = await loginAs(app, { email: 'eve@corp.test' });
    const r = await tx(id, { sender: eve.signer.address, intent: { kind: 'createChain' } });
    expect([r.statusCode, code(r)]).toEqual([403, 'CREDENTIAL_NOT_OWNED']);
    expect(fake.sponsorCalls).toBe(0);
  });
});

describe('chain view: addCandidates / anchorVotesNeeded over HTTP', () => {
  it('a member sees the candidates; a non-member gets exactly what a missing company gets; other companies\' credentials never show', async () => {
    ({ app, fake } = await buildChainApp());
    const id = await createCompany(app);
    const { digest } = (await tx(id, { sender: app.session.signer.address, intent: { kind: 'createChain' } })).json() as { digest: string };
    await app.inject({ method: 'POST', url: `/entities/${id}/chain/tx/execute`, payload: { digest, signature: 'sig' } });
    const bob = await loginAs(app, { email: 'bob@corp.test' });
    const eve = await loginAs(app, { email: 'eve@corp.test' });
    addMember(app._db, id, bob.accountId, 1);
    insertEntity(app._db, { id: 'other-co', displayName: 'Other', chainObjectId: null, originalPackageId: null });
    addMember(app._db, 'other-co', eve.accountId, 1);

    const mine = (await app.inject({ method: 'GET', url: `/entities/${id}/chain` })).json() as {
      addCandidates: { address: string; memberEmail: string }[]; anchorVotesNeeded: number | null;
    };
    expect(mine.addCandidates.map((c) => [c.address, c.memberEmail])).toEqual([[normalizeAddress(bob.signer.address), 'bob@corp.test']]);
    expect(mine.anchorVotesNeeded).toBe(1);

    const stranger = await app.rawInject({ method: 'GET', url: `/entities/${id}/chain`, headers: { cookie: eve.cookie } });
    const missing = await app.rawInject({ method: 'GET', url: '/entities/ent_doesnotexist/chain', headers: { cookie: eve.cookie } });
    expect(stranger.statusCode).toBe(404);
    expect(stranger.body.replace(id, 'X')).toBe(missing.body.replace('ent_doesnotexist', 'X'));
    expect(stranger.body).not.toContain('addCandidates');
    expect(JSON.stringify(mine)).not.toContain(eve.signer.address.slice(2));
  });
});
