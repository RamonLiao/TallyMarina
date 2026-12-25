// Anchoring through on-chain proposals (1b Task 7): proposeAnchor carries every check of the old prepare, approval
// compares the chain proposal with the database snapshot first, and confirmation writes ANCHORED only for an event of
// THIS company's chain whose hashes and period are the snapshot's (design §5.2, §6; acceptance C2, C3, C5, §9 legacy).
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChainEvent, TxOutcome } from '@subledger/anchor-svc';
import { normalizeAddress } from '@subledger/anchor-svc';
import { openDb } from '../src/store/db.js';
import { enableEntityChain, getEntity, insertEntity } from '../src/store/entityStore.js';
import { listAnchors } from '../src/store/anchorStore.js';
import { computeSupersedesChainSeq, toAnchorDTO } from '../src/http/anchorService.js';
import { buildCockpit } from '../src/periodLock/cockpit.js';
import { PKG, ORIGINAL_PKG, makeHarness, type Harness } from './support/chainHarness.js';
import {
  E, P, sha, fails, prep, exec, run, view, chainId, enabled, twoPeople, threePeople, freeze, snap, anchorRows,
} from './support/anchorFlow.js';
import { markLocked, withPeriods } from './helpers/periods.js';

const anchorOf = (h: Harness, id: string) => ({
  kind: 'proposeAnchor' as const, chainObjectId: chainId(h), baseSeq: h.fake.stateOf(chainId(h)).seq,
  args: { manifestHash: Buffer.from(sha(`m:${id}`), 'hex'), merkleRoot: Buffer.from(sha(`r:${id}`), 'hex'), periodId: new TextEncoder().encode(P), supersedesSeq: 0n },
});

/** Replaces what the chain reports for transactions: `f` rewrites every successful outcome's events. */
function tamperOutcomes(h: Harness, f: (e: ChainEvent) => ChainEvent) {
  const orig = h.deps.chain;
  h.deps.chain = {
    ...orig,
    getChainState: (id) => orig.getChainState(id),
    getChainInitialSharedVersion: (id) => orig.getChainInitialSharedVersion(id),
    getTxOutcome: async (d, pkg, opts) => {
      const o = await orig.getTxOutcome(d, pkg, opts);
      return o.status === 'success' ? { ...o, events: o.events.map(f) } : o;
    },
  };
}
/** Records every successful outcome the service read. */
function recordOutcomes(h: Harness): ChainEvent[] {
  const seen: ChainEvent[] = [];
  const orig = h.deps.chain;
  h.deps.chain = {
    getChainState: (id) => orig.getChainState(id),
    getChainInitialSharedVersion: (id) => orig.getChainInitialSharedVersion(id),
    getTxOutcome: async (d, pkg, opts) => {
      const o: TxOutcome = await orig.getTxOutcome(d, pkg, opts);
      if (o.status === 'success') seen.push(...o.events);
      return o;
    },
  };
  return seen;
}

describe('proposeAnchor keeps every check of the old prepare', () => {
  it('a snapshot of another company, or an unknown one, is 404 SNAPSHOT_NOT_FOUND and nothing is sponsored', async () => {
    const { h, alice } = await enabled();
    h.company('co-2'); h.join('co-2', alice);
    freeze(h, 'other', { entityId: 'co-2' });
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 'other' }))).toEqual({ status: 404, code: 'SNAPSHOT_NOT_FOUND' });
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 'nope' }))).toEqual({ status: 404, code: 'SNAPSHOT_NOT_FOUND' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('a snapshot that is not FROZEN is 409 ILLEGAL_TRANSITION', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1', { status: 'ANCHORED' });
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).toEqual({ status: 409, code: 'ILLEGAL_TRANSITION' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('a snapshot that is not the latest version of its period is 409 ANCHOR_SUPERSEDED', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1', { seq: 1 }); freeze(h, 's2', { seq: 2 });
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).toEqual({ status: 409, code: 'ANCHOR_SUPERSEDED' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('a chain that does not carry this company\'s entity_ref is 409 ENTITY_CHAIN_MISMATCH', async () => {
    const { h, alice } = await enabled();
    h.company('co-2'); h.join('co-2', alice);
    await run(h, alice, { kind: 'createChain' }, 'co-2');
    h.db.prepare('UPDATE entities SET chain_object_id = ? WHERE id = ?').run(chainId(h, 'co-2'), E);
    freeze(h, 's1');
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).toEqual({ status: 409, code: 'ENTITY_CHAIN_MISMATCH' });
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('hashes come from the database snapshot: a body carrying hash fields is refused outright, never used', async () => {
    const { h, alice } = await twoPeople();
    freeze(h, 's1');
    const before = h.fake.sponsorCalls;
    for (const extra of [{ manifestHash: 'ee'.repeat(32) }, { merkleRoot: 'ee'.repeat(32) }]) {
      expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1', ...extra }))).toEqual({ status: 400, code: 'VALIDATION' });
    }
    expect(h.fake.sponsorCalls).toBe(before);
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const a = h.fake.stateOf(chainId(h)).proposals[0]!.action;
    expect(a.kind === 'anchor' && [Buffer.from(a.manifestHash).toString('hex'), Buffer.from(a.merkleRoot).toString('hex'), Buffer.from(a.periodId).toString('utf8')])
      .toEqual([sha('m:s1'), sha('r:s1'), P]);
    expect(h.sponsorLog.at(-1)!.allowedMoveCallTargets).toEqual([`${PKG}::audit_anchor::propose_anchor`]);
  });

  it('a snapshot with an open live proposal for the same content cannot be proposed again', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    await h.fake.direct(bob.signers[0]!.address, anchorOf(h, 's1'));
    const before = h.fake.sponsorCalls;
    const r = await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }));
    expect(r.status).toBe(409);
    expect(h.fake.sponsorCalls).toBe(before);
  });
});

describe('C2: a one-person company anchors in one step', () => {
  it('the proposal executes at once: snapshot ANCHORED, one anchors row, preparer and approvers are that address', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1');
    const res = await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const addr = normalizeAddress(alice.signers[0]!.address);
    expect(snap(h, 's1').status).toBe('ANCHORED');
    const rows = anchorRows(h);
    expect(rows).toHaveLength(1);
    expect([rows[0]!.snapshot_id, rows[0]!.seq, rows[0]!.package_id, rows[0]!.preparer, JSON.parse(rows[0]!.approvers_json!)])
      .toEqual(['s1', 1, ORIGINAL_PKG, addr, [addr]]); // rows are keyed by the ORIGINAL package id
    expect(res.status === 'SUCCEEDED' && res.anchor).toMatchObject({ snapshotId: 's1', seq: 1, preparer: addr, approvers: [addr], legacy: false, proposalId: rows[0]!.proposal_id });
    expect(h.fake.stateOf(chainId(h)).seq).toBe(1n);
  });
});

describe('C3: two members, anchor threshold 2', () => {
  it('alice proposes: PENDING_REVIEW with the proposal id, chain seq unchanged, no anchors row; bob approves: ANCHORED with both', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    const r1 = await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    expect(r1.status === 'SUCCEEDED' && r1.anchor).toBeNull();
    const pid = h.fake.stateOf(chainId(h)).proposals[0]!.id.toString();
    expect(snap(h, 's1')).toEqual({ status: 'PENDING_REVIEW', proposalId: pid });
    expect(anchorRows(h)).toHaveLength(0);
    expect(h.fake.stateOf(chainId(h)).seq).toBe(0n);
    const v = await view(h, bob);
    expect(v.proposals[0]!.action).toMatchObject({ kind: 'anchor', snapshotId: 's1', manifestHash: sha('m:s1') });
    expect(v.proposals[0]!.iCanApprove).toBe(true);

    const r2 = await run(h, bob, { kind: 'approve', proposalId: pid });
    expect(snap(h, 's1').status).toBe('ANCHORED');
    const rows = anchorRows(h);
    expect(rows).toHaveLength(1);
    const a = normalizeAddress(alice.signers[0]!.address); const b = normalizeAddress(bob.signers[0]!.address);
    expect([rows[0]!.preparer, JSON.parse(rows[0]!.approvers_json!), rows[0]!.proposal_id]).toEqual([a, [a, b], pid]);
    expect(r2.status === 'SUCCEEDED' && r2.anchor).toMatchObject({ snapshotId: 's1', seq: 1, approvers: [a, b], preparer: a });
    expect(h.fake.stateOf(chainId(h)).seq).toBe(1n);
  });

  it('the period cockpit tells "under review" apart from "anchored"', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    expect(buildCockpit(h.db, E, P, 0.85)).toMatchObject({ pendingReview: true, anchored: false });
    await run(h, bob, { kind: 'approve', proposalId: snap(h, 's1').proposalId! });
    expect(buildCockpit(h.db, E, P, 0.85)).toMatchObject({ pendingReview: false, anchored: true });
  });

  it('approval first compares the chain proposal with the snapshot: a different manifest hash is INTENT_STATE_MISMATCH, nothing sponsored', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    const forged = anchorOf(h, 's1');
    forged.args.manifestHash = Buffer.from('ee'.repeat(32), 'hex');
    await h.fake.direct(alice.signers[0]!.address, forged);
    const v = await view(h, bob);
    expect(v.proposals[0]!.action).toMatchObject({ kind: 'anchor', snapshotId: null });
    expect(v.proposals[0]!.iCanApprove).toBe(false);
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, bob, { kind: 'approve', proposalId: v.proposals[0]!.id }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.sponsorCalls).toBe(before);
    expect(snap(h, 's1').status).toBe('FROZEN');
  });

  it('a proposal linked to a snapshot whose content no longer matches is refused the same way', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    h.db.prepare("UPDATE snapshots SET merkle_root = ? WHERE id = 's1'").run('ee'.repeat(32));
    const pid = snap(h, 's1').proposalId!;
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, bob, { kind: 'approve', proposalId: pid }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.sponsorCalls).toBe(before);
  });
});

describe('C5: confirmation is bound to the chain, the hashes and the period', () => {
  const cases: [string, (e: Extract<ChainEvent, { type: 'SnapshotAnchored' }>) => ChainEvent][] = [
    ['chain id of another chain', (e) => ({ ...e, chainId: normalizeAddress('0xbad') })],
    ['manifest hash', (e) => ({ ...e, manifestHash: new Uint8Array(32).fill(0xee) })],
    ['merkle root', (e) => ({ ...e, merkleRoot: new Uint8Array(32).fill(0xee) })],
    ['period', (e) => ({ ...e, periodId: new TextEncoder().encode('2026-07') })],
  ];
  for (const [what, f] of cases) {
    it(`a SnapshotAnchored event with a different ${what} writes nothing (one-person proposal)`, async () => {
      const { h, alice } = await enabled();
      freeze(h, 's1');
      tamperOutcomes(h, (e) => (e.type === 'SnapshotAnchored' ? f(e) : e));
      expect(await fails(run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
      expect(snap(h, 's1').status).toBe('FROZEN');
      expect(anchorRows(h)).toHaveLength(0);
      await view(h, alice); // reconciliation reads the same (tampered) event: still nothing
      expect(snap(h, 's1').status).toBe('FROZEN');
      expect(anchorRows(h)).toHaveLength(0);
    });

    it(`a SnapshotAnchored event with a different ${what} writes nothing (approval)`, async () => {
      const { h, alice, bob } = await twoPeople();
      freeze(h, 's1');
      await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
      tamperOutcomes(h, (e) => (e.type === 'SnapshotAnchored' ? f(e) : e));
      expect(await fails(run(h, bob, { kind: 'approve', proposalId: snap(h, 's1').proposalId! }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
      expect(snap(h, 's1').status).toBe('PENDING_REVIEW');
      expect(anchorRows(h)).toHaveLength(0);
    });
  }

  it('a proposal opened on another chain does not put the snapshot under review', async () => {
    const { h, alice } = await twoPeople();
    freeze(h, 's1');
    tamperOutcomes(h, (e) => (e.type === 'ProposalCreated' ? { ...e, chainId: normalizeAddress('0xbad') } : e));
    expect(await fails(run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(snap(h, 's1')).toEqual({ status: 'FROZEN', proposalId: null });
  });

  it('outcomes are always read filtered by the ORIGINAL package id', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    await run(h, bob, { kind: 'approve', proposalId: snap(h, 's1').proposalId! });
    await view(h, alice);
    expect(h.outcomeLog.length).toBeGreaterThan(0);
    expect(new Set(h.outcomeLog.map((o) => o.pkg))).toEqual(new Set([ORIGINAL_PKG]));
  });
});

describe('Review Focus 1: two approvers at once', () => {
  it('the second approval aborts on chain because the first completed the anchor: the answer is that anchor', async () => {
    const { h, alice, bob, carol } = await threePeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const pid = snap(h, 's1').proposalId!;
    const b = await prep(h, bob, { kind: 'approve', proposalId: pid });
    const c = await prep(h, carol, { kind: 'approve', proposalId: pid });
    const rb = await exec(h, bob, b.digest);
    const rc = await exec(h, carol, c.digest);
    expect(rb.status).toBe('SUCCEEDED');
    expect(rc.status).toBe('SUCCEEDED');
    if (rb.status !== 'SUCCEEDED' || rc.status !== 'SUCCEEDED') return;
    expect(rc.anchor).toEqual(rb.anchor);
    expect(rc.anchor?.digest).toBe(b.digest);
    expect(anchorRows(h)).toHaveLength(1);
    // the record keeps what happened on chain
    expect((h.db.prepare('SELECT status FROM chain_tx WHERE digest = ?').get(c.digest) as { status: string }).status).toBe('ABORTED');
    // a repeat of carol's call gives the same answer
    const again = await exec(h, carol, c.digest);
    expect(again.status === 'SUCCEEDED' && again.anchor?.digest).toBe(b.digest);
  });

  it('an approval that aborts while the proposal is still open is still CHAIN_TX_ABORTED', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const { digest } = await prep(h, bob, { kind: 'approve', proposalId: snap(h, 's1').proposalId! });
    h.fake.nextExecute('aborts', 'EProposalNotFound');
    expect(await fails(exec(h, bob, digest))).toEqual({ status: 409, code: 'CHAIN_TX_ABORTED' });
    expect(snap(h, 's1').status).toBe('PENDING_REVIEW');
  });
});

describe('Review Focus 3: a pending snapshot superseded by a newer version', () => {
  it('shows superseded (not prunable, not approvable), approve is ANCHOR_SUPERSEDED, the newer version can be proposed at once', async () => {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1', { seq: 1 });
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const p1 = snap(h, 's1').proposalId!;
    freeze(h, 's2', { seq: 2 });

    const v = await view(h, bob);
    const old = v.proposals.find((p) => p.id === p1)!;
    expect([old.staleReason, old.iCanPrune, old.iCanApprove]).toEqual(['superseded', false, false]);
    expect((await view(h, alice)).proposals.find((p) => p.id === p1)!.iCanWithdraw).toBe(true);

    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, bob, { kind: 'approve', proposalId: p1 }))).toEqual({ status: 409, code: 'ANCHOR_SUPERSEDED' });
    expect(h.fake.sponsorCalls).toBe(before);

    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's2' });
    const p2 = snap(h, 's2').proposalId!;
    expect(snap(h, 's2').status).toBe('PENDING_REVIEW');
    await run(h, bob, { kind: 'approve', proposalId: p2 });
    expect(snap(h, 's2').status).toBe('ANCHORED');

    // v1's proposal is now void on chain (seq moved): prunable, and clearing it returns v1 to FROZEN.
    const after = (await view(h, bob)).proposals.find((p) => p.id === p1)!;
    expect([after.staleReason, after.iCanPrune]).toEqual(['seqMoved', true]);
    await run(h, bob, { kind: 'prune', proposalId: p1 });
    expect(snap(h, 's1')).toEqual({ status: 'FROZEN', proposalId: null });
  });
});

// B2: execute_matured executes an anchor proposal just like the approval that meets the count, so it gets the same
// database checks; otherwise the service pays to make a known-stale (or foreign) root an on-chain fact.
describe('every path that can execute an anchor proposal checks the snapshot first', () => {
  /** alice + bob, alice proposed s1 (pending), then both lowered the anchor threshold to 1: s1's proposal is executable. */
  async function lowered(o: { supersede: boolean }) {
    const { h, alice, bob } = await twoPeople();
    freeze(h, 's1', { seq: 1 });
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const p1 = snap(h, 's1').proposalId!;
    if (o.supersede) freeze(h, 's2', { seq: 2 });
    await run(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    await run(h, bob, { kind: 'approve', proposalId: (await view(h, bob)).proposals.find((p) => p.action.kind === 'setThresholds')!.id });
    return { h, alice, bob, p1 };
  }

  it('reviewer scenario: executeMatured on a superseded proposal is ANCHOR_SUPERSEDED, nothing sponsored, s1 not anchored, s2 can be anchored', async () => {
    const { h, alice, bob, p1 } = await lowered({ supersede: true });
    for (const who of [alice, bob]) {
      const p = (await view(h, who)).proposals.find((x) => x.id === p1)!;
      expect([p.staleReason, p.iCanApprove, p.iCanExecute]).toEqual(['superseded', false, false]);
    }
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'executeMatured', proposalId: p1 }))).toEqual({ status: 409, code: 'ANCHOR_SUPERSEDED' });
    expect(await fails(prep(h, bob, { kind: 'executeMatured', proposalId: p1 }))).toEqual({ status: 409, code: 'ANCHOR_SUPERSEDED' });
    expect(h.fake.sponsorCalls).toBe(before);
    expect(snap(h, 's1').status).toBe('PENDING_REVIEW');
    expect(anchorRows(h)).toEqual([]);
    expect(h.fake.stateOf(chainId(h)).seq).toBe(0n);

    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's2' });     // threshold 1: executes at once
    expect(snap(h, 's2').status).toBe('ANCHORED');
    expect(anchorRows(h).map((r) => r.snapshot_id)).toEqual(['s2']);
  });

  it('control: the same executeMatured on a proposal that is still the latest version anchors it', async () => {
    const { h, alice, p1 } = await lowered({ supersede: false });
    expect((await view(h, alice)).proposals.find((x) => x.id === p1)!.iCanExecute).toBe(true);
    await run(h, alice, { kind: 'executeMatured', proposalId: p1 });
    expect(snap(h, 's1').status).toBe('ANCHORED');
  });

  it('executeMatured on an anchor proposal that matches no snapshot of this company is INTENT_STATE_MISMATCH, nothing sponsored, not executable in the view', async () => {
    const { h, alice, bob } = await twoPeople();
    await h.fake.direct(alice.signers[0]!.address, anchorOf(h, 'foreign'));      // no snapshot 'foreign' in the database
    await run(h, alice, { kind: 'proposeSetThresholds', admin: 2, anchor: 1 });
    await run(h, bob, { kind: 'approve', proposalId: (await view(h, bob)).proposals.find((p) => p.action.kind === 'setThresholds')!.id });
    const p = (await view(h, alice)).proposals.find((x) => x.action.kind === 'anchor')!;
    expect([p.iCanApprove, p.iCanExecute]).toEqual([false, false]);
    const before = h.fake.sponsorCalls;
    expect(await fails(prep(h, alice, { kind: 'executeMatured', proposalId: p.id }))).toEqual({ status: 409, code: 'INTENT_STATE_MISMATCH' });
    expect(h.fake.sponsorCalls).toBe(before);
    expect(h.fake.stateOf(chainId(h)).seq).toBe(0n);
  });
});

describe('legacy records (design §9): one-time migration', () => {
  const OLD_PKG = '0x' + '6a'.repeat(32);
  const tmp = () => mkdtempSync(join(tmpdir(), 'anchors-pkg-'));

  /** A database as Task 6 left it: anchors without package_id, the demo company on its old chain and cap. */
  function buildPreTask7(path: string, o: { originalPackageId?: string | null; enabledDigest?: string } = {}) {
    const db = openDb(path);
    insertEntity(db, { id: E, displayName: 'Old', chainObjectId: '0xold', originalPackageId: o.originalPackageId === undefined ? OLD_PKG : o.originalPackageId });
    withPeriods(db, E);
    db.prepare("UPDATE entities SET cap_object_id = '0xoldcap', chain_enabled_digest = ? WHERE id = ?").run(o.enabledDigest ?? null, E);
    db.prepare(`INSERT INTO snapshots (id, entity_id, period_id, manifest_json, manifest_hash, merkle_root, leaf_count, status, seq)
                VALUES ('s-old', ?, ?, '{}', ?, ?, 1, 'ANCHORED', 1)`).run(E, P, sha('m:s-old'), sha('r:s-old'));
    db.exec('DROP INDEX idx_anchors_entity_package_seq');
    for (const c of ['package_id', 'proposal_id', 'preparer', 'approvers_json']) db.exec(`ALTER TABLE anchors DROP COLUMN ${c}`);
    db.prepare(`INSERT INTO anchors (id, entity_id, snapshot_id, seq, link, digest, explorer_url, anchored_at)
                VALUES ('anchor-co-1-1', ?, 's-old', 1, 'l', 'OldDigest', 'u', '2026-06-30T00:00:00.000Z')`).run(E);
    db.close();
  }
  const pkgOf = (path: string) => {
    const db = openDb(path);
    try { return (db.prepare('SELECT package_id AS p FROM anchors').all() as { p: string | null }[]).map((r) => r.p); } finally { db.close(); }
  };

  it('back-fills existing anchors with the old package id and un-enables the company; they show legacy: true', async () => {
    const dir = tmp();
    try {
      const path = join(dir, 'x.db');
      buildPreTask7(path);
      const db = openDb(path);
      const ent = getEntity(db, E)!;
      expect(ent.chainObjectId).toBeNull();
      expect((db.prepare('SELECT cap_object_id AS c FROM entities WHERE id = ?').get(E) as { c: string | null }).c).toBeNull();
      const rows = listAnchors(db, E);
      expect(rows.map((r) => r.packageId)).toEqual([OLD_PKG]);
      expect(toAnchorDTO(rows[0]!, ORIGINAL_PKG).legacy).toBe(true);
      const h = makeHarness({}, { db });
      const alice = h.person('alice'); h.join(E, alice);
      expect((await view(h, alice)).enabled).toBe(false);
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('runs once: a chain enabled after the migration survives the next boot, and the back-filled ids are not rewritten', () => {
    const dir = tmp();
    try {
      const path = join(dir, 'x.db');
      buildPreTask7(path);
      let db = openDb(path);
      expect(enableEntityChain(db, E, { chainObjectId: '0xnew', originalPackageId: ORIGINAL_PKG, by: 'alice', at: 'now', digest: 'D1' })).toBe(true);
      db.close();
      db = openDb(path);
      expect(getEntity(db, E)!.chainObjectId).toBe('0xnew');
      db.close();
      expect(pkgOf(path)).toEqual([OLD_PKG]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a fresh database is untouched: chain ids written before the second boot stay', () => {
    const dir = tmp();
    try {
      const path = join(dir, 'x.db');
      let db = openDb(path);
      insertEntity(db, { id: E, displayName: 'New', chainObjectId: '0xc', originalPackageId: '0xp' });
      withPeriods(db, E);
      db.close();
      db = openDb(path);
      expect(getEntity(db, E)!.chainObjectId).toBe('0xc');
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('unknown state is not guessed: no original package id leaves package_id empty (still legacy); a chain enabled through 1b is kept', () => {
    const dir = tmp();
    try {
      const a = join(dir, 'a.db');
      buildPreTask7(a, { originalPackageId: null });
      expect(pkgOf(a)).toEqual([null]);
      const b = join(dir, 'b.db');
      buildPreTask7(b, { enabledDigest: 'EnabledBy1b' });
      const db = openDb(b);
      expect(getEntity(db, E)!.chainObjectId).toBe('0xold');
      // its original_package_id was rewritten by the 1b enablement, so it cannot tell which package the old rows belong to
      expect((db.prepare('SELECT package_id AS p FROM anchors').all() as { p: string | null }[]).map((r) => r.p)).toEqual([null]);
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('after re-enabling, the first anchor supersedes nothing (no old-chain seq) and shares seq 1 with the legacy row', async () => {
    const dir = tmp();
    try {
      const path = join(dir, 'x.db');
      buildPreTask7(path);
      const db = openDb(path);
      const h = makeHarness({}, { db });
      const alice = h.person('alice'); h.join(E, alice);
      await run(h, alice, { kind: 'createChain' });
      freeze(h, 's-new', { seq: 2 });
      const seen = recordOutcomes(h);
      await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's-new' });
      const ev = seen.find((e): e is Extract<ChainEvent, { type: 'SnapshotAnchored' }> => e.type === 'SnapshotAnchored')!;
      expect([ev.seq, ev.supersedesSeq]).toEqual([1n, 0n]);
      const rows = listAnchors(db, E);
      expect(rows.map((r) => [r.snapshotId, r.seq, r.packageId])).toEqual([['s-old', 1, OLD_PKG], ['s-new', 1, ORIGINAL_PKG]]);
      expect(rows.map((r) => toAnchorDTO(r, ORIGINAL_PKG).legacy)).toEqual([true, false]);
      expect(snap(h, 's-new').status).toBe('ANCHORED');
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('a compatible package upgrade (new call-target id, same original id) changes nothing about recorded anchors', () => {
  it('1b rows stay non-legacy, reconciliation adds no second row, supersedesSeq still sees the anchored period; old-package rows stay legacy', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1', { seq: 1 });
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    h.db.prepare(`INSERT INTO snapshots (id, entity_id, period_id, manifest_json, manifest_hash, merkle_root, leaf_count, status, seq)
                  VALUES ('s-old', ?, '2025-12', '{}', ?, ?, 1, 'ANCHORED', 1)`).run(E, sha('m:s-old'), sha('r:s-old'));
    h.db.prepare(`INSERT INTO anchors (id, entity_id, snapshot_id, seq, link, digest, explorer_url, anchored_at, package_id)
                  VALUES ('anchor-old', ?, 's-old', 1, 'l', 'OldDigest', 'u', 'then', ?)`).run(E, '0x' + '6a'.repeat(32));

    const UPGRADED = '0x' + 'ef'.repeat(32);
    h.deps.cfg = { ...h.deps.cfg, anchorPackageId: UPGRADED }; // anchorOriginalPackageId unchanged
    const v = await view(h, alice);
    expect(v.unrecordedAnchors).toBe(false);
    expect(anchorRows(h).map((r) => [r.snapshot_id, r.seq])).toEqual([['s1', 1], ['s-old', 1]]);
    expect(listAnchors(h.db, E).map((r) => [r.snapshotId, toAnchorDTO(r, h.deps.cfg.anchorOriginalPackageId).legacy]))
      .toEqual([['s1', false], ['s-old', true]]);
    expect(computeSupersedesChainSeq(h.db, E, P, h.deps.cfg.anchorOriginalPackageId)).toBe(1);

    // a restatement after the upgrade: the call goes to the upgraded package and supersedes the recorded seq 1
    freeze(h, 's2', { seq: 2 });
    const seen = recordOutcomes(h);
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's2' });
    expect(h.sponsorLog.at(-1)!.allowedMoveCallTargets).toEqual([`${UPGRADED}::audit_anchor::propose_anchor`]);
    const ev = seen.find((e): e is Extract<ChainEvent, { type: 'SnapshotAnchored' }> => e.type === 'SnapshotAnchored')!;
    expect([ev.seq, ev.supersedesSeq]).toEqual([2n, 1n]);
    expect(anchorRows(h).filter((r) => r.package_id === ORIGINAL_PKG).map((r) => r.seq)).toEqual([1, 2]);
  });
});

describe('monkey: anchoring inputs and repeats', () => {
  it('snapshotId of the wrong type, empty or over-long is 400 and nothing is sponsored', async () => {
    const { h, alice } = await enabled();
    const before = h.fake.sponsorCalls;
    for (const snapshotId of ['', 'x'.repeat(201), 42, null, ['s1'], { id: 's1' }]) {
      expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId }))).toEqual({ status: 400, code: 'VALIDATION' });
    }
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('a snapshot whose stored hashes are not 32-byte hex is refused before sponsoring', async () => {
    const { h, alice } = await enabled();
    markLocked(h.db, E, P);
    h.db.prepare(`INSERT INTO snapshots (id, entity_id, period_id, manifest_json, manifest_hash, merkle_root, leaf_count, status, seq)
                  VALUES ('bad', ?, ?, '{}', 'mh', 'mr', 1, 'FROZEN', 1)`).run(E, P);
    const before = h.fake.sponsorCalls;
    const r = await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 'bad' }));
    expect(r.status).toBe(400);
    expect(h.fake.sponsorCalls).toBe(before);
  });

  it('executing the same anchoring transaction again returns the same anchor and writes no second row', async () => {
    const { h, alice } = await enabled();
    freeze(h, 's1');
    const { digest } = await prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    const r1 = await exec(h, alice, digest);
    const r2 = await exec(h, alice, digest);
    expect(r1.status === 'SUCCEEDED' && r2.status === 'SUCCEEDED' && r2.anchor).toEqual(r1.status === 'SUCCEEDED' && r1.anchor);
    await view(h, alice); await view(h, alice);
    expect(anchorRows(h)).toHaveLength(1);
  });

  it('proposing a snapshot that is already pending review is ILLEGAL_TRANSITION', async () => {
    const { h, alice } = await twoPeople();
    freeze(h, 's1');
    await run(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' });
    expect(await fails(prep(h, alice, { kind: 'proposeAnchor', snapshotId: 's1' }))).toEqual({ status: 409, code: 'ILLEGAL_TRANSITION' });
  });
});
