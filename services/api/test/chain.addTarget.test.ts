// A signer must be a current member of the company (design §5.2). The service never pays for a transaction that would put
// someone on the signer list who is not, or no longer is, a member with that unrevoked credential: not when the member
// leaves between prepare and execute of their own addition, not when an open add proposal's target has left, and not for
// an add proposal made straight on chain for a non-member. And a member cannot be removed while their addition is in flight.
import { describe, it, expect } from 'vitest';
import { removeMemberUnlessSigner } from '../src/chain/signerGuard.js';
import { deriveMemberRef } from '../src/chain/memberRef.js';
import { removeMember } from '../src/store/tenancyStore.js';
import { revokeCredential } from '../src/store/authStore.js';
import { getChainTx } from '../src/store/chainTxStore.js';
import { HOUR, type Harness } from './support/chainHarness.js';
import { E, fails, prep, exec, run, view, chainId, enabled, twoPeople } from './support/anchorFlow.js';

const listed = (h: Harness) => h.fake.stateOf(chainId(h)).signers.map((s) => s.address);
const members = (h: Harness) => (h.db.prepare('SELECT account_id AS id FROM membership WHERE entity_id = ?').all(E) as { id: string }[]).map((r) => r.id);
/** The guarded removal (admin removal and leaving both go through it). */
const guardedRemove = (h: Harness, accountId: string) => removeMemberUnlessSigner(h.deps, E, accountId, 'admin@corp.test');
/** A removal the guard does not see: stands for any way the member is gone by the time the transaction is executed. */
const goneAnyway = (h: Harness, accountId: string) => removeMember(h.db, E, accountId, 'admin@corp.test', h.clock.ms);

describe('B1: executing a prepared signer addition re-checks that the target is still a member', () => {
  it('reviewer scenario: alice alone prepares adding bob; bob cannot be removed meanwhile; if he is gone anyway, nothing is sponsored, he is not listed, the record is final', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    const { digest } = await prep(h, alice, { kind: 'proposeAddSigner', credentialAddress: bob.signers[0]!.address });

    // removal order: prepare first, then remove -> refused while the addition is in flight
    expect(await fails(guardedRemove(h, 'bob'))).toEqual({ status: 409, code: 'MEMBER_IS_SIGNER' });
    expect(members(h)).toContain('bob');

    goneAnyway(h, 'bob');
    const calls = h.fake.executeCalls;
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.executeCalls).toBe(calls);
    expect(listed(h)).not.toContain(bob.signers[0]!.address);
    expect(getChainTx(h.db, digest)!.status).toBe('NOT_LANDED');
    // it cannot be executed later either (bob rejoining does not revive it)
    h.join(E, bob);
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.executeCalls).toBe(calls);
    expect(listed(h)).not.toContain(bob.signers[0]!.address);
  });

  it('the target credential revoked between prepare and execute: refused the same way', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    const { digest } = await prep(h, alice, { kind: 'proposeAddSigner', credentialAddress: bob.signers[0]!.address });
    expect(revokeCredential(h.db, 'bob', bob.signers[0]!.address, h.clock.ms)).toBe(true);
    const calls = h.fake.executeCalls;
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.executeCalls).toBe(calls);
    expect(listed(h)).not.toContain(bob.signers[0]!.address);
  });

  it('a SUBMITTED addition (handed over once, not landed) whose target credential was revoked is not handed over again on retry', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    const { digest } = await prep(h, alice, { kind: 'proposeAddSigner', credentialAddress: bob.signers[0]!.address });
    h.fake.nextExecute('neverLands');
    expect(await exec(h, alice, digest)).toEqual({ status: 'SUBMITTED' });
    expect(revokeCredential(h.db, 'bob', bob.signers[0]!.address, h.clock.ms)).toBe(true);
    const calls = h.fake.executeCalls;
    expect(await exec(h, alice, digest)).toEqual({ status: 'SUBMITTED' });   // the chain still decides what happened to the first hand-over
    expect(h.fake.executeCalls).toBe(calls);
    expect(listed(h)).not.toContain(bob.signers[0]!.address);
  });

  it('a target who is still a member is added as before', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    const res = await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: bob.signers[0]!.address });
    expect(res.status).toBe('SUCCEEDED');
    expect(listed(h)).toContain(bob.signers[0]!.address);
  });
});

describe('B1: removal is refused while a signer addition for the member is in flight, and allowed once it is final or expired', () => {
  it('AWAITING_SIGNATURE blocks; past its lifetime it no longer does', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    await prep(h, alice, { kind: 'proposeAddSigner', credentialAddress: bob.signers[0]!.address });
    expect(await fails(guardedRemove(h, 'bob'))).toEqual({ status: 409, code: 'MEMBER_IS_SIGNER' });
    h.clock.ms += h.deps.cfg.chainTxTtlSeconds * 1000;
    await guardedRemove(h, 'bob');
    expect(members(h)).not.toContain('bob');
  });

  it('SUBMITTED (not landed yet) blocks; ABORTED (final) does not', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    const a = await prep(h, alice, { kind: 'proposeAddSigner', credentialAddress: bob.signers[0]!.address });
    h.fake.nextExecute('neverLands');
    expect(await exec(h, alice, a.digest)).toEqual({ status: 'SUBMITTED' });
    expect(await fails(guardedRemove(h, 'bob'))).toEqual({ status: 409, code: 'MEMBER_IS_SIGNER' });

    const { h: h2, alice: alice2 } = await enabled();
    const bob2 = h2.person('bob'); h2.join(E, bob2);
    const b = await prep(h2, alice2, { kind: 'proposeAddSigner', credentialAddress: bob2.signers[0]!.address });
    h2.fake.nextExecute('aborts', 'ESignerExists');
    expect(await fails(exec(h2, alice2, b.digest))).toEqual({ status: 409, code: 'CHAIN_TX_ABORTED' });
    await guardedRemove(h2, 'bob');
    expect(members(h2)).not.toContain('bob');
  });

  it('an addition for someone else does not block removing this member', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    const carol = h.person('carol'); h.join(E, carol);
    await prep(h, alice, { kind: 'proposeAddSigner', credentialAddress: bob.signers[0]!.address });
    await guardedRemove(h, 'carol');
    expect(members(h)).not.toContain('carol');
  });
});

describe('B1: approve / executeMatured of an add proposal whose target is not a current member are never sponsored', () => {
  it('approve: target left (or credential revoked) -> refused, nothing sponsored, iCanApprove false', async () => {
    const { h, alice, bob } = await twoPeople();
    const carol = h.person('carol'); h.join(E, carol);
    const dave = h.person('dave'); h.join(E, dave);
    await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: carol.signers[0]!.address });
    await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: dave.signers[0]!.address });
    const ids = (await view(h, bob)).proposals.map((p) => p.id);
    expect((await view(h, bob)).proposals.map((p) => p.iCanApprove)).toEqual([true, true]); // control: both still members

    goneAnyway(h, 'carol');
    expect(revokeCredential(h.db, 'dave', dave.signers[0]!.address, h.clock.ms)).toBe(true);
    expect((await view(h, bob)).proposals.map((p) => [p.iCanApprove, p.iCanExecute])).toEqual([[false, false], [false, false]]);
    const before = h.fake.sponsorCalls;
    for (const id of ids) {
      expect(await fails(prep(h, bob, { kind: 'approve', proposalId: id }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    }
    expect(h.fake.sponsorCalls).toBe(before);
    expect(listed(h)).toHaveLength(2);
  });

  it('a proposal made straight on chain for a non-member, or for a member under another member\'s code, is never approved through the service', async () => {
    const { h, alice, bob } = await twoPeople();
    const eve = h.person('eve');                       // not a member of this company
    const carol = h.person('carol'); h.join(E, carol);
    const cid = chainId(h);
    await h.fake.direct(alice.signers[0]!.address, { kind: 'proposeAddSigner', chainObjectId: cid, address: eve.signers[0]!.address, memberRef: deriveMemberRef(E, 'eve') });
    await h.fake.direct(alice.signers[0]!.address, { kind: 'proposeAddSigner', chainObjectId: cid, address: carol.signers[0]!.address, memberRef: deriveMemberRef(E, 'alice') });
    const v = await view(h, bob);
    expect(v.proposals.map((p) => [p.iCanApprove, p.iCanExecute])).toEqual([[false, false], [false, false]]);
    const before = h.fake.sponsorCalls;
    for (const p of v.proposals) {
      expect(await fails(prep(h, bob, { kind: 'approve', proposalId: p.id }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    }
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('executeMatured: once the count is met by a smaller list, a target who left is refused, nothing sponsored, iCanExecute false', async () => {
    const { h, alice, bob } = await twoPeople();
    const carol = h.person('carol'); h.join(E, carol);
    await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: carol.signers[0]!.address });   // 1 of 2
    const addId = (await view(h, alice)).proposals[0]!.id;
    // bob is removed from the list (alice alone, after the 72 h delay): the add proposal now needs min(2, 1) = 1 vote
    await run(h, alice, { kind: 'proposeRemoveSigner', address: bob.signers[0]!.address });
    const rmId = (await view(h, alice)).proposals.find((p) => p.action.kind === 'removeSigner')!.id;
    h.clock.ms += 72 * HOUR;
    await run(h, alice, { kind: 'executeMatured', proposalId: rmId });
    expect((await view(h, alice)).proposals.find((p) => p.id === addId)!.iCanExecute).toBe(true); // control

    goneAnyway(h, 'carol');
    expect((await view(h, alice)).proposals.find((p) => p.id === addId)!.iCanExecute).toBe(false);
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'executeMatured', proposalId: addId }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.sponsorCalls).toBe(before);
    expect(listed(h)).not.toContain(carol.signers[0]!.address);
  });
});
