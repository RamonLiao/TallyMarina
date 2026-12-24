/**
 * In-memory stand-in for the chain and for Enoki: implements ChainPort (reads) and GasSponsorPort (sponsor/execute).
 *
 * It decodes the TransactionKind bytes the service really built (not the intent), so tests see exactly what would go on
 * chain: which function, which member code, which package. It applies a compact port of the contract's rules
 * (move/audit_anchor: authorize, caps, eligibility/recusal, votes per member, delay, expiry, settle) and emits the
 * events the real adapter would parse. The authority for contract rules is the Move test suite; this covers only the
 * paths the API tests use.
 *
 * Import: `import { makeFakeChain } from './support/fakeChain.js'` (tests under test/), `'../support/fakeChain.js'` (test/<dir>/).
 */
import { bcs } from '@mysten/sui/bcs';
import { Transaction } from '@mysten/sui/transactions';
import { fromBase64, toBase64 } from '@mysten/sui/utils';
import {
  buildChainTx, normalizeAddress,
  type ChainEvent, type ChainIntent, type ChainState, type OpenProposal, type ProposalAction, type TxOutcome,
} from '@subledger/anchor-svc';
import type { ChainPort, GasSponsorPort } from '../../src/chain/ports.js';

const PROPOSAL_TTL_MS = 604_800_000n;
const REMOVAL_DELAY_MS = 259_200_000n;
const MAX_SIGNERS = 32;
const MAX_OPEN_PER_MEMBER = 3;
const CLOCK_ID = normalizeAddress('0x6');
/** The gas owner and the gas coin of every sponsored transaction the fake issues (a real Enoki sponsor would pick its own). */
const SPONSOR_ADDRESS = `0x${'5b'.repeat(32)}`;
const GAS_COIN = { objectId: `0x${'5c'.repeat(32)}`, version: '1', digest: '11111111111111111111111111111111' };

class Abort extends Error { constructor(public readonly code: string) { super(code); } }
const hexOf = (b: Uint8Array) => Buffer.from(b).toString('hex');
const eq = (a: Uint8Array, b: Uint8Array) => hexOf(a) === hexOf(b);

type Arg = { obj: string } | { pure: Uint8Array };
interface Decoded { target: string; fn: string; args: Arg[] }

function decode(txKind: string): Decoded {
  const k = bcs.TransactionKind.parse(fromBase64(txKind)) as unknown as {
    ProgrammableTransaction: {
      inputs: ({ Object: { SharedObject: { objectId: string } } } | { Pure: { bytes: string } })[];
      commands: { MoveCall: { package: string; module: string; function: string; arguments: { Input: number }[] } }[];
    };
  };
  const pt = k.ProgrammableTransaction;
  if (pt.commands.length !== 1) throw new Error('fakeChain: expected exactly one command');
  const c = pt.commands[0]!.MoveCall;
  const args = c.arguments.map((a): Arg => {
    const i = pt.inputs[a.Input]!;
    if ('Pure' in i) return { pure: fromBase64(i.Pure.bytes) };
    return { obj: normalizeAddress(i.Object.SharedObject.objectId) };
  });
  return { target: `${normalizeAddress(c.package)}::${c.module}::${c.function}`, fn: c.function, args };
}

const pureVec = (a: Arg | undefined) => Uint8Array.from(bcs.vector(bcs.u8()).parse((a as { pure: Uint8Array }).pure));
const pureAddr = (a: Arg | undefined) => normalizeAddress(bcs.Address.parse((a as { pure: Uint8Array }).pure));
const pureU64 = (a: Arg | undefined) => BigInt(bcs.u64().parse((a as { pure: Uint8Array }).pure));
const objId = (a: Arg | undefined) => (a as { obj: string }).obj;

export type ExecuteMode = 'ok' | 'timeoutButLands' | 'aborts' | 'neverLands';

export interface FakeChain extends ChainPort, GasSponsorPort {
  /** Number of `sponsor` calls that reached the port (the counter C4 asserts is 0 for every refused request). */
  sponsorCalls: number;
  executeCalls: number;
  /** The next `execute` call behaves like this (then back to 'ok'). `abortCode` is what an abort reports. */
  nextExecute(mode: ExecuteMode, abortCode?: string): void;
  /** The next `sponsor` call throws this (Enoki down). */
  failNextSponsor(err?: Error): void;
  /** The next ChainCreated event reports these instead of the truth (a landed transaction that is not what was built). */
  tamperNextCreate(o: { entityRef?: Uint8Array; creator?: string; memberRef?: Uint8Array; outcomeSender?: string }): void;
  /** The next `n` reads of each chain object return the version before the latest change (a lagging fullnode). */
  lagReads(n: number): void;
  /** Transport failures on the chain reads. */
  breakReads(o: { state?: boolean; outcome?: boolean }): void;
  /** A call that did not go through the service (a signer paying their own gas). Returns the outcome and digest. */
  direct(sender: string, intent: ChainIntent): Promise<{ digest: string; outcome: TxOutcome }>;
  /** Make a sponsored-but-not-yet-executed digest land now, as if executed elsewhere (e.g. after a crash). */
  landNow(digest: string): TxOutcome;
  readonly stateReads: number;
  stateOf(chainId: string): ChainState;
  chainIds(): string[];
}

export function makeFakeChain(o: { now: () => number }): FakeChain {
  interface Obj { state: ChainState; history: ChainState[]; nextId: bigint }
  const objs = new Map<string, Obj>();
  const sponsored = new Map<string, { sender: string; d: Decoded }>();
  const outcomes = new Map<string, TxOutcome>();
  let seqNo = 0;
  let mode: { m: ExecuteMode; code: string } = { m: 'ok', code: 'EProposalNotFound' };
  let sponsorFailure: Error | null = null;
  let tamper: { entityRef?: Uint8Array; creator?: string; memberRef?: Uint8Array; outcomeSender?: string } | null = null;
  let lag = 0;
  let broken = { state: false, outcome: false };
  let stateReads = 0;

  const now = () => BigInt(o.now());

  function eligibility(st: ChainState, p: OpenProposal): { eligible: Uint8Array[]; subject: Uint8Array | null } {
    let subject: Uint8Array | null = null;
    if (p.action.kind === 'removeSigner') {
      const addr = p.action.address;
      const target = st.signers.find((s) => s.address === addr);
      if (target && !eq(target.memberRef, p.proposerMemberRef)) subject = target.memberRef;
    }
    const eligible: Uint8Array[] = [];
    for (const s of st.signers) {
      if (!eligible.some((e) => eq(e, s.memberRef)) && !(subject && eq(subject, s.memberRef))) eligible.push(s.memberRef);
    }
    return { eligible, subject };
  }
  const validApproval = (st: ChainState, a: { address: string; memberRef: Uint8Array }) =>
    st.signers.some((s) => s.address === a.address && eq(s.memberRef, a.memberRef));
  function counted(st: ChainState, p: OpenProposal, eligible: Uint8Array[]): string[] {
    const voted: Uint8Array[] = []; const out: string[] = [];
    for (const a of p.approvals) {
      if (validApproval(st, a) && eligible.some((e) => eq(e, a.memberRef)) && !voted.some((v) => eq(v, a.memberRef))) {
        voted.push(a.memberRef); out.push(a.address);
      }
    }
    return out;
  }
  const authorize = (st: ChainState, sender: string): Uint8Array => {
    const s = st.signers.find((x) => x.address === sender);
    if (!s) throw new Abort('ENotSigner');
    return s.memberRef;
  };
  const isStale = (st: ChainState, a: ProposalAction) => a.kind === 'anchor' && a.baseSeq !== st.seq;
  function assertLive(st: ChainState, id: bigint): OpenProposal {
    const p = st.proposals.find((x) => x.id === id);
    if (!p) throw new Abort('EProposalNotFound');
    if (now() >= p.expiresAtMs) throw new Abort('EProposalExpired');
    if (isStale(st, p.action)) throw new Abort('EStaleAnchor');
    return p;
  }
  const remove = (st: ChainState, id: bigint) => { st.proposals = st.proposals.filter((p) => p.id !== id); };

  function execute(st: ChainState, chainId: string, p: OpenProposal, ev: ChainEvent[], digest: string): void {
    remove(st, p.id);
    const a = p.action;
    if (a.kind === 'addSigner') {
      if (st.signers.some((s) => s.address === a.address)) throw new Abort('ESignerExists');
      if (st.signers.length >= MAX_SIGNERS) throw new Abort('ETooManySigners');
      st.signers.push({ address: a.address, memberRef: a.memberRef }); st.listVersion += 1n;
    } else if (a.kind === 'removeSigner') {
      if (!st.signers.some((s) => s.address === a.address)) throw new Abort('ESignerNotFound');
      if (st.signers.length <= 1) throw new Abort('ELastSigner');
      st.signers = st.signers.filter((s) => s.address !== a.address); st.listVersion += 1n;
    } else if (a.kind === 'setThresholds') {
      st.adminThreshold = a.admin; st.anchorThreshold = a.anchor;
    } else {
      if (a.baseSeq !== st.seq) throw new Abort('EStaleAnchor');
      const { eligible } = eligibility(st, p);
      const approvers = counted(st, p, eligible);
      st.seq += 1n; st.latestLink = Uint8Array.from({ length: 32 }, (_, i) => (Number(st.seq) + i) % 256);
      st.lastAnchor = { proposalId: p.id, manifestHash: a.manifestHash, digest };
      ev.push({ type: 'SnapshotAnchored', chainId, seq: st.seq, periodId: a.periodId, manifestHash: a.manifestHash, merkleRoot: a.merkleRoot,
        link: st.latestLink, supersedesSeq: a.supersedesSeq, proposalId: p.id, preparer: p.proposer, approvers });
    }
  }

  function settle(st: ChainState, chainId: string, id: bigint, executing: boolean, ev: ChainEvent[], digest: string): void {
    const p = st.proposals.find((x) => x.id === id)!;
    const { eligible, subject } = eligibility(st, p);
    const threshold = p.action.kind === 'anchor' ? st.anchorThreshold : st.adminThreshold;
    const needed = Math.min(Number(threshold), eligible.length);
    const delayed = subject !== null && eligible.length === 1;
    const votes = counted(st, p, eligible).length;
    if (votes < needed) { if (executing) throw new Abort('EVotesNotMet'); return; }
    if (delayed) {
      const valid = p.delayStartedAtMs !== null && p.delayListVersion === st.listVersion;
      if (!valid) {
        p.delayStartedAtMs = now(); p.delayListVersion = st.listVersion; p.expiresAtMs = now() + REMOVAL_DELAY_MS + PROPOSAL_TTL_MS;
        return;
      }
      if (!executing) return;
      if (now() < p.delayStartedAtMs! + REMOVAL_DELAY_MS) throw new Abort('ENotMatured');
    }
    execute(st, chainId, p, ev, digest);
  }

  function run(sender: string, d: Decoded, digest: string): TxOutcome {
    try {
      const ev: ChainEvent[] = [];
      if (d.fn === 'create_chain') {
        const memberRef = pureVec(d.args[1]);
        const id = normalizeAddress(`0x${(0xc0de00 + objs.size + 1).toString(16)}`);
        const state: ChainState = {
          entityRef: pureVec(d.args[0]), latestLink: new Uint8Array(32), seq: 0n, version: 1n, listVersion: 0n,
          signers: [{ address: sender, memberRef }], adminThreshold: 2n, anchorThreshold: 2n, proposals: [], lastAnchor: null,
        };
        objs.set(id, { state, history: [], nextId: 1n });
        ev.push({ type: 'ChainCreated', chainId: id, entityRef: tamper?.entityRef ?? state.entityRef, creator: tamper?.creator ?? sender, memberRef: tamper?.memberRef ?? memberRef });
        const reportedSender = tamper?.outcomeSender ?? sender;
        tamper = null;
        const out: TxOutcome = { status: 'success', events: ev, sender: reportedSender };
        outcomes.set(digest, out);
        return out;
      }
      const chainId = objId(d.args[0]);
      const obj = objs.get(chainId);
      if (!obj) throw new Abort('EObjectNotFound');
      const st = structuredClone(obj.state);
      const member = authorizeOrPrune(st, sender, d.fn);
      const propose = (action: ProposalAction) => {
        if (st.proposals.filter((p) => eq(p.proposerMemberRef, member!)).length >= MAX_OPEN_PER_MEMBER) throw new Abort('ETooManyOpenProposals');
        const id = obj.nextId; obj.nextId += 1n;
        st.proposals.push({
          id, action, proposer: sender, proposerMemberRef: member!, approvals: [{ address: sender, memberRef: member! }],
          createdAtMs: now(), expiresAtMs: now() + PROPOSAL_TTL_MS, delayStartedAtMs: null, delayListVersion: null,
        });
        ev.push({ type: 'ProposalCreated', chainId, proposalId: id, proposer: sender });
        settle(st, chainId, id, false, ev, digest);
      };
      switch (d.fn) {
        case 'propose_add_signer': {
          const address = pureAddr(d.args[1]);
          if (st.signers.some((s) => s.address === address)) throw new Abort('ESignerExists');
          if (st.signers.length >= MAX_SIGNERS) throw new Abort('ETooManySigners');
          propose({ kind: 'addSigner', address, memberRef: pureVec(d.args[2]) });
          break;
        }
        case 'propose_remove_signer': {
          const address = pureAddr(d.args[1]);
          if (!st.signers.some((s) => s.address === address)) throw new Abort('ESignerNotFound');
          propose({ kind: 'removeSigner', address });
          break;
        }
        case 'propose_set_thresholds': {
          const admin = pureU64(d.args[1]); const anchor = pureU64(d.args[2]);
          if (admin < 2n) throw new Abort('EAdminThresholdTooLow');
          if (anchor < 1n) throw new Abort('EAnchorThresholdTooLow');
          if (admin > 32n || anchor > 32n) throw new Abort('EThresholdTooHigh');
          propose({ kind: 'setThresholds', admin, anchor });
          break;
        }
        case 'propose_anchor':
          propose({ kind: 'anchor', manifestHash: pureVec(d.args[1]), merkleRoot: pureVec(d.args[2]), periodId: pureVec(d.args[3]), baseSeq: pureU64(d.args[4]), supersedesSeq: pureU64(d.args[5]) });
          break;
        case 'approve': {
          const id = pureU64(d.args[1]);
          const p = assertLive(st, id);
          const { eligible } = eligibility(st, p);
          if (!eligible.some((e) => eq(e, member!))) throw new Abort('ESubjectCannotApprove');
          if (p.approvals.some((a) => validApproval(st, a) && eq(a.memberRef, member!))) throw new Abort('EMemberAlreadyApproved');
          p.approvals.push({ address: sender, memberRef: member! });
          ev.push({ type: 'ProposalApproved', chainId, proposalId: id, approver: sender });
          settle(st, chainId, id, false, ev, digest);
          break;
        }
        case 'withdraw': {
          const id = pureU64(d.args[1]);
          const p = st.proposals.find((x) => x.id === id);
          if (!p) throw new Abort('EProposalNotFound');
          if (!eq(p.proposerMemberRef, member!)) throw new Abort('ENotProposer');
          remove(st, id);
          ev.push({ type: 'ProposalCancelled', chainId, proposalId: id, by: sender, reason: 'withdrawn' });
          break;
        }
        case 'veto': {
          const id = pureU64(d.args[1]);
          const p = st.proposals.find((x) => x.id === id);
          if (!p) throw new Abort('EProposalNotFound');
          const { eligible, subject } = eligibility(st, p);
          if (!subject || eligible.length !== 1) throw new Abort('ENotVetoable');
          if (!eq(subject, member!)) throw new Abort('ENotSubject');
          remove(st, id);
          ev.push({ type: 'ProposalCancelled', chainId, proposalId: id, by: sender, reason: 'vetoed' });
          break;
        }
        case 'execute_matured': {
          const id = pureU64(d.args[1]);
          assertLive(st, id);
          settle(st, chainId, id, true, ev, digest);
          break;
        }
        case 'prune': {
          const id = pureU64(d.args[1]);
          const p = st.proposals.find((x) => x.id === id);
          if (!p) throw new Abort('EProposalNotFound');
          const expired = now() >= p.expiresAtMs; const stale = isStale(st, p.action);
          if (!expired && !stale) throw new Abort('EProposalLive');
          remove(st, id);
          ev.push({ type: 'ProposalCancelled', chainId, proposalId: id, by: sender, reason: expired ? 'expired' : 'stale' });
          break;
        }
        default: throw new Error(`fakeChain: unsupported function ${d.fn}`);
      }
      obj.history.push(obj.state);
      obj.state = st;
      const out: TxOutcome = { status: 'success', events: ev, sender };
      outcomes.set(digest, out);
      return out;
    } catch (e) {
      if (!(e instanceof Abort)) throw e;
      const out: TxOutcome = { status: 'aborted', abortCode: e.code, sender };
      outcomes.set(digest, out);
      return out;
    }
  }
  function authorizeOrPrune(st: ChainState, sender: string, fn: string): Uint8Array | null {
    return fn === 'prune' ? null : authorize(st, sender);
  }

  const fake: FakeChain = {
    sponsorCalls: 0,
    executeCalls: 0,
    get stateReads() { return stateReads; },
    nextExecute(m, code = 'EProposalNotFound') { mode = { m, code }; },
    failNextSponsor(err = new Error('enoki: 503')) { sponsorFailure = err; },
    tamperNextCreate(t) { tamper = t; },
    lagReads(n) { lag = n; },
    breakReads(b) { broken = { state: b.state ?? broken.state, outcome: b.outcome ?? broken.outcome }; },

    async sponsor({ txKind, sender, allowedMoveCallTargets }) {
      fake.sponsorCalls += 1;
      if (sponsorFailure) { const e = sponsorFailure; sponsorFailure = null; throw e; }
      const d = decode(txKind);
      if (!allowedMoveCallTargets.includes(d.target)) throw new Error(`fakeChain: ${d.target} is not in allowedMoveCallTargets`);
      const digest = `FakeDigest${(++seqNo).toString().padStart(4, '0')}`;
      sponsored.set(digest, { sender: normalizeAddress(sender), d });
      // Real BCS TransactionData (kind + sender + sponsor gas), so a wallet can parse, sign and hand back the same bytes.
      const tx = Transaction.fromKind(txKind);
      tx.setSender(normalizeAddress(sender)); tx.setGasOwner(SPONSOR_ADDRESS); tx.setGasPayment([GAS_COIN]);
      tx.setGasPrice(1000n); tx.setGasBudget(50_000_000n);
      return { bytes: toBase64(await tx.build()), digest };
    },

    async execute({ digest, signature }) {
      fake.executeCalls += 1;
      const s = sponsored.get(digest);
      if (!s) throw new Error('fakeChain: unknown digest');
      if (!signature) throw new Error('fakeChain: missing signature');
      if (outcomes.has(digest)) return; // a digest lands once; executing it again changes nothing on chain
      const { m, code } = mode; mode = { m: 'ok', code: 'EProposalNotFound' };
      if (m === 'neverLands') throw new Error('enoki: timeout');
      if (m === 'aborts') { outcomes.set(digest, { status: 'aborted', abortCode: code, sender: s.sender }); return; }
      run(s.sender, s.d, digest);
      if (m === 'timeoutButLands') throw new Error('enoki: timeout');
    },

    landNow(digest) {
      const s = sponsored.get(digest);
      if (!s) throw new Error('fakeChain: unknown digest');
      return run(s.sender, s.d, digest);
    },

    async direct(sender, intent) {
      const built = await buildChainTx('0x2', intent, { chainInitialSharedVersion: 1n });
      const digest = `Direct${(++seqNo).toString().padStart(4, '0')}`;
      const outcome = run(normalizeAddress(sender), decode(built.txKind), digest);
      return { digest, outcome };
    },

    async getChainState(id) {
      stateReads += 1;
      if (broken.state) throw new Error('fetch failed');
      const obj = objs.get(normalizeAddress(id));
      if (!obj) throw new Error(`object ${id} not found`);
      if (lag > 0 && obj.history.length > 0) { lag -= 1; return structuredClone(obj.history[obj.history.length - 1]!); }
      return structuredClone(obj.state);
    },
    async getChainInitialSharedVersion(id) {
      if (!objs.has(normalizeAddress(id))) throw new Error(`object ${id} not found`);
      return 1n;
    },
    async getTxOutcome(digest) {
      if (broken.outcome) throw new Error('fetch failed');
      return outcomes.get(digest) ?? { status: 'notFound' };
    },

    stateOf(id) { return structuredClone(objs.get(normalizeAddress(id))!.state); },
    chainIds() { return [...objs.keys()]; },
  };
  void CLOCK_ID;
  return fake;
}
