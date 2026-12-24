import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { TestApp } from './helpers/app.js';
import { buildChainApp, createCompany } from './support/chainApp.js';
import type { FakeChain } from './support/fakeChain.js';

let app: TestApp;
let fake: FakeChain;
let id: string;
let sender: string;

// The company has a working chain, so a request that got past validation WOULD be sponsored; that is what the counter proves cannot happen.
beforeAll(async () => {
  ({ app, fake } = await buildChainApp());
  id = await createCompany(app);
  sender = app.session.signer.address;
  const { digest } = (await app.inject({ method: 'POST', url: `/entities/${id}/chain/tx`, payload: { sender, intent: { kind: 'createChain' } } })).json() as { digest: string };
  expect((await app.inject({ method: 'POST', url: `/entities/${id}/chain/tx/execute`, payload: { digest, signature: 's' } })).statusCode).toBe(200);
});
afterAll(async () => { await app.close(); });

const post = (suffix: string, payload: unknown) => app.inject({ method: 'POST', url: `/entities/${id}/chain/${suffix}`, payload: payload as object });
const long = 'x'.repeat(10_000);
const deep = (n: number): unknown => (n === 0 ? 1 : { a: deep(n - 1) });

const badIntents: [string, unknown][] = [
  ['no intent', undefined],
  ['null intent', null],
  ['string intent', 'createChain'],
  ['array intent', [{ kind: 'createChain' }]],
  ['empty intent', {}],
  ['unknown kind', { kind: 'dropTables' }],
  ['kind not a string', { kind: 5 }],
  ['kind with prototype key', { kind: '__proto__' }],
  ['addSigner without address', { kind: 'proposeAddSigner' }],
  ['addSigner address not a string', { kind: 'proposeAddSigner', credentialAddress: 5 }],
  ['addSigner address nested', { kind: 'proposeAddSigner', credentialAddress: { a: { b: 1 } } }],
  ['addSigner address not hex', { kind: 'proposeAddSigner', credentialAddress: '0xZZ' }],
  ['addSigner address too long', { kind: 'proposeAddSigner', credentialAddress: long }],
  ['addSigner address empty', { kind: 'proposeAddSigner', credentialAddress: '' }],
  ['remove address 65 digits', { kind: 'proposeRemoveSigner', address: '0x' + '1'.repeat(65) }],
  ['thresholds missing', { kind: 'proposeSetThresholds', admin: 2 }],
  ['thresholds strings', { kind: 'proposeSetThresholds', admin: '2', anchor: '1' }],
  ['admin below 2', { kind: 'proposeSetThresholds', admin: 1, anchor: 1 }],
  ['anchor zero', { kind: 'proposeSetThresholds', admin: 2, anchor: 0 }],
  ['threshold above 32', { kind: 'proposeSetThresholds', admin: 33, anchor: 1 }],
  ['threshold fraction', { kind: 'proposeSetThresholds', admin: 2.5, anchor: 1 }],
  ['threshold negative', { kind: 'proposeSetThresholds', admin: -2, anchor: 1 }],
  ['threshold huge', { kind: 'proposeSetThresholds', admin: 1e308, anchor: 1 }],
  ['approve without id', { kind: 'approve' }],
  ['approve id letters', { kind: 'approve', proposalId: 'abc' }],
  ['approve id negative', { kind: 'approve', proposalId: '-1' }],
  ['approve id fraction', { kind: 'approve', proposalId: '1.5' }],
  ['approve id hex', { kind: 'approve', proposalId: '0x10' }],
  ['approve id full-width digits', { kind: 'approve', proposalId: '１２' }],
  ['approve id number not string', { kind: 'approve', proposalId: 1 }],
  ['approve id above u64', { kind: 'approve', proposalId: '18446744073709551616' }],
  ['approve id 10k chars', { kind: 'approve', proposalId: '1'.repeat(10_000) }],
  ['approve id object', { kind: 'approve', proposalId: { $gt: '' } }],
  ['veto id array', { kind: 'veto', proposalId: ['1'] }],
  ['prune id empty', { kind: 'prune', proposalId: '' }],
  ['extra key on createChain', { kind: 'createChain', chainObjectId: '0x1' }],
  ['extra key on approve (client-supplied package)', { kind: 'approve', proposalId: '1', packageId: '0x2' }],
  ['deeply nested junk', { kind: 'createChain', x: deep(5000) }],
];

describe('the chain write routes never sponsor anything malformed', () => {
  for (const [name, intent] of badIntents) {
    it(`intent: ${name} -> 400, sponsor not called`, async () => {
      const before = fake.sponsorCalls;
      const r = await post('tx', { sender, intent });
      expect(r.statusCode).toBe(400);
      expect((r.json() as { error: { code: string } }).error.code).toBe('VALIDATION');
      expect(fake.sponsorCalls).toBe(before);
    });
  }

  const badBodies: [string, unknown][] = [
    ['no body', undefined],
    ['null body', null],
    ['array body', []],
    ['sender missing', { intent: { kind: 'createChain' } }],
    ['sender not a string', { sender: 7, intent: { kind: 'createChain' } }],
    ['sender object', { sender: { a: 1 }, intent: { kind: 'createChain' } }],
    ['sender 10k chars', { sender: long, intent: { kind: 'createChain' } }],
    ['sender not an address', { sender: 'hello', intent: { kind: 'createChain' } }],
    ['extra top-level key (a client-built transaction)', { sender, intent: { kind: 'createChain' }, txBytes: 'AAAA' }],
  ];
  for (const [name, body] of badBodies) {
    it(`body: ${name} -> 400, sponsor not called`, async () => {
      const before = fake.sponsorCalls;
      const r = await app.inject({ method: 'POST', url: `/entities/${id}/chain/tx`, ...(body === undefined ? {} : { payload: body as object }) });
      expect(r.statusCode).toBe(400);
      expect(fake.sponsorCalls).toBe(before);
    });
  }

  const badExecute: [string, unknown][] = [
    ['no body', undefined],
    ['digest missing', { signature: 's' }],
    ['signature missing', { digest: 'd' }],
    ['digest not a string', { digest: 5, signature: 's' }],
    ['digest object', { digest: { $ne: 1 }, signature: 's' }],
    ['digest 10k chars', { digest: long, signature: 's' }],
    ['signature 10k+ chars', { digest: 'd', signature: 'x'.repeat(9000) }],
    ['empty strings', { digest: '', signature: '' }],
    ['extra key', { digest: 'd', signature: 's', sender: '0x1' }],
  ];
  for (const [name, body] of badExecute) {
    it(`execute: ${name} -> 400, sponsor execute not called`, async () => {
      const before = fake.executeCalls;
      const r = await app.inject({ method: 'POST', url: `/entities/${id}/chain/tx/execute`, ...(body === undefined ? {} : { payload: body as object }) });
      expect(r.statusCode).toBe(400);
      expect(fake.executeCalls).toBe(before);
    });
  }

  it('a well-formed but never-prepared digest is 404, not a sponsor call', async () => {
    const before = fake.executeCalls;
    const r = await post('tx/execute', { digest: 'Nope', signature: 's' });
    expect([r.statusCode, (r.json() as { error: { code: string } }).error.code]).toEqual([404, 'UNKNOWN_CHAIN_TX']);
    expect(fake.executeCalls).toBe(before);
  });
});
