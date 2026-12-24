import { describe, it, expect } from 'vitest';
import type { ChainState, OpenProposal } from '@subledger/anchor-svc';
import { powers, proposalFacts, REMOVAL_DELAY_MS } from '../src/chain/proposalFacts.js';

// Pure rules of the contract as the API mirrors them (audit_anchor.move eligibility / settle / is_valid_approval).
const A = '0x' + 'a'.repeat(64); const A2 = '0x' + 'a2'.repeat(32); const B = '0x' + 'b'.repeat(64); const C = '0x' + 'c'.repeat(64);
const m = (s: string) => new TextEncoder().encode(s);
const NOW = 1_000_000n;

function state(over: Partial<ChainState> = {}): ChainState {
  return {
    entityRef: new Uint8Array(32), latestLink: new Uint8Array(32), seq: 0n, version: 1n, listVersion: 5n,
    signers: [{ address: A, memberRef: m('alice') }, { address: B, memberRef: m('bob') }],
    adminThreshold: 2n, anchorThreshold: 2n, proposals: [], lastAnchor: null, ...over,
  };
}
function prop(over: Partial<OpenProposal> = {}): OpenProposal {
  return {
    id: 1n, action: { kind: 'setThresholds', admin: 2n, anchor: 1n }, proposer: A, proposerMemberRef: m('alice'),
    approvals: [{ address: A, memberRef: m('alice') }], createdAtMs: 0n, expiresAtMs: NOW + 1000n,
    delayStartedAtMs: null, delayListVersion: null, ...over,
  };
}

describe('proposalFacts (mirrors the contract)', () => {
  it('R2: an approval counts only while its address is on the list under the member it approved as', () => {
    // alice's address A was removed and re-added under another member: the old approval must not count for that member
    const st = state({ signers: [{ address: A, memberRef: m('mallory') }, { address: B, memberRef: m('bob') }] });
    const f = proposalFacts(st, prop(), NOW);
    expect(f.votesHave).toBe(0);
    expect(f.approvedMembers.has(Buffer.from(m('alice')).toString('hex'))).toBe(false);
    expect(f.approvedMembers.size).toBe(0);
  });

  it('R2/R3: two addresses of one member are one vote, and needed is capped by the number of eligible members', () => {
    const st = state({ signers: [{ address: A, memberRef: m('alice') }, { address: A2, memberRef: m('alice') }], adminThreshold: 3n });
    const f = proposalFacts(st, prop({ approvals: [{ address: A, memberRef: m('alice') }, { address: A2, memberRef: m('alice') }] }), NOW);
    expect([f.votesHave, f.votesNeeded]).toEqual([1, 1]);
  });

  it('R5: removing another member\'s address recuses that member; removing your own address does not', () => {
    const others = proposalFacts(state(), prop({ action: { kind: 'removeSigner', address: B } }), NOW);
    expect(others.subject).toBe(Buffer.from(m('bob')).toString('hex'));
    expect(others.eligible.size).toBe(1);
    expect(others.delayed).toBe(true);
    const own = proposalFacts(state(), prop({ action: { kind: 'removeSigner', address: A } }), NOW);
    expect([own.subject, own.eligible.size, own.delayed]).toEqual([null, 2, false]);
  });

  it('R16: a started delay is void once the list changed since it started', () => {
    const p = prop({ action: { kind: 'removeSigner', address: B }, delayStartedAtMs: 10n, delayListVersion: 5n });
    expect(proposalFacts(state(), p, NOW).delayEndsAtMs).toBe(10n + REMOVAL_DELAY_MS);
    expect(proposalFacts(state({ listVersion: 6n }), p, NOW).delayEndsAtMs).toBeNull();
  });

  it('R8/R10: expired wins over a moved seq; an anchor proposal is stale once chain.seq moved', () => {
    const anchor = prop({ action: { kind: 'anchor', manifestHash: new Uint8Array(32), merkleRoot: new Uint8Array(32), periodId: m('p'), baseSeq: 0n, supersedesSeq: 0n } });
    expect(proposalFacts(state(), anchor, NOW).staleReason).toBeNull();
    expect(proposalFacts(state({ seq: 1n }), anchor, NOW).staleReason).toBe('seqMoved');
    expect(proposalFacts(state({ seq: 1n }), anchor, anchor.expiresAtMs).staleReason).toBe('expired');
    expect(proposalFacts(state({ seq: 9n }), prop(), NOW).staleReason).toBeNull();   // only anchors go stale by seq
  });

  it('powers: execute needs the count met and, when delayed, an elapsed valid delay; approve needs a live proposal', () => {
    const p = prop({ action: { kind: 'removeSigner', address: B }, delayStartedAtMs: 10n, delayListVersion: 5n });
    const f = proposalFacts(state(), p, NOW);
    expect(powers(state(), p, f, [A], NOW).canExecute).toBe(false);
    const late = 10n + REMOVAL_DELAY_MS;
    const f2 = proposalFacts(state(), { ...p, expiresAtMs: late + 1000n }, late);
    expect(powers(state(), { ...p, expiresAtMs: late + 1000n }, f2, [A], late).canExecute).toBe(true);
    // delay not started, or voided by a list change, with the count met: execute_matured is accepted (it restarts the delay)
    const unstarted = prop({ action: { kind: 'removeSigner', address: B } });
    expect(powers(state(), unstarted, proposalFacts(state(), unstarted, NOW), [A], NOW).canExecute).toBe(true);
    const voided = prop({ action: { kind: 'removeSigner', address: B }, delayStartedAtMs: 10n, delayListVersion: 4n });
    expect(powers(state(), voided, proposalFacts(state(), voided, NOW), [A], NOW).canExecute).toBe(true);
    // ... but not when the count is not met (the contract aborts EVotesNotMet)
    const unmet = prop({ action: { kind: 'removeSigner', address: B }, approvals: [] });
    expect(powers(state(), unmet, proposalFacts(state(), unmet, NOW), [A], NOW).canExecute).toBe(false);
    // not on the list -> no power at all
    expect(powers(state(), p, f2, [C], late)).toEqual({ canApprove: false, canVeto: false, canWithdraw: false, canExecute: false, canPrune: false });
  });
});
