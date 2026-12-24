// The old prepare/confirm guarantees, carried onto anchoring through proposals (1b Task 7). Each case keeps the WHY of
// the pre-1b test it replaces; the cap-owner preflight has no successor (there are no caps: the chain signer list is
// checked instead, NOT_A_SIGNER) and the seq-only confirmation is replaced by the content binding (chain.anchor C5).
import { describe, it, expect } from 'vitest';
import { normalizeAddress } from '@subledger/anchor-svc';
import { E, sha, fails, prep, exec, run, chainId, enabled, freeze, snap, anchorRows } from './support/anchorFlow.js';

describe('proposeAnchor (was prepareAnchor)', () => {
  it('returns bytes + digest; what goes on chain carries the SERVER snapshot hashes', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1');
    const out = await prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    expect([typeof out.bytes, typeof out.digest]).toEqual(['string', 'string']);
    await exec(h, alice, out.digest);
    expect(anchorRows(h)[0]!.snapshot_id).toBe('s1');
    expect(snap(h, 's1').status).toBe('ANCHORED');
    expect(Buffer.from(h.fake.stateOf(chainId(h)).lastAnchor!.manifestHash).toString('hex')).toBe(sha('m:s1'));
  });

  it('A4 gate: a chain without this company\'s entity_ref is ENTITY_CHAIN_MISMATCH', async () => {
    const { h, alice } = await enabled();
    h.company('co-2'); h.join('co-2', alice);
    await run(h, alice, { kind: 'createChain' }, 'co-2');
    h.db.prepare('UPDATE entities SET chain_object_id = ? WHERE id = ?').run(chainId(h, 'co-2'), E);
    freeze(h, 's1');
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).toEqual({ status: 409, code: 'ENTITY_CHAIN_MISMATCH' });
  });

  it('the sender must be on the chain signer list (successor of the cap-owner preflight): NOT_A_SIGNER, nothing sponsored', async () => {
    const { h } = await enabled();
    const bob = h.person('bob'); h.join(E, bob);
    freeze(h, 's1');
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, bob, { kind: 'proposeAnchor', snapshotId: 's1' }))).toEqual({ status: 403, code: 'NOT_A_SIGNER' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('M1: a DRAFT snapshot fails fast before any chain read (ILLEGAL_TRANSITION)', async () => {
    const { h, alice } = await enabled();
    h.db.prepare(`INSERT INTO snapshots (id, entity_id, period_id, manifest_json, manifest_hash, merkle_root, leaf_count, status, seq)
                  VALUES ('sdraft', ?, '2026-Q3', '{}', ?, ?, 1, 'DRAFT', 1)`).run(E, sha('m'), sha('r'));
    const reads = h.fake.stateReads;
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 'sdraft' }))).toEqual({ status: 409, code: 'ILLEGAL_TRANSITION' });
    expect(h.fake.stateReads).toBe(reads);
  });

  it('404 on unknown entity', async () => {
    const { h, alice } = await enabled();
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }, { entityId: 'bad-entity' }))).toEqual({ status: 404, code: 'ENTITY_NOT_FOUND' });
  });

  it('404 on unknown snapshot', async () => {
    const { h, alice } = await enabled();
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 'no-snap' }))).toEqual({ status: 404, code: 'SNAPSHOT_NOT_FOUND' });
  });

  it('chain unreachable -> CHAIN_UNREACHABLE 502, nothing sponsored', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1');
    h.fake.breakReads({ state: true });
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).toEqual({ status: 502, code: 'CHAIN_UNREACHABLE' });
    expect(h.fake.sponsorCalls).toBe(before);
  });
});

describe('confirmation (was confirmAnchor)', () => {
  it('writes the anchors row + ANCHORED; digest and explorer link are the landed transaction\'s', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1');
    const { digest } = await prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const r = await exec(h, alice, digest);
    if (r.status !== 'SUCCEEDED' || !r.anchor) throw new Error('expected an anchor');
    expect(r.anchor.digest).toBe(digest);
    expect(r.anchor.explorerUrl).toContain(`/tx/${digest}`);
    expect(r.anchor.preparer).toBe(normalizeAddress(alice.signers[0]!.address));
    expect(snap(h, 's1').status).toBe('ANCHORED');
  });

  it('refuses double-anchor: proposing an ANCHORED snapshot again -> ILLEGAL_TRANSITION, one row', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).toEqual({ status: 409, code: 'ILLEGAL_TRANSITION' });
    expect(anchorRows(h)).toHaveLength(1);
  });

  it('chain unreachable while reading the outcome -> CHAIN_UNREACHABLE; nothing written until the chain answers', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1');
    const { digest } = await prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    h.fake.breakReads({ outcome: true });
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 502, code: 'CHAIN_UNREACHABLE' });
    expect(snap(h, 's1').status).toBe('FROZEN');
    expect(anchorRows(h)).toHaveLength(0);
  });
});
