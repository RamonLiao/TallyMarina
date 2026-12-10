// The database follows the chain even when the service missed something (design §5.2 "不經服務、直接呼叫合約的動作";
// acceptance C6, C6a): a crash between the chain and the database write, approvals and withdrawals sent straight to the
// contract, expired proposals cleared by anyone, and anchors the service never saw.
import { describe, it, expect } from 'vitest';
import type { ChainEvent } from '@subledger/anchor-svc';
import { normalizeAddress } from '@subledger/anchor-svc';
import { DAY, type Harness } from './support/chainHarness.js';
import {
  E, P, sha, fails, prep, exec, run, view, chainId, enabled, twoPeople, freeze, snap, anchorRows,
} from './support/anchorFlow.js';

const anchorIntent = (h: Harness, id: string, period = P) => ({
  kind: 'proposeAnchor' as const, chainObjectId: chainId(h), baseSeq: h.fake.stateOf(chainId(h)).seq,
  args: { manifestHash: Buffer.from(sha(`m:${id}`), 'hex'), merkleRoot: Buffer.from(sha(`r:${id}`), 'hex'), periodId: new TextEncoder().encode(period), supersedesSeq: 0n },
});
const txStatus = (h: Harness, digest: string) => (h.db.prepare('SELECT status FROM chain_tx WHERE digest = ?').get(digest) as { status: string }).status;

describe('C6: the transaction landed but the database write did not happen', () => {
  it('the next read records the anchor exactly once, and reading again keeps exactly one row', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const { digest } = await prep(h, bob, { kind: 'approve', proposalId: snap(h, 's1').proposalId! });
    // the write after the chain succeeded fails (crash stand-in): nothing of it may stay half-done
    h.db.exec("CREATE TRIGGER boom BEFORE INSERT ON anchors BEGIN SELECT RAISE(ABORT, 'crash before the database write'); END");
    await expect(exec(h, bob, digest)).rejects.toThrow(/crash before the database write/);
    h.db.exec('DROP TRIGGER boom');
    expect(h.fake.stateOf(chainId(h)).seq).toBe(1n);
    expect(snap(h, 's1').status).toBe('PENDING_REVIEW');
    expect(anchorRows(h)).toHaveLength(0);
    expect(txStatus(h, digest)).toBe('SUBMITTED');

    await view(h, alice);
    expect(snap(h, 's1').status).toBe('ANCHORED');
    expect(anchorRows(h)).toHaveLength(1);
    expect(anchorRows(h)[0]!.digest).toBe(digest);
    expect(txStatus(h, digest)).toBe('SUCCEEDED');
    await view(h, bob);
    const again = await exec(h, bob, digest);
    expect(again.status === 'SUCCEEDED' && again.anchor?.digest).toBe(digest);
    expect(anchorRows(h)).toHaveLength(1);
  });

  it('the execute call lost its answer (sponsor timed out, outcome unreadable): the next read still records it once', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1');
    const { digest } = await prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    h.fake.nextExecute('timeoutButLands');
    h.fake.breakReads({ outcome: true });
    await expect(exec(h, alice, digest)).rejects.toMatchObject({ code: 'CHAIN_UNREACHABLE' });
    h.fake.breakReads({ outcome: false });
    await view(h, alice);
    await view(h, alice);
    expect(snap(h, 's1').status).toBe('ANCHORED');
    expect(anchorRows(h)).toHaveLength(1);
  });
});

describe('the transaction itself is enough to update the snapshot (no chain object read needed)', () => {
  it('a proposal that waits: PENDING_REVIEW is written from its events although the object cannot be read afterwards', async () => {
    const { h, alice } = await twoPeople();
    freeze(h, 's1');
    const { digest } = await prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    h.fake.breakReads({ state: true });
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 502, code: 'CHAIN_UNREACHABLE' });
    expect(snap(h, 's1')).toEqual({ status: 'PENDING_REVIEW', proposalId: h.fake.stateOf(chainId(h)).proposals[0]!.id.toString() });
  });

  it('a withdrawal through the service: FROZEN is written from its ProposalCancelled event although the object cannot be read afterwards', async () => {
    const { h, alice } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const { digest } = await prep(h, alice, { kind: 'withdraw', proposalId: snap(h, 's1').proposalId! });
    h.fake.breakReads({ state: true });
    expect(await fails(exec(h, alice, digest))).toEqual({ status: 502, code: 'CHAIN_UNREACHABLE' });
    expect(snap(h, 's1')).toEqual({ status: 'FROZEN', proposalId: null });
  });
});

// Design §5.2: PENDING_REVIEW -> FROZEN only when the proposal is gone AND the chain's last anchor is not this snapshot.
// While the outcome of the last anchor cannot be read yet, the snapshot must not look re-proposable (a duplicate anchor).
describe('the chain anchored the snapshot but its outcome cannot be read yet', () => {
  it('(a) direct approval: stays PENDING_REVIEW with its proposal id, re-propose refused unsponsored; recorded once readable', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const pid = snap(h, 's1').proposalId!;
    await h.fake.direct(bob.signers[0]!.address, { kind: 'approve', chainObjectId: chainId(h), proposalId: BigInt(pid) });
    h.fake.breakReads({ outcome: true });
    await view(h, alice);
    expect(snap(h, 's1')).toEqual({ status: 'PENDING_REVIEW', proposalId: pid });
    expect(anchorRows(h)).toHaveLength(0);
    const before = h.fake.sponsorCalls;
    expect((await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).status).toBe(409);
    expect(h.fake.sponsorCalls).toBe(before);
    h.fake.breakReads({ outcome: false });
    await view(h, alice);
    expect(snap(h, 's1').status).toBe('ANCHORED');
    expect(anchorRows(h)).toHaveLength(1);
  });

  it('(b) approval through the service (sponsor timed out, outcome unreadable): same', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const pid = snap(h, 's1').proposalId!;
    const { digest } = await prep(h, bob, { kind: 'approve', proposalId: pid });
    h.fake.nextExecute('timeoutButLands');
    h.fake.breakReads({ outcome: true });
    expect(await fails(exec(h, bob, digest))).toEqual({ status: 502, code: 'CHAIN_UNREACHABLE' });
    await view(h, alice);
    expect(snap(h, 's1')).toEqual({ status: 'PENDING_REVIEW', proposalId: pid });
    const before = h.fake.sponsorCalls;
    expect((await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).status).toBe(409);
    expect(h.fake.sponsorCalls).toBe(before);
    h.fake.breakReads({ outcome: false });
    await view(h, alice);
    expect(snap(h, 's1').status).toBe('ANCHORED');
    expect(anchorRows(h)).toHaveLength(1);
    expect(anchorRows(h)[0]!.digest).toBe(digest);
  });

  it('a FROZEN snapshot whose content is the chain\'s last anchor cannot be proposed again: 409 ALREADY_ANCHORED, nothing sponsored', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1');
    await h.fake.direct(alice.signers[0]!.address, anchorIntent(h, 's1')); // one person: executes at once
    h.fake.breakReads({ outcome: true });
    await view(h, alice);
    expect(snap(h, 's1').status).toBe('FROZEN');
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).toEqual({ status: 409, code: 'ALREADY_ANCHORED' });
    expect(h.fake.sponsorCalls).toBe(before);
    h.fake.breakReads({ outcome: false });
    await view(h, alice);
    expect([snap(h, 's1').status, anchorRows(h).length]).toEqual(['ANCHORED', 1]);
  });
});

describe('C6a: actions sent straight to the contract', () => {
  it('a direct approval that completes the anchor: the next read writes ANCHORED and the anchors row from lastAnchor.digest', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const pid = snap(h, 's1').proposalId!;
    const { digest, outcome } = await h.fake.direct(bob.signers[0]!.address, { kind: 'approve', chainObjectId: chainId(h), proposalId: BigInt(pid) });
    expect(outcome.status).toBe('success');
    expect(h.fake.stateOf(chainId(h)).lastAnchor!.digest).toBe(digest);

    await view(h, alice);
    expect(snap(h, 's1').status).toBe('ANCHORED');
    const rows = anchorRows(h);
    expect(rows).toHaveLength(1);
    const a = normalizeAddress(alice.signers[0]!.address); const b = normalizeAddress(bob.signers[0]!.address);
    expect([rows[0]!.digest, rows[0]!.seq, rows[0]!.proposal_id, rows[0]!.preparer, JSON.parse(rows[0]!.approvers_json!)]).toEqual([digest, 1, pid, a, [a, b]]);
    await view(h, bob);
    expect(anchorRows(h)).toHaveLength(1);
  });

  it('a direct withdrawal returns the snapshot to FROZEN and clears its proposal id; it can be submitted again', async () => {
    const { h, alice } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const pid = snap(h, 's1').proposalId!;
    await h.fake.direct(alice.signers[0]!.address, { kind: 'withdraw', chainObjectId: chainId(h), proposalId: BigInt(pid) });
    await view(h, alice);
    expect(snap(h, 's1')).toEqual({ status: 'FROZEN', proposalId: null });
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    expect(snap(h, 's1').status).toBe('PENDING_REVIEW');
  });

  it('an expired proposal stays pending (and prunable) until someone clears it; once cleared the snapshot is FROZEN', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const pid = snap(h, 's1').proposalId!;
    h.clock.ms += 8 * DAY;
    const v = await view(h, bob);
    expect([v.proposals[0]!.staleReason, v.proposals[0]!.iCanPrune]).toEqual(['expired', true]);
    expect(snap(h, 's1').status).toBe('PENDING_REVIEW');
    await h.fake.direct(bob.signers[0]!.address, { kind: 'prune', chainObjectId: chainId(h), proposalId: BigInt(pid) });
    await view(h, alice);
    expect(snap(h, 's1')).toEqual({ status: 'FROZEN', proposalId: null });
  });

  it('a direct proposal for a snapshot\'s exact content is picked up as its pending review', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    await h.fake.direct(bob.signers[0]!.address, anchorIntent(h, 's1'));
    await view(h, alice);
    const pid = h.fake.stateOf(chainId(h)).proposals[0]!.id.toString();
    expect(snap(h, 's1')).toEqual({ status: 'PENDING_REVIEW', proposalId: pid });
  });

  it('a read that lags right after proposing is read again: the answer already shows the snapshot under review', async () => {
    const { h, alice } = await twoPeople();
    freeze(h, 's1');
    const { digest } = await prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    h.fake.lagReads(1);
    const r = await exec(h, alice, digest);
    expect(r.status === 'SUCCEEDED' && r.chain.proposals.map((p) => p.action.kind)).toEqual(['anchor']);
    expect(snap(h, 's1').status).toBe('PENDING_REVIEW');
  });

  it('a read that lags behind the chain does not lose a pending review for good', async () => {
    const { h, alice } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const pid = snap(h, 's1').proposalId!;
    h.fake.lagReads(1);
    await view(h, alice);
    await view(h, alice);
    expect(snap(h, 's1')).toEqual({ status: 'PENDING_REVIEW', proposalId: pid });
  });
});

describe('anchors the service never saw', () => {
  it('two direct anchors (seq two ahead): unrecordedAnchors, and only the latest is written, because it matches a snapshot', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1', { periodId: '2026-Q1' }); freeze(h, 's2');
    await h.fake.direct(alice.signers[0]!.address, anchorIntent(h, 's1', '2026-Q1'));
    await h.fake.direct(alice.signers[0]!.address, anchorIntent(h, 's2'));
    const v = await view(h, alice);
    expect([v.seq, v.unrecordedAnchors]).toEqual([2, true]);
    expect(anchorRows(h).map((r) => [r.snapshot_id, r.seq])).toEqual([['s2', 2]]);
    expect([snap(h, 's1').status, snap(h, 's2').status]).toEqual(['FROZEN', 'ANCHORED']);
    expect((await view(h, alice)).unrecordedAnchors).toBe(true);
    expect(anchorRows(h)).toHaveLength(1);
  });

  it('when the latest direct anchor matches no snapshot, nothing at all is written', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1');
    await h.fake.direct(alice.signers[0]!.address, anchorIntent(h, 's1'));
    await h.fake.direct(alice.signers[0]!.address, anchorIntent(h, 'not-a-snapshot'));
    const v = await view(h, alice);
    expect([v.seq, v.unrecordedAnchors]).toEqual([2, true]);
    expect(anchorRows(h)).toHaveLength(0);
    expect(snap(h, 's1').status).toBe('FROZEN');
  });

  it('one direct anchor (seq one ahead) is fully recovered: no warning', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1');
    await h.fake.direct(alice.signers[0]!.address, anchorIntent(h, 's1'));
    const v = await view(h, alice);
    expect([v.seq, v.unrecordedAnchors]).toEqual([1, false]);
    expect(anchorRows(h)).toHaveLength(1);
  });

  it('a transaction that anchored twice: the event is picked by seq and content, not by position', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1', { periodId: '2026-Q1' }); freeze(h, 's2');
    const first = await h.fake.direct(alice.signers[0]!.address, anchorIntent(h, 's1', '2026-Q1'));
    const second = await h.fake.direct(alice.signers[0]!.address, anchorIntent(h, 's2'));
    // Report the last transaction as one that carried both anchors, the earlier one first.
    const ev = (o: typeof first.outcome) => (o.status === 'success' ? o.events.filter((e) => e.type === 'SnapshotAnchored') : []);
    const both: ChainEvent[] = [...ev(first.outcome), ...ev(second.outcome)];
    const orig = h.deps.chain;
    h.deps.chain = {
      getChainState: (id) => orig.getChainState(id),
      getChainInitialSharedVersion: (id) => orig.getChainInitialSharedVersion(id),
      getTxOutcome: async (d, pkg, opts) => (d === second.digest ? { status: 'success', events: both, sender: normalizeAddress(alice.signers[0]!.address) } : orig.getTxOutcome(d, pkg, opts)),
    };
    await view(h, alice);
    expect(anchorRows(h).map((r) => [r.snapshot_id, r.seq])).toEqual([['s2', 2]]);
    expect(snap(h, 's1').status).toBe('FROZEN');
  });
});
