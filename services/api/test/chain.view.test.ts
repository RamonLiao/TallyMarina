// What the chain view tells the UI that only the server can compute (1b Task 8b): whom a signer may propose to add
// (addCandidates), and how many votes an anchor proposal created now would need (anchorVotesNeeded).
import { describe, it, expect } from 'vitest';
import { normalizeAddress } from '@subledger/anchor-svc';
import { revokeCredential } from '../src/store/authStore.js';
import { removeMember } from '../src/store/tenancyStore.js';
import { E, run, view, prep, enabled, twoPeople, freeze, fails } from './support/anchorFlow.js';
import { makeHarness } from './support/chainHarness.js';

const n = normalizeAddress;

describe('addCandidates', () => {
  it('lists exactly the unrevoked credentials of current members that are not on the list, ordered by email then address', async () => {
    const { h, alice } = await enabled();
    const zed = h.person('zed', 'zed@corp.test'); h.join(E, zed);
    const bob = h.person('bob', 'bob@corp.test'); h.join(E, bob);
    const bob2 = h.credential(bob, 'zklogin');
    const v = await view(h, alice);
    const expected = [
      ...[bob.signers[0]!.address, bob2].map((a) => ({ address: n(a), memberAccountId: 'bob', memberEmail: 'bob@corp.test', credentialKind: a === bob2 ? 'zklogin' : 'wallet' })).sort((a, b) => a.address.localeCompare(b.address)),
      { address: n(zed.signers[0]!.address), memberAccountId: 'zed', memberEmail: 'zed@corp.test', credentialKind: 'wallet' },
    ];
    expect(v.addCandidates).toEqual(expected);
  });

  it('every candidate is accepted by prepare for proposeAddSigner', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob); h.credential(bob, 'zklogin');
    const carol = h.person('carol'); h.join(E, carol);
    const { addCandidates } = await view(h, alice);
    expect(addCandidates).toHaveLength(3);
    for (const c of addCandidates) {
      await expect(prep(h, alice, { kind: 'proposeAddSigner', credentialAddress: c.address })).resolves.toBeTruthy();
    }
  });

  it('a revoked credential is not a candidate (and prepare refuses it)', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    const second = h.credential(bob);
    revokeCredential(h.db, 'bob', second, h.clock.ms);
    const v = await view(h, alice);
    expect(v.addCandidates.map((c) => c.address)).toEqual([n(bob.signers[0]!.address)]);
    expect(await fails(prep(h, alice, { kind: 'proposeAddSigner', credentialAddress: second }))).toMatchObject({ status: 409 });
  });

  it('a credential of someone who is not a member of this company, or no longer is, is not a candidate', async () => {
    const { h, alice } = await enabled();
    const eve = h.person('eve'); // member of nothing
    const gone = h.person('gone'); h.join(E, gone);
    removeMember(h.db, E, 'gone', 'alice@corp.test', h.clock.ms);
    h.company('co-2'); h.join('co-2', eve);
    const v = await view(h, alice);
    expect(v.addCandidates).toEqual([]);
    expect(await fails(prep(h, alice, { kind: 'proposeAddSigner', credentialAddress: eve.signers[0]!.address }))).toMatchObject({ status: 409 });
  });

  it('an address already on the signer list is not a candidate', async () => {
    const { h, alice, bob } = await twoPeople();
    const extra = h.credential(bob);
    const v = await view(h, alice);
    expect(v.signers.map((s) => s.address)).toContain(n(bob.signers[0]!.address));
    expect(v.addCandidates.map((c) => c.address)).toEqual([n(extra)]);
  });

  it('an address that is the target of an open add-signer proposal is not a candidate', async () => {
    const { h, alice, bob } = await twoPeople();
    const carol = h.person('carol'); h.join(E, carol);
    const dave = h.person('dave'); h.join(E, dave);
    await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: carol.signers[0]!.address }); // needs bob too: stays open
    const v = await view(h, alice);
    expect(v.proposals).toHaveLength(1);
    expect(v.addCandidates.map((c) => c.memberAccountId)).toEqual(['dave']);
  });

  it('chain not enabled: []', async () => {
    const h = makeHarness(); h.company(E);
    const alice = h.person('alice'); h.join(E, alice);
    const v = await view(h, alice);
    expect([v.enabled, v.addCandidates, v.anchorVotesNeeded]).toEqual([false, [], null]);
  });

  it('two companies: credentials of accounts that are not members of THIS company never appear', async () => {
    const { h, alice } = await enabled();
    h.company('co-2');
    const bob = h.person('bob'); h.join('co-2', bob);
    const carol = h.person('carol'); h.join(E, carol); h.join('co-2', carol);
    const v = await view(h, alice);
    expect(v.addCandidates.map((c) => c.memberAccountId)).toEqual(['carol']);
    expect(JSON.stringify(v)).not.toContain(bob.signers[0]!.address.slice(2));
  });
});

describe('anchorVotesNeeded', () => {
  it('one-person company: 1', async () => {
    const { h, alice } = await enabled();
    expect((await view(h, alice)).anchorVotesNeeded).toBe(1);
  });

  it('two people, anchor threshold 2: 2', async () => {
    const { h, alice } = await twoPeople();
    const v = await view(h, alice);
    expect([v.anchorThreshold, v.anchorVotesNeeded]).toEqual([2, 2]);
  });

  it('two people, anchor threshold 1: 1', async () => {
    const { h, alice, bob } = await twoPeople();
    await run(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    const id = (await view(h, alice)).proposals[0]!.id;
    await run(h, bob, { kind: 'approve', proposalId: id });
    const v = await view(h, alice);
    expect([v.anchorThreshold, v.anchorVotesNeeded]).toEqual([1, 1]);
  });

  it('equals the votesNeeded of an actual open anchor proposal in the same state', async () => {
    const { h, alice } = await twoPeople();
    freeze(h, 's1');
    const before = (await view(h, alice)).anchorVotesNeeded;
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const after = await view(h, alice);
    expect(after.proposals).toHaveLength(1);
    expect([before, after.anchorVotesNeeded]).toEqual([after.proposals[0]!.votesNeeded, after.proposals[0]!.votesNeeded]);
    expect(before).toBe(2);
  });
});

describe('addCandidates: who sees other members\' credentials', () => {
  it('a member who holds no signer address sees only their own candidates; a signer sees everyone\'s', async () => {
    const { h, alice } = await enabled();
    const bob = h.person('bob', 'bob@corp.test'); h.join(E, bob);
    const carol = h.person('carol', 'carol@corp.test'); h.join(E, carol);
    const second = h.credential(bob);
    const asBob = await view(h, bob);
    expect(asBob.addCandidates.map((c) => c.memberAccountId)).toEqual(['bob', 'bob']);
    expect(asBob.addCandidates.map((c) => c.address).sort()).toEqual([n(bob.signers[0]!.address), n(second)].sort());
    expect(JSON.stringify(asBob)).not.toContain(carol.signers[0]!.address.slice(2));
    const asAlice = await view(h, alice);
    expect(asAlice.addCandidates.map((c) => c.memberAccountId)).toEqual(['bob', 'bob', 'carol']);
  });

  it('a non-signer with no candidate credentials gets []', async () => {
    const { h } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    revokeCredential(h.db, 'bob', bob.signers[0]!.address, h.clock.ms);
    expect((await view(h, bob)).addCandidates).toEqual([]);
  });
});
