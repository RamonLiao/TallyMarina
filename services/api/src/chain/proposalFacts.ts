// What the contract (audit_anchor.move: eligibility / settle / is_valid_approval / assert_live) would decide about an
// open proposal right now. These are HINTS for the UI and a preflight that saves sponsorships that would abort; the
// chain still enforces everything. Keep in step with the Move code: R2 (votes per member, approval bound to the member
// it was made as), R3 (needed = min(threshold, eligible members)), R5 (a removal proposed by ANOTHER member recuses the
// member who owns the target address), R6 (exactly one eligible member left on a removal = delayed), R8 (expiry),
// R10 (an anchor proposal dies when chain.seq moved past its base), R16 (everything recomputed from the current list).
import type { ChainState, OpenProposal } from '@subledger/anchor-svc';

export const REMOVAL_DELAY_MS = 259_200_000n;
export const MAX_SIGNERS = 32;
export const MAX_OPEN_PER_MEMBER = 3;

export const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

export type StaleReason = 'expired' | 'seqMoved' | 'superseded';

export interface ProposalFacts {
  /** Member codes (hex) entitled to decide this proposal now. */
  eligible: Set<string>;
  /** The recused member (hex), if any. */
  subject: string | null;
  votesHave: number;
  votesNeeded: number;
  /** One eligible member decides a removal alone: delayed, vetoable by the subject. */
  delayed: boolean;
  /** Member codes (hex) that have a valid approval, eligible or not (the contract's has_member_approved). */
  approvedMembers: Set<string>;
  /** Approvals that count toward the votes (by address, as the contract's counted_approvers). */
  countedAddresses: Set<string>;
  /** Only values `prune` can clear. 'superseded' is never produced by the chain rules; reserved for Task 7. */
  staleReason: StaleReason | null;
  /** A started delay that is still valid against the current list; null = not started or voided by a list change. */
  delayEndsAtMs: bigint | null;
}

export function memberOfAddress(state: ChainState, address: string): string | null {
  const s = state.signers.find((x) => x.address === address);
  return s ? hex(s.memberRef) : null;
}

/** R3: needed = min(threshold of the kind, eligible members). The one place this rule lives. */
function votesNeededFor(state: ChainState, isAnchor: boolean, eligibleCount: number): number {
  return Math.min(Number(isAnchor ? state.anchorThreshold : state.adminThreshold), eligibleCount);
}

/** Votes an anchor proposal created now would need: nobody is recused, so every member on the list is eligible. */
export function anchorVotesNeeded(state: ChainState): number {
  return votesNeededFor(state, true, new Set(state.signers.map((s) => hex(s.memberRef))).size);
}

export function proposalFacts(state: ChainState, p: OpenProposal, nowMs: bigint): ProposalFacts {
  const memberByAddr = new Map(state.signers.map((s) => [s.address, hex(s.memberRef)]));
  const proposerMember = hex(p.proposerMemberRef);

  let subject: string | null = null;
  if (p.action.kind === 'removeSigner') {
    const target = memberByAddr.get(p.action.address);
    if (target !== undefined && target !== proposerMember) subject = target;
  }
  const eligible = new Set<string>();
  for (const m of memberByAddr.values()) if (m !== subject) eligible.add(m);

  const votesNeeded = votesNeededFor(state, p.action.kind === 'anchor', eligible.size);

  const approvedMembers = new Set<string>();
  const voted = new Set<string>();
  const countedAddresses = new Set<string>();
  for (const a of p.approvals) {
    const m = hex(a.memberRef);
    if (memberByAddr.get(a.address) !== m) continue; // R2: address gone, or now under another member
    approvedMembers.add(m);
    if (eligible.has(m) && !voted.has(m)) { voted.add(m); countedAddresses.add(a.address); }
  }

  let staleReason: StaleReason | null = null;
  if (nowMs >= p.expiresAtMs) staleReason = 'expired';
  else if (p.action.kind === 'anchor' && p.action.baseSeq !== state.seq) staleReason = 'seqMoved';

  const delayValid = p.delayStartedAtMs !== null && p.delayListVersion === state.listVersion;
  return {
    eligible, subject, votesHave: voted.size, votesNeeded,
    delayed: subject !== null && eligible.size === 1,
    approvedMembers, countedAddresses, staleReason,
    delayEndsAtMs: delayValid ? p.delayStartedAtMs! + REMOVAL_DELAY_MS : null,
  };
}

export interface Powers {
  canApprove: boolean; canVeto: boolean; canWithdraw: boolean; canExecute: boolean; canPrune: boolean;
}

/**
 * What a person holding `myAddresses` (their unrevoked credentials that are on the list) may do. Mirrors the contract
 * per sender address: approve needs a live proposal and an eligible member that has not approved; withdraw is the
 * proposing member; veto is the recused member of a one-person removal (no liveness check in the contract);
 * execute_matured needs the count met and, for a delayed removal, a valid started delay that has elapsed.
 */
export function powers(state: ChainState, p: OpenProposal, f: ProposalFacts, myAddresses: string[], nowMs: bigint): Powers {
  const mine = [...new Set(myAddresses.map((a) => memberOfAddress(state, a)).filter((m): m is string => m !== null))];
  const live = f.staleReason === null;
  const proposerMember = hex(p.proposerMemberRef);
  // R16: a delayed removal whose delay is not started or was voided by a list change is accepted by execute_matured: it
  // (re)starts the 72 h clock and returns without aborting. Only a valid, not yet elapsed delay makes it abort (ENotMatured).
  const matured = !f.delayed || f.delayEndsAtMs === null || nowMs >= f.delayEndsAtMs;
  return {
    canApprove: live && mine.some((m) => f.eligible.has(m) && !f.approvedMembers.has(m)),
    canWithdraw: mine.includes(proposerMember),
    canVeto: f.subject !== null && f.eligible.size === 1 && mine.includes(f.subject),
    canExecute: mine.length > 0 && live && f.votesHave >= f.votesNeeded && matured,
    canPrune: mine.length > 0 && f.staleReason !== null,
  };
}
