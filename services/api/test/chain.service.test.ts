import { describe, it, expect } from 'vitest';
import { deriveEntityRef, normalizeAddress } from '@subledger/anchor-svc';
import { ApiError } from '../src/http/errors.js';
import {
  executeChainTx, getChainView, prepareChainTx, reconcileEntity, RATE_PER_ACCOUNT, RATE_PER_ENTITY,
  type ClientIntent, type ChainViewDTO,
  LANDING_GRACE_MS,
} from '../src/chain/chainService.js';
import { deriveMemberRef } from '../src/chain/memberRef.js';
import { unavailableSponsor } from '../src/chain/enokiSponsor.js';
import { getChainTx, type ChainTxRow } from '../src/store/chainTxStore.js';
import { getEntity } from '../src/store/entityStore.js';
import { revokeCredential } from '../src/store/authStore.js';
import { DAY, HOUR, PKG, ORIGINAL_PKG, makeHarness, type Harness, type Person } from './support/chainHarness.js';

const E = 'co-1';
const hexOf = (b: Uint8Array) => Buffer.from(b).toString('hex');

async function fails(p: Promise<unknown>): Promise<{ status: number; code: string }> {
  try { await p; } catch (e) {
    if (e instanceof ApiError) return { status: e.statusCode, code: e.code };
    throw e;
  }
  throw new Error('expected the call to be refused');
}

const prep = (h: Harness, p: Person, intent: ClientIntent, o: { entityId?: string; sender?: string } = {}) =>
  prepareChainTx(h.deps, { entityId: o.entityId ?? E, accountId: p.accountId, sender: o.sender ?? p.signers[0]!.address, intent });
const exec = (h: Harness, p: Person, digest: string, entityId = E) =>
  executeChainTx(h.deps, { entityId, accountId: p.accountId, digest, signature: 'sig' });
async function run(h: Harness, p: Person, intent: ClientIntent) {
  const { digest } = await prep(h, p, intent);
  return exec(h, p, digest);
}
const view = (h: Harness, p: Person, entityId = E) => getChainView(h.deps, entityId, p.accountId);
const row = (h: Harness, digest: string): ChainTxRow => getChainTx(h.db, digest)!;
const chainId = (h: Harness) => getEntity(h.db, E)!.chainObjectId!;

/** A company with its chain enabled by alice. */
async function enabled() {
  const h = makeHarness();
  h.company(E);
  const alice = h.person('alice'); h.join(E, alice);
  await run(h, alice, { kind: 'createChain' });
  return { h, alice };
}
/** alice + bob both on the chain list (alice was the only signer, so adding bob executed at once). */
async function twoPeople() {
  const { h, alice } = await enabled();
  const bob = h.person('bob'); h.join(E, bob);
  await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: bob.signers[0]!.address });
  return { h, alice, bob };
}
const proposalIds = (v: ChainViewDTO) => v.proposals.map((p) => p.id);

describe('enabling the company chain', () => {
  it('prepare records an AWAITING_SIGNATURE row; execute writes the chain id, who enabled it and by which digest', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const { bytes, digest } = await prep(h, alice, { kind: 'createChain' });
    expect(bytes).toBeTruthy();
    const r = row(h, digest);
    expect([r.status, r.entityId, r.accountId, r.sender, r.abortCode]).toEqual(['AWAITING_SIGNATURE', E, 'alice', normalizeAddress(alice.signers[0]!.address), null]);
    expect(getEntity(h.db, E)!.chainObjectId).toBeNull();

    const res = await exec(h, alice, digest);
    expect(res.status).toBe('SUCCEEDED');
    const ent = h.db.prepare('SELECT * FROM entities WHERE id = ?').get(E) as Record<string, string>;
    expect(ent.chain_object_id).toBe(h.fake.chainIds()[0]);
    expect([ent.chain_enabled_by, ent.chain_enabled_digest, ent.original_package_id]).toEqual(['alice', digest, ORIGINAL_PKG]);
    expect(ent.chain_enabled_at).toBe(new Date(h.clock.ms).toISOString());
    expect(row(h, digest).status).toBe('SUCCEEDED');
    // What went on chain is derived from the server's data: the entity code and this person's member code.
    const st = h.fake.stateOf(ent.chain_object_id!);
    expect(hexOf(st.entityRef)).toBe(hexOf(deriveEntityRef(E)));
    expect(hexOf(st.signers[0]!.memberRef)).toBe(hexOf(deriveMemberRef(E, 'alice')));
    if (res.status === 'SUCCEEDED') expect(res.chain.signers.map((s) => s.memberAccountId)).toEqual(['alice']);
  });

  it('a landed chain whose event does not match is not adopted: wrong entity_ref', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const { digest } = await prep(h, alice, { kind: 'createChain' });
    h.fake.tamperNextCreate({ entityRef: deriveEntityRef('some-other-company') });
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(getEntity(h.db, E)!.chainObjectId).toBeNull();
  });

  it('not adopted: creator is not the member\'s credential', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const stranger = h.person('mallory');
    const { digest } = await prep(h, alice, { kind: 'createChain' });
    h.fake.tamperNextCreate({ creator: stranger.signers[0]!.address });
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(getEntity(h.db, E)!.chainObjectId).toBeNull();
  });

  it('not adopted: the creator is another unrevoked credential of the same member, not the one the transaction was prepared for', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const other = h.credential(alice);
    const { digest } = await prep(h, alice, { kind: 'createChain' });
    h.fake.tamperNextCreate({ creator: other });
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(getEntity(h.db, E)!.chainObjectId).toBeNull();
  });

  it('not adopted: the transaction that landed under this digest was sent by someone else', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const { digest } = await prep(h, alice, { kind: 'createChain' });
    h.fake.tamperNextCreate({ outcomeSender: h.person('mallory').signers[0]!.address });
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(getEntity(h.db, E)!.chainObjectId).toBeNull();
  });

  it('not adopted: the credential was revoked between prepare and execute', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const { digest } = await prep(h, alice, { kind: 'createChain' });
    revokeCredential(h.db, 'alice', alice.signers[0]!.address, h.clock.ms);
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(getEntity(h.db, E)!.chainObjectId).toBeNull();
  });

  it('not adopted: the member code on the new chain is not this member\'s', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const { digest } = await prep(h, alice, { kind: 'createChain' });
    h.fake.tamperNextCreate({ memberRef: deriveMemberRef(E, 'someone-else') });
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(getEntity(h.db, E)!.chainObjectId).toBeNull();
  });

  it('a chain whose creator left the company before it landed is not adopted (reconcile path), and a remaining member can still enable one', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const bob = h.person('bob'); h.join(E, bob);
    const { digest } = await prep(h, alice, { kind: 'createChain' });
    h.fake.nextExecute('neverLands');
    expect(await exec(h, alice, digest)).toEqual({ status: 'SUBMITTED' });
    h.db.prepare('DELETE FROM membership WHERE entity_id = ? AND account_id = ?').run(E, 'alice');   // bob removes alice
    h.fake.landNow(digest);
    expect((await view(h, bob)).enabled).toBe(false);
    expect(getEntity(h.db, E)!.chainObjectId).toBeNull();
    // the same through the late-adoption lookup of a written-off record
    h.clock.ms += h.deps.cfg.chainTxTtlSeconds * 1000 + 1;
    expect((await view(h, bob)).enabled).toBe(false);
    expect(getEntity(h.db, E)!.chainObjectId).toBeNull();
    expect((await run(h, bob, { kind: 'createChain' })).status).toBe('SUCCEEDED');
    expect(getEntity(h.db, E)!.chainObjectId).not.toBeNull();
    expect(h.db.prepare('SELECT chain_enabled_by AS by FROM entities WHERE id = ?').get(E)).toEqual({ by: 'bob' });
  });

  it('a chain whose creator left the company while the execute call was waiting is not adopted (execute path)', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const bob = h.person('bob'); h.join(E, bob);
    const { digest } = await prep(h, alice, { kind: 'createChain' });
    const inner = h.deps.chain;
    const deps = { ...h.deps, chain: { ...inner, getTxOutcome: async (d: string, pkg: string, o?: { timeoutMs?: number }) => {
      h.db.prepare('DELETE FROM membership WHERE entity_id = ? AND account_id = ?').run(E, 'alice');   // removed while we wait
      return inner.getTxOutcome(d, pkg, o);
    } } };
    expect(await fails(executeChainTx(deps, { entityId: E, accountId: 'alice', digest, signature: 'sig' }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(getEntity(h.db, E)!.chainObjectId).toBeNull();
    expect((await run(h, bob, { kind: 'createChain' })).status).toBe('SUCCEEDED');
  });

  it('createChain on a company that already has its chain is CHAIN_ALREADY_PROVISIONED and nothing is sponsored', async () => {
    const { h, alice } = await enabled();
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'createChain' }))).toEqual({ status: 409, code: 'CHAIN_ALREADY_PROVISIONED' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('two members race to enable: the second landed chain is not adopted and cannot replace the first', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const bob = h.person('bob'); h.join(E, bob);
    const a = await prep(h, alice, { kind: 'createChain' });
    const b = await prep(h, bob, { kind: 'createChain' });
    await exec(h, alice, a.digest);
    const first = getEntity(h.db, E)!.chainObjectId;
    expect(await fails(exec(h, bob, b.digest))).toEqual({ status: 409, code: 'CHAIN_ALREADY_PROVISIONED' });
    expect(getEntity(h.db, E)!.chainObjectId).toBe(first);
    expect(h.db.prepare('SELECT chain_enabled_by AS by FROM entities WHERE id = ?').get(E)).toEqual({ by: 'alice' });
    expect(h.fake.chainIds()).toHaveLength(2);
  });

  it('only the original package id filters events and only the current package id is a call target', async () => {
    const { h, alice } = await enabled();
    const { digest } = await prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    await exec(h, alice, digest);
    expect(h.sponsorLog.at(-1)!.allowedMoveCallTargets).toEqual([`${PKG}::audit_anchor::propose_set_thresholds`]);
    expect(h.outcomeLog.at(-1)).toEqual({ digest, pkg: ORIGINAL_PKG });
  });
});

describe('who may get a transaction sponsored (C4)', () => {
  it('a non-member is refused like a missing company, nothing sponsored', async () => {
    const { h } = await enabled();
    const eve = h.person('eve');
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, eve, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 }))).toEqual({ status: 404, code: 'ENTITY_NOT_FOUND' });
    expect(await fails(prep(h, eve, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 }, { entityId: 'no-such' }))).toEqual({ status: 404, code: 'ENTITY_NOT_FOUND' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('a sender that is not an unrevoked credential of the account is CREDENTIAL_NOT_OWNED, nothing sponsored', async () => {
    const { h, alice } = await enabled();
    const eve = h.person('eve');
    const before = h.fake.sponsorCalls;
    // someone else's credential
    expect(await fails(prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 }, { sender: eve.signers[0]!.address })))
      .toEqual({ status: 403, code: 'CREDENTIAL_NOT_OWNED' });
    // revoked
    const second = h.credential(alice);
    revokeCredential(h.db, 'alice', second, h.clock.ms);
    expect(await fails(prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 }, { sender: second })))
      .toEqual({ status: 403, code: 'CREDENTIAL_NOT_OWNED' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('a credential that is not on the chain list is NOT_A_SIGNER, nothing sponsored', async () => {
    const { h, alice } = await enabled();
    const second = h.credential(alice); // alice's, unrevoked, but never proposed onto the list
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 }, { sender: second })))
      .toEqual({ status: 403, code: 'NOT_A_SIGNER' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('chain intents on a company without a chain are CHAIN_NOT_PROVISIONED', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    expect(await fails(prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 }))).toEqual({ status: 409, code: 'CHAIN_NOT_PROVISIONED' });
    expect(h.fake.sponsorCalls).toBe(0);
  });

  it('proposeAnchor for a snapshot the company does not have: 404 SNAPSHOT_NOT_FOUND, nothing sponsored (anchoring cases: chain.anchor.test)', async () => {
    const { h, alice } = await enabled();
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).toEqual({ status: 404, code: 'SNAPSHOT_NOT_FOUND' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('Enoki failing while sponsoring is 503 SPONSOR_UNAVAILABLE and no record is written', async () => {
    const { h, alice } = await enabled();
    const rows = () => (h.db.prepare('SELECT COUNT(*) AS n FROM chain_tx').get() as { n: number }).n;
    const n = rows();
    h.fake.failNextSponsor();
    expect(await fails(prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 }))).toEqual({ status: 503, code: 'SPONSOR_UNAVAILABLE' });
    expect(rows()).toBe(n);
  });

  it('with no sponsor configured (the refusing port) chain writes are 503 and the chain is untouched', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const deps = { ...h.deps, sponsor: unavailableSponsor };
    expect(await fails(prepareChainTx(deps, { entityId: E, accountId: 'alice', sender: alice.signers[0]!.address, intent: { kind: 'createChain' } })))
      .toEqual({ status: 503, code: 'SPONSOR_UNAVAILABLE' });
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM chain_tx').get() as { n: number }).n).toBe(0);
  });
});

describe('proposeAddSigner only names credentials of this company\'s members', () => {
  it('refuses a stranger\'s credential, a revoked one and an unknown address', async () => {
    const { h, alice } = await enabled();
    const eve = h.person('eve');                                   // not a member of E
    const bob = h.person('bob'); h.join(E, bob);
    const revoked = h.credential(bob); revokeCredential(h.db, 'bob', revoked, h.clock.ms);
    const before = h.fake.sponsorCalls;
    for (const credentialAddress of [eve.signers[0]!.address, revoked, '0x' + '9'.repeat(64)]) {
      expect(await fails(prep(h, alice, { kind: 'proposeAddSigner', credentialAddress }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    }
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('the member code sent on chain is the one of the account that owns the credential', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: bob.signers[0]!.address });
    const st = h.fake.stateOf(chainId(h));
    const entry = st.signers.find((s) => s.address === normalizeAddress(bob.signers[0]!.address))!;
    expect(hexOf(entry.memberRef)).toBe(hexOf(deriveMemberRef(E, 'bob')));
    expect(hexOf(entry.memberRef)).not.toBe(hexOf(deriveMemberRef(E, 'alice')));
  });

  it('a member\'s second credential goes under the same member code (one vote)', async () => {
    const { h, alice } = await enabled();
    const second = h.credential(alice);
    await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: second });
    const st = h.fake.stateOf(chainId(h));
    expect(st.signers.map((s) => hexOf(s.memberRef))).toEqual([hexOf(deriveMemberRef(E, 'alice')), hexOf(deriveMemberRef(E, 'alice'))]);
    const v = await view(h, alice);
    expect(v.signers.map((s) => s.memberAccountId)).toEqual(['alice', 'alice']);
  });

  it('an address already on the list or a full list is refused before sponsoring', async () => {
    const { h, alice } = await twoPeople();
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'proposeAddSigner', credentialAddress: alice.signers[0]!.address }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.sponsorCalls).toBe(before);
  });
});

describe('execute only accepts what this server prepared (C5)', () => {
  it('an unknown digest, another company\'s digest and another account\'s digest are all UNKNOWN_CHAIN_TX and nothing reaches the sponsor', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    const E2 = h.company('co-2'); h.join(E2, alice);
    const { digest } = await prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    const before = h.fake.executeCalls;
    expect(await fails(exec(h, alice, 'NeverPrepared'))).toEqual({ status: 404, code: 'UNKNOWN_CHAIN_TX' });
    expect(await fails(exec(h, alice, digest, E2))).toEqual({ status: 404, code: 'UNKNOWN_CHAIN_TX' });
    expect(await fails(exec(h, bob, digest))).toEqual({ status: 404, code: 'UNKNOWN_CHAIN_TX' });
    expect(h.fake.executeCalls).toBe(before);
    expect(row(h, digest).status).toBe('AWAITING_SIGNATURE');
  });

  it('a member removed from the company can no longer execute their own prepared digest', async () => {
    const { h, alice } = await enabled();
    const { digest } = await prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    h.db.prepare('DELETE FROM membership WHERE entity_id = ? AND account_id = ?').run(E, 'alice');
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 404, code: 'UNKNOWN_CHAIN_TX' });
  });
});

describe('what happens after the sponsor executes (C6)', () => {
  it('the sponsor times out but the transaction landed: success, record SUCCEEDED', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const { digest } = await prep(h, alice, { kind: 'createChain' });
    h.fake.nextExecute('timeoutButLands');
    const res = await exec(h, alice, digest);
    expect(res.status).toBe('SUCCEEDED');
    expect(row(h, digest).status).toBe('SUCCEEDED');
    expect(getEntity(h.db, E)!.chainObjectId).not.toBeNull();
  });

  it('aborted on chain: CHAIN_TX_ABORTED with the reason, record ABORTED with abortCode, nothing else changes', async () => {
    const { h, alice } = await enabled();
    const { digest } = await prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    h.fake.nextExecute('aborts', 'ETooManyOpenProposals');
    try { await exec(h, alice, digest); throw new Error('no abort'); } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect([(e as ApiError).statusCode, (e as ApiError).code]).toEqual([409, 'CHAIN_TX_ABORTED']);
      expect((e as ApiError).message).toContain('ETooManyOpenProposals');
    }
    expect([row(h, digest).status, row(h, digest).abortCode]).toEqual(['ABORTED', 'ETooManyOpenProposals']);
    expect((await view(h, alice)).anchorThreshold).toBe(2);
    // repeating the call gives the same answer
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 409, code: 'CHAIN_TX_ABORTED' });
  });

  it('never lands: 202-style SUBMITTED, record stays SUBMITTED, and NOT_LANDED only after its lifetime plus the landing grace on the next read', async () => {
    const { h, alice } = await enabled();
    const { digest } = await prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    h.fake.nextExecute('neverLands');
    expect(await exec(h, alice, digest)).toEqual({ status: 'SUBMITTED' });
    expect(row(h, digest).status).toBe('SUBMITTED');
    await view(h, alice);
    expect(row(h, digest).status).toBe('SUBMITTED');                       // within its lifetime: keep looking
    h.clock.ms += h.deps.cfg.chainTxTtlSeconds * 1000 + 1;
    await view(h, alice);
    expect(row(h, digest).status).toBe('SUBMITTED');                       // past its lifetime, inside the landing grace: it can still land
    h.clock.ms += LANDING_GRACE_MS;
    await view(h, alice);
    expect(row(h, digest).status).toBe('NOT_LANDED');
  });

  it('retrying execute of a SUBMITTED record asks the chain again and can finish it', async () => {
    const { h, alice } = await enabled();
    const { digest } = await prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    h.fake.nextExecute('neverLands');
    expect(await exec(h, alice, digest)).toEqual({ status: 'SUBMITTED' });
    expect((await exec(h, alice, digest)).status).toBe('SUCCEEDED');       // second execute really goes through
    expect(row(h, digest).status).toBe('SUCCEEDED');
  });

  it('a landed transaction the database never heard about is picked up by the next read (crash after landing); repeats change nothing', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const { digest } = await prep(h, alice, { kind: 'createChain' });
    h.db.prepare("UPDATE chain_tx SET status = 'SUBMITTED' WHERE digest = ?").run(digest);   // service died right after submitting
    h.fake.landNow(digest);
    const v = await view(h, alice);
    expect(v.enabled).toBe(true);
    expect(row(h, digest).status).toBe('SUCCEEDED');
    const ent1 = h.db.prepare('SELECT * FROM entities WHERE id = ?').get(E);
    await reconcileEntity(h.deps, E); await reconcileEntity(h.deps, E);
    expect(h.db.prepare('SELECT * FROM entities WHERE id = ?').get(E)).toEqual(ent1);
    expect(h.fake.chainIds()).toHaveLength(1);
  });

  it('a record written off as NOT_LANDED does not make the system wrong if the digest lands later: chain creation is still picked up', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const { digest } = await prep(h, alice, { kind: 'createChain' });
    h.fake.nextExecute('neverLands');
    await exec(h, alice, digest);
    h.clock.ms += h.deps.cfg.chainTxTtlSeconds * 1000 + LANDING_GRACE_MS;
    expect((await view(h, alice)).enabled).toBe(false);
    expect(row(h, digest).status).toBe('NOT_LANDED');
    h.fake.landNow(digest);                                                 // it lands after all
    expect((await view(h, alice)).enabled).toBe(true);
    expect(row(h, digest).status).toBe('SUCCEEDED');
  });

  it('chain reads failing while deciding the outcome is 502 and the record stays SUBMITTED (no conclusion drawn)', async () => {
    const { h, alice } = await enabled();
    const { digest } = await prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    h.fake.breakReads({ outcome: true });
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 502, code: 'CHAIN_UNREACHABLE' });
    expect(row(h, digest).status).toBe('SUBMITTED');
  });

  it('an unsigned record past its lifetime is written off and can no longer be executed', async () => {
    const { h, alice } = await enabled();
    const { digest } = await prep(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    h.clock.ms += h.deps.cfg.chainTxTtlSeconds * 1000 + 1;
    const before = h.fake.executeCalls;
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(row(h, digest).status).toBe('NOT_LANDED');
    expect(h.fake.executeCalls).toBe(before);
  });

  it('after a transaction the chain object read may lag: re-read a bounded number of times and show the result', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    const { digest } = await prep(h, alice, { kind: 'proposeAddSigner', credentialAddress: bob.signers[0]!.address });
    h.fake.lagReads(2);
    const res = await exec(h, alice, digest);
    expect(res.status === 'SUCCEEDED' && res.chain.signers.map((s) => s.memberAccountId)).toEqual(['alice', 'bob']);
  });

  it('a read that keeps lagging is not retried without limit: the call still answers, with a bounded number of reads', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    const { digest } = await prep(h, alice, { kind: 'proposeAddSigner', credentialAddress: bob.signers[0]!.address });
    h.fake.lagReads(1000);
    const reads0 = h.fake.stateReads;
    const res = await exec(h, alice, digest);
    expect(res.status).toBe('SUCCEEDED');
    expect(h.fake.stateReads - reads0).toBe(4);
    expect(res.status === 'SUCCEEDED' && res.chain.signers).toHaveLength(1);   // stale picture; the next read reconciles
    h.fake.lagReads(0);
    expect((await view(h, alice)).signers).toHaveLength(2);
  });
});

describe('a newer request replaces an unsigned older one (review focus 2)', () => {
  it('same account, same intent: the new one is returned, the old one is NOT_LANDED and cannot be executed', async () => {
    const { h, alice } = await enabled();
    const intent: ClientIntent = { kind: 'proposeSetThresholds', admin: 3, anchor: 1 };
    const a = await prep(h, alice, intent);
    const b = await prep(h, alice, intent);
    expect(b.digest).not.toBe(a.digest);
    expect(row(h, a.digest).status).toBe('NOT_LANDED');
    expect(row(h, b.digest).status).toBe('AWAITING_SIGNATURE');
    const before = h.fake.executeCalls;
    expect(await fails(exec(h, alice, a.digest))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.executeCalls).toBe(before);
    expect((await exec(h, alice, b.digest)).status).toBe('SUCCEEDED');
  });

  it('an execute that was waiting while a newer request replaced its record hands nothing to the sponsor', async () => {
    // WHY: execute reads the record, then waits for the company lock. The same member's repeated prepare can hold
    // that lock and replace the record meanwhile. Handing the replaced one over anyway puts two copies of the same
    // proposal on chain. The record is read again once the lock is held.
    const { h, alice } = await enabled();
    const intent = { kind: 'proposeSetThresholds', admin: 2, anchor: 1 } as const;
    const a = await prep(h, alice, intent);
    const calls = h.fake.executeCalls;
    const [newer, older] = await Promise.all([prep(h, alice, intent), fails(exec(h, alice, a.digest))]);
    expect(newer.digest).not.toBe(a.digest);
    expect(older).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(row(h, a.digest).status).toBe('NOT_LANDED');
    expect(h.fake.executeCalls).toBe(calls);
  });

  it('a different intent does not replace anything', async () => {
    const { h, alice } = await enabled();
    const a = await prep(h, alice, { kind: 'proposeSetThresholds', admin: 3, anchor: 1 });
    const b = await prep(h, alice, { kind: 'proposeSetThresholds', admin: 4, anchor: 1 });
    expect([row(h, a.digest).status, row(h, b.digest).status]).toEqual(['AWAITING_SIGNATURE', 'AWAITING_SIGNATURE']);
  });
});

describe('rate limits', () => {
  it('30 per account per hour, aborted ones included; the 31st is RATE_LIMITED and not sponsored; the window slides', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    for (let i = 0; i < RATE_PER_ACCOUNT - 1; i++) await prep(h, alice, { kind: 'createChain' });
    const last = await prep(h, alice, { kind: 'createChain' });
    h.fake.nextExecute('aborts');
    await fails(exec(h, alice, last.digest));
    expect(row(h, last.digest).status).toBe('ABORTED');
    const calls = h.fake.sponsorCalls;
    expect(calls).toBe(RATE_PER_ACCOUNT);
    expect(await fails(prep(h, alice, { kind: 'createChain' }))).toEqual({ status: 429, code: 'RATE_LIMITED' });
    expect(h.fake.sponsorCalls).toBe(calls);
    h.clock.ms += HOUR + 1;
    expect((await prep(h, alice, { kind: 'createChain' })).digest).toBeTruthy();
  });

  it('100 per company per hour across members', async () => {
    const h = makeHarness(); h.company(E);
    const people = ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) => { const p = h.person(id); h.join(E, p); return p; });
    const each = RATE_PER_ENTITY / 4;
    expect(each).toBeLessThan(RATE_PER_ACCOUNT);
    for (const p of people.slice(0, 4)) for (let i = 0; i < each; i++) await prep(h, p, { kind: 'createChain' });
    expect(await fails(prep(h, people[4]!, { kind: 'createChain' }))).toEqual({ status: 429, code: 'RATE_LIMITED' });
    expect(h.fake.sponsorCalls).toBe(RATE_PER_ENTITY);
  });

  it('parallel requests cannot slip past the limit while earlier ones are still being sponsored', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const deps = { ...h.deps, mutex: { run: <T>(_k: string, fn: () => Promise<T>) => fn() } };   // no per-company lock: worst case
    const results = await Promise.allSettled(Array.from({ length: RATE_PER_ACCOUNT + 10 }, () =>
      prepareChainTx(deps, { entityId: E, accountId: 'alice', sender: alice.signers[0]!.address, intent: { kind: 'createChain' } })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(RATE_PER_ACCOUNT);
    expect(h.fake.sponsorCalls).toBe(RATE_PER_ACCOUNT);
  });
});

describe('the chain view', () => {
  it('a member code that belongs to no member of the company shows as unknown (null), and credential kind/revocation are reported', async () => {
    const { h, alice } = await enabled();
    const rogue = h.person('rogue');                                 // not a member of E, but its credential can be put on the list
    const { outcome } = await h.fake.direct(alice.signers[0]!.address, {
      kind: 'proposeAddSigner', chainObjectId: chainId(h), address: rogue.signers[0]!.address, memberRef: deriveMemberRef(E, 'rogue'),
    });
    expect(outcome.status).toBe('success');
    const v = await view(h, alice);
    expect(v.signers.map((s) => [s.memberAccountId, s.memberEmail])).toEqual([['alice', 'alice@corp.test'], [null, null]]);
    expect(v.signers[0]).toMatchObject({ credentialKind: 'wallet', credentialRevoked: false });
    expect(v.signers[1]).toMatchObject({ credentialKind: null, credentialRevoked: false });
    revokeCredential(h.db, 'alice', alice.signers[0]!.address, h.clock.ms);
    expect((await view(h, alice)).signers[0]).toMatchObject({ credentialKind: 'wallet', credentialRevoked: true });
  });

  it('addresses are compared after normalisation: a reader that returns upper-case / differently written addresses still matches members', async () => {
    const { h, alice } = await twoPeople();
    const upper = (a: string) => '0x' + a.slice(2).toUpperCase();
    const inner = h.deps.chain;
    const deps = {
      ...h.deps,
      chain: {
        ...inner,
        getChainState: async (id: string) => {
          const s = await inner.getChainState(id);
          return { ...s, signers: s.signers.map((x) => ({ ...x, address: upper(x.address) })),
            proposals: s.proposals.map((p) => ({ ...p, proposer: upper(p.proposer), approvals: p.approvals.map((a) => ({ ...a, address: upper(a.address) })) })) };
        },
      },
    };
    const v = await getChainView(deps, E, 'alice');
    expect(v.signers.map((s) => s.memberAccountId)).toEqual(['alice', 'bob']);
    expect(v.signers.every((s) => s.address === s.address.toLowerCase())).toBe(true);
    // and a prepare from an upper-case sender is judged against the same list (not NOT_A_SIGNER)
    const sender = upper(alice.signers[0]!.address);
    expect((await prepareChainTx(deps, { entityId: E, accountId: 'alice', sender, intent: { kind: 'proposeSetThresholds', admin: 2, anchor: 1 } })).digest).toBeTruthy();
  });

  it('a short-form sender address is the same credential (normalised before comparing)', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const short = '0x' + alice.signers[0]!.address.slice(2).replace(/^0+/, '').toUpperCase();
    expect((await prep(h, alice, { kind: 'createChain' }, { sender: short })).digest).toBeTruthy();
    expect(await fails(prep(h, alice, { kind: 'createChain' }, { sender: '0xZZ' }))).toEqual({ status: 400, code: 'VALIDATION' });
  });

  it('a chain that does not carry this company\'s entity_ref is refused', async () => {
    const { h, alice } = await enabled();
    h.db.prepare('UPDATE entities SET chain_object_id = NULL WHERE id = ?').run(E);
    const E2 = h.company('co-2'); h.join(E2, alice);
    h.db.prepare('UPDATE entities SET chain_object_id = ? WHERE id = ?').run(h.fake.chainIds()[0], E2);
    expect(await fails(view(h, alice, E2))).toEqual({ status: 409, code: 'ENTITY_CHAIN_MISMATCH' });
  });

  it('a company with no chain shows enabled:false', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    expect(await view(h, alice)).toMatchObject({ enabled: false, chainObjectId: null, signers: [], proposals: [] });
  });

  it('votes: per member; the proposer already counted; the other member can approve, the proposer cannot (again)', async () => {
    const { h, alice, bob } = await twoPeople();
    await run(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    const va = await view(h, alice); const vb = await view(h, bob);
    expect(va.proposals).toHaveLength(1);
    expect(va.proposals[0]).toMatchObject({ votesHave: 1, votesNeeded: 2, iCanApprove: false, iCanWithdraw: true, iCanVeto: false, staleReason: null });
    expect(vb.proposals[0]).toMatchObject({ votesHave: 1, votesNeeded: 2, iCanApprove: true, iCanWithdraw: false, iCanVeto: false });
    expect(va.proposals[0]!.approvals.map((a) => a.memberAccountId)).toEqual(['alice']);
    const done = await run(h, bob, { kind: 'approve', proposalId: va.proposals[0]!.id });
    expect(done.status === 'SUCCEEDED' && done.chain.anchorThreshold).toBe(1);
    expect(done.status === 'SUCCEEDED' && done.chain.proposals).toEqual([]);
  });

  it('a second credential of the same member is not a second vote', async () => {
    const { h, alice, bob } = await twoPeople();
    const second = h.credential(alice);
    await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: second });  // needs bob
    const id = (await view(h, alice)).proposals[0]!.id;
    await run(h, bob, { kind: 'approve', proposalId: id });
    expect(h.fake.stateOf(chainId(h)).signers).toHaveLength(3);
    await run(h, alice, { kind: 'proposeSetThresholds', admin: 3, anchor: 1 });
    const v = await view(h, alice);
    expect(v.proposals[0]).toMatchObject({ votesHave: 1, votesNeeded: 2 });         // 3 addresses but 2 members
    // approving again from alice's second address is refused: the member has already approved
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'approve', proposalId: v.proposals[0]!.id }, { sender: second }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('removal of another member\'s address: the target is recused (no approve) and may veto; the proposer waits out the delay', async () => {
    const { h, alice, bob } = await twoPeople();
    await run(h, alice, { kind: 'proposeRemoveSigner', address: bob.signers[0]!.address });
    const va = await view(h, alice); const vb = await view(h, bob);
    const p = vb.proposals[0]!;
    expect(p).toMatchObject({ iCanApprove: false, iCanVeto: true, iCanWithdraw: false, votesNeeded: 1, votesHave: 1 });
    expect(va.proposals[0]).toMatchObject({ iCanVeto: false, iCanWithdraw: true, iCanExecute: false });
    expect(va.proposals[0]!.delayEndsAt).toBe(new Date(h.clock.ms + 72 * HOUR).toISOString());
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, bob, { kind: 'approve', proposalId: p.id }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(await fails(prep(h, alice, { kind: 'executeMatured', proposalId: p.id }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.sponsorCalls).toBe(before);
    h.clock.ms += 72 * HOUR;
    expect((await view(h, alice)).proposals[0]).toMatchObject({ iCanExecute: true });
    await run(h, alice, { kind: 'executeMatured', proposalId: p.id });
    expect((await view(h, alice)).signers.map((s) => s.memberAccountId)).toEqual(['alice']);
  });

  it('the recused member vetoes through the service, the proposal is gone, nobody is removed', async () => {
    const { h, alice, bob } = await twoPeople();
    await run(h, alice, { kind: 'proposeRemoveSigner', address: bob.signers[0]!.address });
    const id = (await view(h, bob)).proposals[0]!.id;
    expect(await fails(prep(h, alice, { kind: 'veto', proposalId: id }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    const res = await run(h, bob, { kind: 'veto', proposalId: id });
    expect(res.status === 'SUCCEEDED' && res.chain.proposals).toEqual([]);
    expect((await view(h, alice)).signers).toHaveLength(2);
  });

  it('three members: the target of a removal is not recused into a delay, cannot veto, and the other two decide', async () => {
    const { h, alice, bob } = await twoPeople();
    const carol = h.person('carol'); h.join(E, carol);
    await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: carol.signers[0]!.address });
    await run(h, bob, { kind: 'approve', proposalId: (await view(h, alice)).proposals[0]!.id });
    await run(h, alice, { kind: 'proposeRemoveSigner', address: bob.signers[0]!.address });
    const vb = await view(h, bob); const vc = await view(h, carol);
    expect(vb.proposals[0]).toMatchObject({ iCanApprove: false, iCanVeto: false, votesHave: 1, votesNeeded: 2, delayEndsAt: null });
    expect(vc.proposals[0]).toMatchObject({ iCanApprove: true, iCanVeto: false });
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, bob, { kind: 'veto', proposalId: vb.proposals[0]!.id }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.sponsorCalls).toBe(before);
    const done = await run(h, carol, { kind: 'approve', proposalId: vc.proposals[0]!.id });
    expect(done.status === 'SUCCEEDED' && done.chain.signers.map((x) => x.memberAccountId)).toEqual(['alice', 'carol']);
  });

  it('a delayed removal whose delay was voided by a list change can be re-evaluated: execute_matured restarts the 72 h clock (R16)', async () => {
    const { h, alice, bob } = await twoPeople();
    await run(h, alice, { kind: 'proposeRemoveSigner', address: bob.signers[0]!.address });
    const id = (await view(h, alice)).proposals[0]!.id;
    const started = (await view(h, alice)).proposals[0]!.delayEndsAt;
    expect(started).toBe(new Date(h.clock.ms + 72 * HOUR).toISOString());
    // both agree another list change: alice gets a second address -> the started delay is void
    h.clock.ms += HOUR;
    const second = h.credential(alice);
    await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: second });
    await run(h, bob, { kind: 'approve', proposalId: (await view(h, bob)).proposals.find((p) => p.action.kind === 'addSigner')!.id });
    const va = (await view(h, alice)).proposals.find((p) => p.id === id)!;
    expect([va.delayEndsAt, va.votesHave, va.votesNeeded, va.iCanExecute]).toEqual([null, 1, 1, true]);
    const prepared = await prep(h, alice, { kind: 'executeMatured', proposalId: id });
    h.fake.lagReads(1);                       // the first read after the transaction still shows the voided delay
    const res = await exec(h, alice, prepared.digest);
    const after = res.status === 'SUCCEEDED' ? res.chain.proposals.find((p) => p.id === id)! : null;
    expect(after!.delayEndsAt).toBe(new Date(h.clock.ms + 72 * HOUR).toISOString());
    // now the delay is valid and has not elapsed: the contract would abort (ENotMatured), so nothing is sponsored
    const before = h.fake.sponsorCalls;
    expect(after!.iCanExecute).toBe(false);
    expect(await fails(prep(h, alice, { kind: 'executeMatured', proposalId: id }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('executeMatured re-evaluation also applies when the delay never started (the other member\'s approvers left)', async () => {
    const { h, alice, bob } = await twoPeople();
    const carol = h.person('carol'); h.join(E, carol);
    await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: carol.signers[0]!.address });
    await run(h, bob, { kind: 'approve', proposalId: (await view(h, alice)).proposals[0]!.id });
    await run(h, alice, { kind: 'proposeRemoveSigner', address: carol.signers[0]!.address });   // eligible {alice,bob}, needs both: not delayed
    const id = (await view(h, alice)).proposals.find((p) => p.action.kind === 'removeSigner')!.id;
    // bob's address is removed by alice + carol (carol is not the subject of that proposal)
    await run(h, alice, { kind: 'proposeRemoveSigner', address: bob.signers[0]!.address });
    await run(h, carol, { kind: 'approve', proposalId: (await view(h, alice)).proposals.find((p) => p.action.kind === 'removeSigner' && p.id !== id)!.id });
    const v = (await view(h, alice)).proposals.find((p) => p.id === id)!;
    expect([v.votesHave, v.votesNeeded, v.delayEndsAt, v.iCanExecute]).toEqual([1, 1, null, true]);
    const res = await run(h, alice, { kind: 'executeMatured', proposalId: id });
    expect(res.status === 'SUCCEEDED' && res.chain.proposals.find((p) => p.id === id)!.delayEndsAt).toBe(new Date(h.clock.ms + 72 * HOUR).toISOString());
  });

  it('withdraw is only for the proposing member', async () => {
    const { h, alice, bob } = await twoPeople();
    await run(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    const id = (await view(h, alice)).proposals[0]!.id;
    expect(await fails(prep(h, bob, { kind: 'withdraw', proposalId: id }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    const res = await run(h, alice, { kind: 'withdraw', proposalId: id });
    expect(res.status === 'SUCCEEDED' && proposalIds(res.chain)).toEqual([]);
  });

  it('an unknown proposal id is a state mismatch, not a sponsorship', async () => {
    const { h, alice } = await twoPeople();
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'approve', proposalId: '99' }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('expiry: after 7 days the proposal is stale (expired), cannot be approved, and anyone on the list may prune it', async () => {
    const { h, alice, bob } = await twoPeople();
    await run(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    const id = (await view(h, alice)).proposals[0]!.id;
    h.clock.ms += 7 * DAY;
    const vb = await view(h, bob);
    expect(vb.proposals[0]).toMatchObject({ staleReason: 'expired', iCanApprove: false, iCanPrune: true });
    expect(await fails(prep(h, bob, { kind: 'approve', proposalId: id }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    const res = await run(h, bob, { kind: 'prune', proposalId: id });
    expect(res.status === 'SUCCEEDED' && proposalIds(res.chain)).toEqual([]);
  });

  it('a live proposal cannot be pruned', async () => {
    const { h, alice, bob } = await twoPeople();
    await run(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    const id = (await view(h, alice)).proposals[0]!.id;
    expect(await fails(prep(h, bob, { kind: 'prune', proposalId: id }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
  });

  it('three open proposals per member: a stale one still counts until pruned, then the member can propose again', async () => {
    const { h, alice, bob } = await twoPeople();
    for (const admin of [3, 4, 5]) await run(h, alice, { kind: 'proposeSetThresholds', admin, anchor: 1 });
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'proposeSetThresholds', admin: 6, anchor: 1 }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.sponsorCalls).toBe(before);
    h.clock.ms += 8 * DAY;                                            // all three expired, none pruned
    expect(await fails(prep(h, alice, { kind: 'proposeSetThresholds', admin: 6, anchor: 1 }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    const v = await view(h, bob);
    expect(v.proposals.map((p) => p.staleReason)).toEqual(['expired', 'expired', 'expired']);
    await run(h, bob, { kind: 'prune', proposalId: v.proposals[0]!.id });
    expect((await run(h, alice, { kind: 'proposeSetThresholds', admin: 6, anchor: 1 })).status).toBe('SUCCEEDED');
  });

  it('a direct on-chain approval (not through the service) shows up in the next read', async () => {
    const { h, alice, bob } = await twoPeople();
    await run(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    const id = (await view(h, alice)).proposals[0]!.id;
    const { outcome } = await h.fake.direct(bob.signers[0]!.address, { kind: 'approve', chainObjectId: chainId(h), proposalId: BigInt(id) });
    expect(outcome.status).toBe('success');
    const v = await view(h, alice);
    expect(v.proposals).toEqual([]);
    expect(v.anchorThreshold).toBe(1);
  });

  it('unrecordedAnchors is true only when the chain is two or more anchors ahead of the database', async () => {
    const { h, alice } = await enabled();
    expect((await view(h, alice)).unrecordedAnchors).toBe(false);
    const cid = chainId(h);
    for (let i = 0; i < 2; i++) {
      await h.fake.direct(alice.signers[0]!.address, { kind: 'proposeAnchor', chainObjectId: cid, baseSeq: BigInt(i), args: {
        manifestHash: new Uint8Array(32).fill(i + 1), merkleRoot: new Uint8Array(32).fill(9), periodId: new TextEncoder().encode('2026-06'), supersedesSeq: 0n } });
      // anchor threshold is 2 and alice is alone: needed = min(2, 1 member) = 1, so it executes at once
    }
    const v = await view(h, alice);
    expect([v.seq, v.unrecordedAnchors]).toEqual([2, true]);
  });
});
