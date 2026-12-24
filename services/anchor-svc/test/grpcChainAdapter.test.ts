import { describe, it, expect } from 'vitest';
import { toBase58 } from '@mysten/sui/utils';
import { SuiGrpcChainAdapter } from '../src/adapter/grpcChainAdapter.js';

const PKG = '0x853e1ae82ed2efc7f43a08c12a9238c440dafc9ff8a6f38458553938cb53c4ac';
const OTHER_PKG = '0x' + 'ee'.repeat(32);
const CHAIN_ID = '0x' + 'c1'.repeat(32);
const b64 = (b: ArrayLike<number>) => Buffer.from(Uint8Array.from(b)).toString('base64');
const fill = (n: number, v: number) => new Array(n).fill(v);
const A = '0x' + 'aa'.repeat(32);
const B = '0x' + 'bb'.repeat(32);
const C = '0x' + 'cc'.repeat(32);

function chainJson(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: CHAIN_ID,
    version: '1',
    entity_ref: b64([1, 2, 3]),
    latest_link: b64(fill(32, 0)),
    seq: '0',
    last_period: b64([]),
    signers: { contents: [{ key: A, value: b64([0x4d, 0x31]) }, { key: B, value: b64([0x4d, 0x32]) }] },
    admin_threshold: '2',
    anchor_threshold: '2',
    proposals: { contents: [] },
    next_proposal_id: '1',
    list_version: '3',
    last_anchor_proposal_id: '0',
    last_anchor_manifest_hash: b64([]),
    last_anchor_digest: b64([]),
    ...over,
  };
}

function fakeObjects(objs: Record<string, unknown>) {
  const calls: unknown[] = [];
  return {
    calls,
    client: {
      core: {
        async getObject(args: { objectId: string }) {
          calls.push(args);
          const o = objs[args.objectId];
          if (!o) throw new Error('not found');
          return { object: { json: o } };
        },
        async getTransaction() { throw new Error('unused'); },
      },
    },
  };
}

async function stateOf(json: Record<string, unknown>) {
  const f = fakeObjects({ [CHAIN_ID]: json });
  return new SuiGrpcChainAdapter(f.client as never).getChainState(CHAIN_ID);
}

const anchorAction = {
  '@variant': 'Anchor',
  manifest_hash: b64(fill(32, 1)), merkle_root: b64(fill(32, 2)), period_id: b64([50, 48]),
  base_seq: '0', supersedes_seq: '0',
};
function proposal(action: Record<string, unknown>, over: Record<string, unknown> = {}) {
  return {
    action, proposer: A, proposer_member: b64([0x4d, 0x31]),
    approvals: [{ addr: A, member_ref: b64([0x4d, 0x31]) }],
    created_at_ms: '1000', expires_at_ms: '605801000',
    delay_started_at_ms: null, delay_list_version: '0',
    ...over,
  };
}

describe('getChainState', () => {
  it('parses the chain object: ref, link, seq, version, listVersion, signers, thresholds', async () => {
    const s = await stateOf(chainJson());
    expect(Array.from(s.entityRef)).toEqual([1, 2, 3]);
    expect(Array.from(s.latestLink)).toEqual(fill(32, 0));
    expect(s.seq).toBe(0n);
    expect(s.version).toBe(1n);
    expect(s.listVersion).toBe(3n);
    expect(s.signers.map((x) => [x.address, Array.from(x.memberRef)])).toEqual([[A, [0x4d, 0x31]], [B, [0x4d, 0x32]]]);
    expect(s.adminThreshold).toBe(2n);
    expect(s.anchorThreshold).toBe(2n);
    expect(s.proposals).toEqual([]);
    expect(s.lastAnchor).toBeNull();
  });

  it('asks for the object with include.json', async () => {
    const f = fakeObjects({ [CHAIN_ID]: chainJson() });
    await new SuiGrpcChainAdapter(f.client as never).getChainState(CHAIN_ID);
    expect(f.calls[0]).toMatchObject({ objectId: CHAIN_ID, include: { json: true } });
  });

  it('parses all four proposal actions, approvals in stored order, proposer member, delay fields', async () => {
    const s = await stateOf(chainJson({
      proposals: {
        contents: [
          { key: '1', value: proposal({ '@variant': 'AddSigner', addr: C, member_ref: b64([7]) }, {
            approvals: [{ addr: A, member_ref: b64([1]) }, { addr: B, member_ref: b64([2]) }],
          }) },
          { key: '2', value: proposal({ '@variant': 'RemoveSigner', addr: B }, { delay_started_at_ms: '5000', delay_list_version: '3' }) },
          { key: '3', value: proposal({ '@variant': 'SetThresholds', admin: '3', anchor: '1' }) },
          { key: '4', value: proposal(anchorAction) },
        ],
      },
    }));
    expect(s.proposals.map((p) => p.id)).toEqual([1n, 2n, 3n, 4n]);
    const [p1, p2, p3, p4] = s.proposals;
    expect(p1!.action).toEqual({ kind: 'addSigner', address: C, memberRef: Uint8Array.from([7]) });
    expect(p1!.approvals.map((a) => [a.address, Array.from(a.memberRef)])).toEqual([[A, [1]], [B, [2]]]);
    expect(p1!.proposer).toBe(A);
    expect(Array.from(p1!.proposerMemberRef)).toEqual([0x4d, 0x31]);
    expect(p1!.createdAtMs).toBe(1000n);
    expect(p1!.expiresAtMs).toBe(605801000n);
    expect(p1!.delayStartedAtMs).toBeNull();
    expect(p1!.delayListVersion).toBeNull();
    expect(p2!.action).toEqual({ kind: 'removeSigner', address: B });
    expect(p2!.delayStartedAtMs).toBe(5000n);
    expect(p2!.delayListVersion).toBe(3n);
    expect(p3!.action).toEqual({ kind: 'setThresholds', admin: 3n, anchor: 1n });
    expect(p4!.action).toEqual({
      kind: 'anchor', manifestHash: Uint8Array.from(fill(32, 1)), merkleRoot: Uint8Array.from(fill(32, 2)),
      periodId: Uint8Array.from([50, 48]), baseSeq: 0n, supersedesSeq: 0n,
    });
  });

  it('emits addresses only in normalised form (upper-case and short input)', async () => {
    const SHORT_UP = '0xAB';
    const NORM = '0x' + '0'.repeat(62) + 'ab';
    const s = await stateOf(chainJson({
      signers: { contents: [{ key: SHORT_UP, value: b64([1]) }] },
      proposals: { contents: [{ key: '1', value: proposal({ '@variant': 'AddSigner', addr: '0X' + 'CC'.repeat(32), member_ref: b64([7]) }, {
        proposer: SHORT_UP, approvals: [{ addr: SHORT_UP, member_ref: b64([1]) }],
      }) }] },
    }));
    expect(s.signers[0]!.address).toBe(NORM);
    const p = s.proposals[0]!;
    expect(p.proposer).toBe(NORM);
    expect(p.approvals[0]!.address).toBe(NORM);
    expect(p.action).toMatchObject({ kind: 'addSigner', address: C });
  });

  it('lastAnchor is set once anchored; digest is the base58 form of the stored 32 raw bytes', async () => {
    const raw = Uint8Array.from(Array.from({ length: 32 }, (_, i) => i + 1));
    const s = await stateOf(chainJson({
      seq: '1', last_anchor_proposal_id: '4',
      last_anchor_manifest_hash: b64(fill(32, 1)), last_anchor_digest: b64(Array.from(raw)),
    }));
    expect(s.lastAnchor).toEqual({ proposalId: 4n, manifestHash: Uint8Array.from(fill(32, 1)), digest: toBase58(raw) });
  });

  it('a stored digest that is not 32 bytes is refused, not guessed at', async () => {
    await expect(stateOf(chainJson({
      seq: '1', last_anchor_proposal_id: '4', last_anchor_manifest_hash: b64(fill(32, 1)), last_anchor_digest: b64([1, 2, 3]),
    }))).rejects.toThrow(/digest/);
  });

  it('inconsistent last-anchor fields (id 0 but digest present) are refused', async () => {
    await expect(stateOf(chainJson({ last_anchor_digest: b64(fill(32, 9)) }))).rejects.toThrow(/last anchor/i);
  });

  it('an unknown action variant throws a clear error', async () => {
    await expect(stateOf(chainJson({
      proposals: { contents: [{ key: '1', value: proposal({ '@variant': 'Teleport', x: '1' }) }] },
    }))).rejects.toThrow(/unknown action variant "Teleport"/);
  });

  it('a missing required field throws and names the field', async () => {
    const j = chainJson(); delete j.anchor_threshold;
    await expect(stateOf(j)).rejects.toThrow(/missing required field "anchor_threshold"/);
    const noApprovals = proposal(anchorAction) as Record<string, unknown>; delete noApprovals.approvals;
    await expect(stateOf(chainJson({ proposals: { contents: [{ key: '1', value: noApprovals }] } }))).rejects.toThrow(/missing required field "approvals"/);
    const noMember = proposal(anchorAction) as Record<string, unknown>; delete noMember.proposer_member;
    await expect(stateOf(chainJson({ proposals: { contents: [{ key: '1', value: noMember }] } }))).rejects.toThrow(/missing required field "proposer_member"/);
  });

  it('an ABSENT delay_started_at_ms / delay_list_version key throws (present-and-null is the real "none")', async () => {
    const noDelay = proposal(anchorAction) as Record<string, unknown>; delete noDelay.delay_started_at_ms;
    await expect(stateOf(chainJson({ proposals: { contents: [{ key: '1', value: noDelay }] } }))).rejects.toThrow(/proposal 1: missing required field "delay_started_at_ms"/);
    const noVer = proposal(anchorAction) as Record<string, unknown>; delete noVer.delay_list_version;
    await expect(stateOf(chainJson({ proposals: { contents: [{ key: '1', value: noVer }] } }))).rejects.toThrow(/proposal 1: missing required field "delay_list_version"/);
    const none = await stateOf(chainJson({ proposals: { contents: [{ key: '1', value: proposal(anchorAction) }] } })); // real none: null + "0"
    expect(none.proposals[0]).toMatchObject({ delayStartedAtMs: null, delayListVersion: null });
  });

  it('a missing object / absent json throws', async () => {
    const a = new SuiGrpcChainAdapter({ core: { async getObject() { return { object: { json: null } }; }, async getTransaction() { return null; } } } as never);
    await expect(a.getChainState(CHAIN_ID)).rejects.toThrow(/not found|unavailable/);
  });
});

// ---------------------------------------------------------------- getTxOutcome

const DIGEST = '5jQ8v1Yx4oQ2Zk9e7kR6pXJq3m2Wd8Zt1sBnVhC4uGfL';
const ev = (name: string, json: Record<string, unknown>, pkg = PKG, mod = 'audit_anchor') => ({
  packageId: pkg, module: mod, sender: A, eventType: `${pkg}::${mod}::${name}`, bcs: new Uint8Array(), json,
});
const okTx = (events: unknown[], sender = A) => ({
  $kind: 'Transaction',
  Transaction: { digest: DIGEST, status: { success: true, error: null }, events, transaction: { sender } },
});

interface Sleeper { sleeps: number[]; sleep(ms: number): Promise<void>; now(): number }
function clock(): Sleeper {
  let t = 0;
  const sleeps: number[] = [];
  return { sleeps, sleep: async (ms) => { sleeps.push(ms); t += ms; }, now: () => t };
}
function adapterWith(getTransaction: (a: unknown) => Promise<unknown>, c = clock()) {
  const calls: unknown[] = [];
  const client = { core: { async getObject() { throw new Error('unused'); }, async getTransaction(a: unknown) { calls.push(a); return getTransaction(a); } } };
  return { a: new SuiGrpcChainAdapter(client as never, { sleep: c.sleep, now: c.now }), calls, c };
}

describe('getTxOutcome', () => {
  it('success: parses every event kind from the package and the sender; asks for events and transaction', async () => {
    const { a, calls } = adapterWith(async () => okTx([
      ev('ChainCreated', { chain_id: CHAIN_ID, entity_ref: b64([1]), creator: A, creator_member_ref: b64([2]) }),
      ev('ProposalCreated', { chain_id: CHAIN_ID, proposal_id: '1', action: { '@variant': 'RemoveSigner', addr: B }, proposer: A, expires_at_ms: '9' }),
      ev('ProposalApproved', { chain_id: CHAIN_ID, proposal_id: '1', approver: B }),
      ev('ProposalCancelled', { chain_id: CHAIN_ID, proposal_id: '1', actor: A, reason: 3 }),
      ev('SnapshotAnchored', {
        chain_id: CHAIN_ID, seq: '1', period_id: b64([50]), manifest_hash: b64(fill(32, 1)), merkle_root: b64(fill(32, 2)),
        link: b64(fill(32, 3)), supersedes_seq: '0', proposal_id: '4', preparer: A, approvers: [A, B],
      }),
    ]));
    const out = await a.getTxOutcome(DIGEST, PKG);
    expect(calls[0]).toMatchObject({ digest: DIGEST, include: { events: true, transaction: true } });
    if (out.status !== 'success') throw new Error('expected success, got ' + out.status);
    expect(out.sender).toBe(A);
    expect(out.events).toEqual([
      { type: 'ChainCreated', chainId: CHAIN_ID, entityRef: Uint8Array.from([1]), creator: A, memberRef: Uint8Array.from([2]) },
      { type: 'ProposalCreated', chainId: CHAIN_ID, proposalId: 1n, proposer: A },
      { type: 'ProposalApproved', chainId: CHAIN_ID, proposalId: 1n, approver: B },
      { type: 'ProposalCancelled', chainId: CHAIN_ID, proposalId: 1n, by: A, reason: 'stale' },
      {
        type: 'SnapshotAnchored', chainId: CHAIN_ID, seq: 1n, periodId: Uint8Array.from([50]), manifestHash: Uint8Array.from(fill(32, 1)),
        merkleRoot: Uint8Array.from(fill(32, 2)), link: Uint8Array.from(fill(32, 3)), supersedesSeq: 0n, proposalId: 4n, preparer: A, approvers: [A, B],
      },
    ]);
  });

  it('cancel reason must be an integer number or a decimal-digit string of a known code', async () => {
    for (const bad of ['', '0x1', '4', null, 4, 1.5, -1, ' 1', '1 ']) {
      const { a } = adapterWith(async () => okTx([ev('ProposalCancelled', { chain_id: CHAIN_ID, proposal_id: '1', actor: A, reason: bad })]));
      await expect(a.getTxOutcome(DIGEST, PKG), JSON.stringify(bad)).rejects.toThrow(/reason/);
    }
    const { a } = adapterWith(async () => okTx([ev('ProposalCancelled', { chain_id: CHAIN_ID, proposal_id: '1', actor: A, reason: '2' })]));
    expect(await a.getTxOutcome(DIGEST, PKG)).toMatchObject({ events: [{ reason: 'expired' }] });
  });

  it('maps all four cancel reasons and refuses an unknown one', async () => {
    const reasons = ['withdrawn', 'vetoed', 'expired', 'stale'];
    for (const [i, r] of reasons.entries()) {
      const { a } = adapterWith(async () => okTx([ev('ProposalCancelled', { chain_id: CHAIN_ID, proposal_id: '1', actor: A, reason: i })]));
      const out = await a.getTxOutcome(DIGEST, PKG);
      expect(out).toMatchObject({ status: 'success', events: [{ reason: r }] });
    }
    const { a } = adapterWith(async () => okTx([ev('ProposalCancelled', { chain_id: CHAIN_ID, proposal_id: '1', actor: A, reason: 9 })]));
    await expect(a.getTxOutcome(DIGEST, PKG)).rejects.toThrow(/reason/);
  });

  it('drops an event with the right module and name from a DIFFERENT package', async () => {
    const forged = ev('SnapshotAnchored', {
      chain_id: CHAIN_ID, seq: '99', period_id: b64([]), manifest_hash: b64(fill(32, 9)), merkle_root: b64(fill(32, 9)),
      link: b64(fill(32, 9)), supersedes_seq: '0', proposal_id: '1', preparer: A, approvers: [A],
    }, OTHER_PKG);
    const real = ev('ProposalApproved', { chain_id: CHAIN_ID, proposal_id: '1', approver: B });
    const { a } = adapterWith(async () => okTx([forged, real]));
    const out = await a.getTxOutcome(DIGEST, PKG);
    expect(out).toMatchObject({ status: 'success' });
    if (out.status === 'success') expect(out.events.map((e) => e.type)).toEqual(['ProposalApproved']);
  });

  it('compares package addresses after normalising both sides (short / upper-case)', async () => {
    const normPkg = '0x' + '0'.repeat(63) + '2';
    const e = { ...ev('ProposalApproved', { chain_id: CHAIN_ID, proposal_id: '1', approver: B }, normPkg), eventType: '0x2::audit_anchor::ProposalApproved' };
    const { a } = adapterWith(async () => okTx([e]));
    const out = await a.getTxOutcome(DIGEST, '0X' + '0'.repeat(63) + '2');
    expect(out).toMatchObject({ status: 'success', events: [{ type: 'ProposalApproved' }] });
  });

  it('ignores other modules of the same package and events of our package that are not in ChainEvent', async () => {
    const { a } = adapterWith(async () => okTx([
      ev('ProposalApproved', { chain_id: CHAIN_ID, proposal_id: '1', approver: B }, PKG, 'other_module'),
      ev('SignerAdded', { chain_id: CHAIN_ID, proposal_id: '1', addr: B, member_ref: b64([1]) }),
    ]));
    const out = await a.getTxOutcome(DIGEST, PKG);
    expect(out).toMatchObject({ status: 'success', events: [] });
  });

  it('event addresses are emitted normalised', async () => {
    const { a } = adapterWith(async () => okTx([ev('ProposalApproved', { chain_id: '0XC1', proposal_id: '1', approver: '0xBB' })], '0XAA'));
    const out = await a.getTxOutcome(DIGEST, PKG);
    expect(out).toMatchObject({
      sender: '0x' + '0'.repeat(62) + 'aa',
      events: [{ chainId: '0x' + '0'.repeat(62) + 'c1', approver: '0x' + '0'.repeat(62) + 'bb' }],
    });
  });

  it('a malformed event of our package (missing field) throws rather than being skipped', async () => {
    const { a } = adapterWith(async () => okTx([ev('ProposalApproved', { chain_id: CHAIN_ID, approver: B })]));
    await expect(a.getTxOutcome(DIGEST, PKG)).rejects.toThrow(/proposal_id/);
  });

  it('aborted: reports the clever-error constant name when present, with the sender', async () => {
    const { a } = adapterWith(async () => ({
      $kind: 'FailedTransaction',
      FailedTransaction: {
        digest: DIGEST, events: [], transaction: { sender: B },
        status: { success: false, error: { $kind: 'MoveAbort', message: 'boom', MoveAbort: {
          abortCode: '9223372160000001', location: { package: PKG, module: 'audit_anchor', functionName: 'approve' },
          cleverError: { constantName: 'EProposalNotFound', lineNumber: 1 },
        } } },
      },
    }));
    expect(await a.getTxOutcome(DIGEST, PKG)).toEqual({ status: 'aborted', abortCode: 'EProposalNotFound', sender: B });
  });

  it('aborted without a constant name: module::function#code; other failures keep their kind', async () => {
    const { a } = adapterWith(async () => ({
      $kind: 'FailedTransaction',
      FailedTransaction: {
        digest: DIGEST, events: [], transaction: { sender: B },
        status: { success: false, error: { $kind: 'MoveAbort', message: 'x', MoveAbort: { abortCode: '7', location: { module: 'audit_anchor', functionName: 'approve' } } } },
      },
    }));
    expect(await a.getTxOutcome(DIGEST, PKG)).toMatchObject({ status: 'aborted', abortCode: 'audit_anchor::approve#7' });
    const { a: b } = adapterWith(async () => ({
      $kind: 'FailedTransaction',
      FailedTransaction: { digest: DIGEST, events: [], transaction: { sender: B }, status: { success: false, error: { $kind: 'InsufficientGas', message: 'no gas', InsufficientGas: null } } },
    }));
    expect(await b.getTxOutcome(DIGEST, PKG)).toMatchObject({ status: 'aborted', abortCode: 'InsufficientGas' });
  });

  it('notFound only after waiting up to the bound, using the injected clock (no real sleep)', async () => {
    const { a, c, calls } = adapterWith(async () => { throw new Error(`Transaction ${DIGEST} not found`); });
    const out = await a.getTxOutcome(DIGEST, PKG, { timeoutMs: 2000, pollMs: 500 });
    expect(out).toEqual({ status: 'notFound' });
    expect(c.now()).toBeGreaterThanOrEqual(2000);
    expect(c.now()).toBeLessThanOrEqual(2500);
    expect(calls.length).toBeGreaterThan(2);
  });

  it('a transaction that becomes readable while waiting is returned, not notFound', async () => {
    let n = 0;
    const { a } = adapterWith(async () => {
      if (++n < 3) throw new Error(`Transaction ${DIGEST} not found`);
      return okTx([]);
    });
    expect(await a.getTxOutcome(DIGEST, PKG, { timeoutMs: 10_000, pollMs: 100 })).toMatchObject({ status: 'success' });
    expect(n).toBe(3);
  });

  it('timeoutMs 0 asks exactly once', async () => {
    const { a, calls } = adapterWith(async () => { throw new Error(`Transaction ${DIGEST} not found`); });
    expect(await a.getTxOutcome(DIGEST, PKG, { timeoutMs: 0 })).toEqual({ status: 'notFound' });
    expect(calls.length).toBe(1);
  });

  it('transport errors are not notFound: they throw immediately', async () => {
    const { a, calls } = adapterWith(async () => { throw Object.assign(new Error('14 UNAVAILABLE: connection reset'), { code: 'UNAVAILABLE' }); });
    await expect(a.getTxOutcome(DIGEST, PKG)).rejects.toThrow(/UNAVAILABLE/);
    expect(calls.length).toBe(1);
  });

  it('call-target package id and original package id differ: events typed with the ORIGINAL id are kept, those typed with the call-target id are dropped', async () => {
    const ORIGINAL = PKG; const UPGRADED = '0x' + '77'.repeat(32);
    const { a } = adapterWith(async () => okTx([
      ev('ProposalApproved', { chain_id: CHAIN_ID, proposal_id: '1', approver: B }, ORIGINAL),
      ev('ProposalApproved', { chain_id: CHAIN_ID, proposal_id: '2', approver: B }, UPGRADED),
    ]));
    const out = await a.getTxOutcome(DIGEST, ORIGINAL);
    expect(out).toMatchObject({ status: 'success' });
    if (out.status === 'success') expect(out.events).toMatchObject([{ proposalId: 1n }]);
  });

  it('success without a readable sender is refused', async () => {
    const { a } = adapterWith(async () => ({ $kind: 'Transaction', Transaction: { digest: DIGEST, status: { success: true, error: null }, events: [], transaction: null } }));
    await expect(a.getTxOutcome(DIGEST, PKG)).rejects.toThrow(/sender/);
  });
});

// ---------------------------------------------------------------- fixtures copied from real testnet responses
// (package 0x853e..., chain 0x788eb6..., 2026-12-07; see task-5-report.md)

const REAL_CHAIN = '0x788eb60f95cf57c7794b76569d013b9c3c42268c55f6fd5560e86db682902f12';
const REAL_A = '0x38293dc1cb02b6b27e4443ddd8ee82a854f8c31fa11828d315e36b5fb6816293';
const REAL_B = '0xbb89f6c877a813a30fe104eab6b16e470a048c08124ba4105b3c325e65c858cd';

describe('real testnet responses', () => {
  it('chain object after one executed anchor (last anchor digest is base58 of the stored raw bytes)', async () => {
    const real = {
      admin_threshold: '2', anchor_threshold: '2', entity_ref: 'lJsf78Sb02i2Ufy/BFehffz4WnMV1jpUdPrkVWLjtyg=',
      id: REAL_CHAIN, last_anchor_digest: 'L42u4MFo37K5D+YlE11FYgQ+JzqzI6h/WutkE3B4Hf8=',
      last_anchor_manifest_hash: 'aKZXJzUoABu5xD0p0gCP4SypbfDWQqwVMNG/J/vdKmk=', last_anchor_proposal_id: '2',
      last_period: 'MjAyNi1RNA==', latest_link: 'TnyRNW89lj9HFYZ5UvKIk8WzGwIhF4tx628hYBwb2EY=', list_version: '1',
      next_proposal_id: '3', proposals: { contents: [] }, seq: '1',
      signers: { contents: [{ key: REAL_A, value: 'bWVtYmVyLWE=' }, { key: REAL_B, value: 'bWVtYmVyLWI=' }] }, version: '1',
    };
    const s = await new SuiGrpcChainAdapter(fakeObjects({ [REAL_CHAIN]: real }).client as never).getChainState(REAL_CHAIN);
    expect(s.seq).toBe(1n);
    expect(s.listVersion).toBe(1n);
    expect(Buffer.from(s.signers[0]!.memberRef).toString()).toBe('member-a');
    // "Hebtgm2g..."-style base58 digest string; equality with the real anchoring tx digest was checked in the e2e run
    expect(s.lastAnchor).toMatchObject({ proposalId: 2n, digest: toBase58(Buffer.from('L42u4MFo37K5D+YlE11FYgQ+JzqzI6h/WutkE3B4Hf8=', 'base64')) });
    expect(s.lastAnchor!.digest).toMatch(/^[1-9A-HJ-NP-Za-km-z]{43,44}$/);
  });

  it('open removal proposal whose delay started: Option<u64> is a bare string when Some, null when None', async () => {
    const real = chainJson({
      proposals: { contents: [{ key: '6', value: {
        action: { '@variant': 'RemoveSigner', addr: REAL_B },
        approvals: [{ addr: REAL_A, member_ref: 'bWVtYmVyLWE=' }],
        created_at_ms: '1796636656750', delay_list_version: '1', delay_started_at_ms: '1796636656750',
        expires_at_ms: '1797500656750', proposer: REAL_A, proposer_member: 'bWVtYmVyLWE=',
      } }] },
    });
    const s = await stateOf(real);
    expect(s.proposals[0]).toMatchObject({ id: 6n, delayStartedAtMs: 1796636656750n, delayListVersion: 1n, expiresAtMs: 1797500656750n });
  });

  it('getChainInitialSharedVersion reads owner.Shared (real shape) and refuses non-shared objects', async () => {
    const mk = (owner: unknown) => new SuiGrpcChainAdapter({ core: { async getObject() { return { object: { owner } }; }, async getTransaction() { return null; } } } as never);
    expect(await mk({ $kind: 'Shared', Shared: { initialSharedVersion: '1119188936' } }).getChainInitialSharedVersion(REAL_CHAIN)).toBe(1119188936n);
    await expect(mk({ $kind: 'AddressOwner', AddressOwner: REAL_A }).getChainInitialSharedVersion(REAL_CHAIN)).rejects.toThrow(/not a shared object/);
  });

  it('real on-chain abort (FailedTransaction with cleverError) maps to the constant name', async () => {
    const real = {
      $kind: 'FailedTransaction',
      FailedTransaction: {
        digest: '4LujAjeTtafMWCSwHqAJMWULNj2LSK7sk6yABcxBWsR1', epoch: null,
        status: { success: false, error: {
          $kind: 'MoveAbort', command: 0,
          message: "MoveAbort in 1st command, 'EProposalNotFound': no open proposal with this id, in '0x853e...::audit_anchor::assert_live' (line 579)",
          MoveAbort: {
            abortCode: '13906836661130625043',
            location: { package: PKG, module: 'audit_anchor', function: 12, instruction: 9, functionName: 'assert_live' },
            cleverError: { lineNumber: 579, constantName: 'EProposalNotFound', value: 'no open proposal with this id' },
          },
        } },
        transaction: { sender: REAL_B }, events: [],
      },
    };
    const { a } = adapterWith(async () => real);
    expect(await a.getTxOutcome('4LujAjeTtafMWCSwHqAJMWULNj2LSK7sk6yABcxBWsR1', PKG)).toEqual({ status: 'aborted', abortCode: 'EProposalNotFound', sender: REAL_B });
  });

  it('real approve events: ProposalApproved + SnapshotAnchored from the package', async () => {
    const mk = (type: string, json: Record<string, unknown>) => ({ packageId: PKG, module: 'audit_anchor', sender: REAL_B, eventType: `${PKG}::audit_anchor::${type}`, bcs: new Uint8Array(), json });
    const { a } = adapterWith(async () => okTx([
      mk('ProposalApproved', { approver: REAL_B, chain_id: REAL_CHAIN, proposal_id: '2' }),
      mk('SnapshotAnchored', {
        approvers: [REAL_A, REAL_B], chain_id: REAL_CHAIN, link: 'TnyRNW89lj9HFYZ5UvKIk8WzGwIhF4tx628hYBwb2EY=',
        manifest_hash: 'aKZXJzUoABu5xD0p0gCP4SypbfDWQqwVMNG/J/vdKmk=', merkle_root: 'OyZSFQpfWspnHWL1B77yjsFlybms0RhmTgB3AZDwcyQ=',
        period_id: 'MjAyNi1RNA==', preparer: REAL_A, proposal_id: '2', seq: '1', supersedes_seq: '0',
      }),
    ], REAL_B));
    const out = await a.getTxOutcome(DIGEST, PKG);
    expect(out).toMatchObject({ status: 'success', sender: REAL_B });
    if (out.status === 'success') {
      const anchored = out.events.find((e) => e.type === 'SnapshotAnchored');
      expect(anchored).toMatchObject({ seq: 1n, proposalId: 2n, preparer: REAL_A, approvers: [REAL_A, REAL_B] });
      expect(Buffer.from((anchored as { periodId: Uint8Array }).periodId).toString()).toBe('2026-Q4');
    }
  });

  it('real NOT_FOUND RpcError for THIS digest (URL-encoded message, measured on testnet) is notFound; INTERNAL "fetch failed" throws', async () => {
    const d = '5dCjT1KAyUxdb66Wyknha21E2ikK4TFkX6pESS5A3zEP';
    const nf = Object.assign(new Error('Transaction%205dCjT1KAyUxdb66Wyknha21E2ikK4TFkX6pESS5A3zEP%20not%20found'), { name: 'RpcError', code: 'NOT_FOUND' });
    expect(await adapterWith(async () => { throw nf; }).a.getTxOutcome(d, PKG, { timeoutMs: 0 })).toEqual({ status: 'notFound' });
    const tr = Object.assign(new Error('fetch failed'), { name: 'RpcError', code: 'INTERNAL' });
    await expect(adapterWith(async () => { throw tr; }).a.getTxOutcome(d, PKG, { timeoutMs: 0 })).rejects.toThrow(/fetch failed/);
  });

  it('a bare NOT_FOUND code (grpc-web maps any HTTP 404 to it) is a transport error and throws', async () => {
    const http404 = Object.assign(new Error('Not Found'), { name: 'RpcError', code: 'NOT_FOUND' });
    const { a, calls } = adapterWith(async () => { throw http404; });
    await expect(a.getTxOutcome(DIGEST, PKG)).rejects.toThrow(/Not Found/);
    expect(calls.length).toBe(1);
  });

  it('a NOT_FOUND that names a DIFFERENT digest throws', async () => {
    const other = Object.assign(new Error('Transaction%20' + 'OtherDigest111' + '%20not%20found'), { code: 'NOT_FOUND' });
    await expect(adapterWith(async () => { throw other; }).a.getTxOutcome(DIGEST, PKG, { timeoutMs: 0 })).rejects.toThrow(/OtherDigest/);
  });

  it('an error that merely mentions "not found" (DNS, wrong endpoint) is a transport error, not notFound', async () => {
    const dns = Object.assign(new Error('getaddrinfo ENOTFOUND host; route not found'), { code: 'UNAVAILABLE' });
    await expect(adapterWith(async () => { throw dns; }).a.getTxOutcome(DIGEST, PKG, { timeoutMs: 0 })).rejects.toThrow(/ENOTFOUND/);
  });
});
