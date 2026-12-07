export const HASH_LEN = 32;
export const MAX_REF_LEN = 64;
export const U64_MAX = 2n ** 64n - 1n;

export type AnchorErrorCode =
  | 'BAD_HASH_LEN'
  | 'PERIOD_TOO_LONG'
  | 'REF_TOO_LONG'
  | 'SEQ_OUT_OF_RANGE';

export class AnchorError extends Error {
  constructor(public readonly code: AnchorErrorCode, message?: string) {
    // Always surface the code in the message so logs and string matchers
    // (and consistency across throw sites) carry it without manual prefixing.
    super(message ? `${code}: ${message}` : code);
    this.name = 'AnchorError';
  }
}

export interface AnchorCallArgs {
  manifestHash: Uint8Array; // 32B
  merkleRoot: Uint8Array;   // 32B
  periodId: Uint8Array;     // <=64B
  supersedesSeq: bigint;    // 0 = no prior
}

// ---- signer governance (contract: audit_anchor, 1b) ----

/** All addresses below are normalised (lowercase, 0x, 64 hex digits). */
export interface SignerEntry { address: string; memberRef: Uint8Array }

export type ProposalAction =
  | { kind: 'addSigner'; address: string; memberRef: Uint8Array }
  | { kind: 'removeSigner'; address: string }
  | { kind: 'setThresholds'; admin: bigint; anchor: bigint }
  | { kind: 'anchor'; manifestHash: Uint8Array; merkleRoot: Uint8Array; periodId: Uint8Array; baseSeq: bigint; supersedesSeq: bigint };

export interface OpenProposal {
  id: bigint;
  action: ProposalAction;
  proposer: string;
  /** Member of `proposer` at proposal time (kept even if the proposer later leaves the list). */
  proposerMemberRef: Uint8Array;
  /** In approval order, as stored; each carries the member its address had when it approved. */
  approvals: { address: string; memberRef: Uint8Array }[];
  createdAtMs: bigint;
  expiresAtMs: bigint;
  delayStartedAtMs: bigint | null;
  /** Signer-list version recorded when the removal delay started; null when no delay started. */
  delayListVersion: bigint | null;
}

export interface LastAnchor { proposalId: bigint; manifestHash: Uint8Array; /** base58 transaction digest */ digest: string }

export interface ChainState {
  entityRef: Uint8Array;
  latestLink: Uint8Array;
  seq: bigint;
  version: bigint;
  /** Counter bumped on every signer-list change (not on threshold changes). */
  listVersion: bigint;
  signers: SignerEntry[];
  adminThreshold: bigint;
  anchorThreshold: bigint;
  proposals: OpenProposal[];
  lastAnchor: LastAnchor | null;
}

export type ChainIntent =
  | { kind: 'createChain'; entityRef: Uint8Array; memberRef: Uint8Array }
  | { kind: 'proposeAddSigner'; chainObjectId: string; address: string; memberRef: Uint8Array }
  | { kind: 'proposeRemoveSigner'; chainObjectId: string; address: string }
  | { kind: 'proposeSetThresholds'; chainObjectId: string; admin: bigint; anchor: bigint }
  | { kind: 'proposeAnchor'; chainObjectId: string; args: AnchorCallArgs; baseSeq: bigint }
  | { kind: 'approve' | 'withdraw' | 'veto' | 'executeMatured' | 'prune'; chainObjectId: string; proposalId: bigint };

export type ChainEvent =
  | { type: 'ChainCreated'; chainId: string; entityRef: Uint8Array; creator: string; memberRef: Uint8Array }
  | { type: 'ProposalCreated'; chainId: string; proposalId: bigint; proposer: string }
  | { type: 'ProposalApproved'; chainId: string; proposalId: bigint; approver: string }
  | { type: 'ProposalCancelled'; chainId: string; proposalId: bigint; by: string; reason: 'withdrawn' | 'vetoed' | 'expired' | 'stale' }
  | { type: 'SnapshotAnchored'; chainId: string; seq: bigint; periodId: Uint8Array; manifestHash: Uint8Array;
      merkleRoot: Uint8Array; link: Uint8Array; supersedesSeq: bigint; proposalId: bigint; preparer: string; approvers: string[] };

export type TxOutcome =
  | { status: 'success'; events: ChainEvent[]; sender: string }
  | { status: 'aborted'; abortCode: string; sender: string }
  | { status: 'notFound' };

export interface TxOutcomeOptions {
  /** How long to wait for a just-executed transaction to become readable before answering notFound. Default 15000; 0 = ask once. */
  timeoutMs?: number;
  /** Delay between reads while waiting. Default 500. */
  pollMs?: number;
}

export interface SuiChainPort {
  getChainState(chainObjectId: string): Promise<ChainState>;
  /**
   * `originalPackageId` = the ORIGINAL (type-defining) package id, which event type tags keep across upgrades
   * (call targets use the current id instead). Only events typed with it are returned; same-named events of any
   * other package are dropped. Events about OTHER chain objects of this package ARE returned: check `chainId`.
   */
  getTxOutcome(digest: string, originalPackageId: string, opts?: TxOutcomeOptions): Promise<TxOutcome>;
}
