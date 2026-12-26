// Turns client "intents" into server-built, sponsored chain transactions and keeps the pending-transaction records.
// The client never supplies transaction content; the server builds it from the intent after checking session,
// membership, credential ownership, chain-list membership and the state the intent presupposes (design §5.2, §6).
import { z } from 'zod';
import type { Db } from '../store/db.js';
import type { ApiConfig } from '../config.js';
import {
  AnchorError, allChainMoveCallTargets, buildAnchorArgs, buildChainTx, deriveEntityRef, normalizeAddress,
  type ChainEvent, type ChainIntent, type ChainState, type OpenProposal, type ProposalAction, type TxOutcome,
} from '@subledger/anchor-svc';
import { ApiError, entityNotFound } from '../http/errors.js';
import {
  enableEntityChain, getChainEnabledDigest, getEntity, getUnrecordedAnchors, setUnrecordedAnchors, type EntityRow,
} from '../store/entityStore.js';
import { isMember, listMembers } from '../store/tenancyStore.js';
import { hasActiveCredential, listCredentials } from '../store/authStore.js';
import { getAnchorBySeq, insertAnchor, listAnchorsOfPackage, type AnchorRow } from '../store/anchorStore.js';
import {
  getLatestSnapshotSeq, getSnapshot, listSnapshotsByStatus, listSnapshotsForPeriod, markSnapshotPendingReview,
  revertSnapshotToFrozen, setSnapshotStatus, type SnapshotRow,
} from '../store/snapshotStore.js';
import { getPeriodLock } from '../periodLock/store.js';
import { listJournal } from '../store/journalStore.js';
import { buildMerkle, type JournalEntry } from '../deps/rulesEngine.js';
import { computeSupersedesChainSeq, toAnchorDTO, type AnchorDTO } from '../http/anchorService.js';
import {
  countChainTxSince, getChainTx, insertChainTx, listChainTxByStatus, transitionChainTx, type ChainTxRow,
} from '../store/chainTxStore.js';
import type { ChainPort, GasSponsorPort } from './ports.js';
import { deriveMemberRef } from './memberRef.js';
import { sponsorUnavailable } from './enokiSponsor.js';
import {
  MAX_OPEN_PER_MEMBER, MAX_SIGNERS, anchorVotesNeeded, hex, memberOfAddress, powers, proposalFacts, type StaleReason,
} from './proposalFacts.js';

export type ClientIntent =
  | { kind: 'createChain' }
  | { kind: 'proposeAddSigner'; credentialAddress: string }
  | { kind: 'proposeRemoveSigner'; address: string }
  | { kind: 'proposeSetThresholds'; admin: number; anchor: number }
  | { kind: 'proposeAnchor'; snapshotId: string }                          // Task 7
  | { kind: 'approve' | 'withdraw' | 'veto' | 'executeMatured' | 'prune'; proposalId: string };

export interface ChainDeps {
  db: Db; chain: ChainPort; sponsor: GasSponsorPort; cfg: ApiConfig;
  mutex: { run<T>(key: string, fn: () => Promise<T>): Promise<T> };
  now(): Date;
  /** Only used between bounded re-reads of the chain object after a transaction; tests pass an instant one. */
  sleep?: (ms: number) => Promise<void>;
}

// ---- DTOs ----

export interface MemberLabelDTO { memberAccountId: string | null; memberEmail: string | null }
export interface ChainSignerDTO extends MemberLabelDTO {
  address: string; credentialKind: 'zklogin' | 'wallet' | null; credentialRevoked: boolean;
}
export type ChainActionDTO =
  | ({ kind: 'addSigner'; address: string } & MemberLabelDTO)
  | { kind: 'removeSigner'; address: string }
  | { kind: 'setThresholds'; admin: number; anchor: number }
  | { kind: 'anchor'; manifestHash: string; merkleRoot: string; periodId: string; baseSeq: number; supersedesSeq: number;
      /** The company's snapshot with exactly this content; null = it matches none (approval is refused). */
      snapshotId: string | null };
export interface ChainProposalDTO {
  id: string;
  action: ChainActionDTO;
  proposer: { address: string } & MemberLabelDTO;
  approvals: ({ address: string; counted: boolean } & MemberLabelDTO)[];
  expiresAt: string;
  delayEndsAt: string | null;
  votesHave: number;
  votesNeeded: number;
  iCanApprove: boolean;
  iCanVeto: boolean;
  iCanWithdraw: boolean;
  /** Extensions over the brief: whether execute_matured / prune would do something for this viewer. */
  iCanExecute: boolean;
  iCanPrune: boolean;
  /**
   * 'expired' | 'seqMoved': the contract would accept `prune`. 'superseded' (anchor proposals only): the snapshot it is
   * for is no longer the latest version of its period. That is a database fact the contract cannot see, so it is NOT
   * prunable (iCanPrune false) and not approvable; its proposer can withdraw it, otherwise it lapses at expiry.
   */
  staleReason: StaleReason | null;
}
export interface AddCandidateDTO {
  address: string; memberAccountId: string; memberEmail: string; credentialKind: NonNullable<ChainSignerDTO['credentialKind']>;
}
export interface ChainViewDTO {
  enabled: boolean;
  chainObjectId: string | null;
  seq: number;
  adminThreshold: number;
  anchorThreshold: number;
  signers: ChainSignerDTO[];
  proposals: ChainProposalDTO[];
  unrecordedAnchors: boolean;
  /**
   * Unrevoked credentials of current members that could be proposed as a signer now (same rule as prepare); [] if not enabled.
   * A viewer holding an address on the signer list sees all members' candidates; any other member sees only their own.
   */
  addCandidates: AddCandidateDTO[];
  /** Votes an anchor proposal created now would need; null if the chain is not enabled. */
  anchorVotesNeeded: number | null;
}
/** The anchor a transaction completed (proposeAnchor in a one-person company, or the approval that met the count). */
export type AnchorResultDTO = AnchorDTO;
export type ChainTxResultDTO =
  | { status: 'SUCCEEDED'; chain: ChainViewDTO; anchor: AnchorResultDTO | null }
  | { status: 'SUBMITTED' };

// ---- errors ----

const mismatch = (m: string) => new ApiError(409, 'INTENT_STATE_MISMATCH', m);
const unknownTx = () => new ApiError(404, 'UNKNOWN_CHAIN_TX', 'no such pending chain transaction');
const validation = (m: string) => new ApiError(400, 'VALIDATION', m);
const unreachable = (e: unknown) => new ApiError(502, 'CHAIN_UNREACHABLE', e instanceof Error ? e.message : String(e));

// ---- intent validation (strict: unknown keys, wrong types, over-long strings are 400 before anything else happens) ----

const U64_MAX = 2n ** 64n - 1n;
const addressStr = z.string().min(1).max(100);
// zod runs every check even after the regex failed, so the BigInt conversion is guarded by the same pattern.
const proposalIdStr = z.string().regex(/^\d{1,20}$/, 'proposalId must be a decimal number')
  .refine((s) => /^\d{1,20}$/.test(s) && BigInt(s) <= U64_MAX, 'proposalId must fit in u64');
const threshold = (min: number) => z.number().int().min(min).max(MAX_SIGNERS);
const intentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('createChain') }).strict(),
  z.object({ kind: z.literal('proposeAddSigner'), credentialAddress: addressStr }).strict(),
  z.object({ kind: z.literal('proposeRemoveSigner'), address: addressStr }).strict(),
  z.object({ kind: z.literal('proposeSetThresholds'), admin: threshold(2), anchor: threshold(1) }).strict(),
  z.object({ kind: z.literal('proposeAnchor'), snapshotId: z.string().min(1).max(200) }).strict(),
  z.object({ kind: z.enum(['approve', 'withdraw', 'veto', 'executeMatured', 'prune']), proposalId: proposalIdStr }).strict(),
]);

function normAddr(raw: string, what: string): string {
  try { return normalizeAddress(raw); } catch { throw validation(`${what} is not a valid Sui address`); }
}

/** Validates and NORMALISES (addresses, proposal ids) an intent from outside; the result is also what is stored and compared. */
export function parseClientIntent(raw: unknown): ClientIntent {
  const r = intentSchema.safeParse(raw);
  if (!r.success) throw validation(`invalid intent: ${r.error.issues[0]?.message ?? 'malformed'}`);
  const i = r.data as ClientIntent;
  switch (i.kind) {
    case 'proposeAddSigner': return { kind: i.kind, credentialAddress: normAddr(i.credentialAddress, 'credentialAddress') };
    case 'proposeRemoveSigner': return { kind: i.kind, address: normAddr(i.address, 'address') };
    case 'proposeSetThresholds': return { kind: i.kind, admin: i.admin, anchor: i.anchor };
    case 'createChain': return { kind: i.kind };
    case 'proposeAnchor': return { kind: i.kind, snapshotId: i.snapshotId };
    // The one decimal form the database holds: "07" would find the proposal on chain and miss it in every text comparison.
    default: return { kind: i.kind, proposalId: BigInt(i.proposalId).toString() };
  }
}

// ---- in-flight reservations: the rate limit is checked before the (slow) sponsorship call and recorded after it ----

const inflight = new Map<string, number>();
const reserve = (k: string) => inflight.set(k, (inflight.get(k) ?? 0) + 1);
const release = (k: string) => { const n = (inflight.get(k) ?? 1) - 1; if (n <= 0) inflight.delete(k); else inflight.set(k, n); };

export const RATE_WINDOW_MS = 3_600_000;
export const RATE_PER_ACCOUNT = 30;
export const RATE_PER_ENTITY = 100;

// ---- chain reads ----

const initialVersions = new Map<string, bigint>();
async function initialSharedVersion(deps: ChainDeps, chainId: string): Promise<bigint> {
  const hit = initialVersions.get(chainId);
  if (hit !== undefined) return hit;
  let v: bigint;
  try { v = await deps.chain.getChainInitialSharedVersion(chainId); } catch (e) { throw unreachable(e); }
  initialVersions.set(chainId, v);
  return v;
}

/** Every address compared anywhere below is in one form (lowercase, 0x, 64 digits), whatever form the reader returned. */
function normalizeState(s: ChainState): ChainState {
  const n = normalizeAddress;
  const act = (a: ProposalAction): ProposalAction => (a.kind === 'addSigner' || a.kind === 'removeSigner' ? { ...a, address: n(a.address) } : a);
  return {
    ...s,
    signers: s.signers.map((x) => ({ ...x, address: n(x.address) })),
    proposals: s.proposals.map((p) => ({
      ...p, action: act(p.action), proposer: n(p.proposer), approvals: p.approvals.map((a) => ({ ...a, address: n(a.address) })),
    })),
  };
}

export async function readState(deps: ChainDeps, entityId: string, chainId: string): Promise<ChainState> {
  let s: ChainState;
  try { s = normalizeState(await deps.chain.getChainState(chainId)); } catch (e) { throw unreachable(e); }
  if (hex(s.entityRef) !== hex(deriveEntityRef(entityId))) {
    throw new ApiError(409, 'ENTITY_CHAIN_MISMATCH', `the chain recorded for ${entityId} does not carry its entity_ref`);
  }
  return s;
}

// ---- anchors: snapshot <-> chain content ----

type AnchorContent = { manifestHash: Uint8Array; merkleRoot: Uint8Array; periodId: Uint8Array };
type AnchoredEvent = Extract<ChainEvent, { type: 'SnapshotAnchored' }>;
const plainHex = (s: string) => s.toLowerCase().replace(/^0x/, '');
const utf8 = (b: Uint8Array) => Buffer.from(b).toString('utf8');
const sameChain = (a: string, b: string | null) => b !== null && normalizeAddress(a) === normalizeAddress(b);

/** Manifest hash, merkle root and period all equal the snapshot's. */
function sameContent(s: SnapshotRow, a: AnchorContent): boolean {
  return plainHex(s.manifestHash) === hex(a.manifestHash) && plainHex(s.merkleRoot) === hex(a.merkleRoot) && s.periodId === utf8(a.periodId);
}

/**
 * The company's snapshot an anchor proposal or event is about: the one recorded with that proposal id, else the one with
 * exactly that content. A recorded snapshot whose content differs is NOT replaced by another: the answer is none.
 */
function snapshotFor(db: Db, entityId: string, a: AnchorContent, proposalId: bigint): SnapshotRow | null {
  const linked = db.prepare('SELECT id FROM snapshots WHERE entity_id = ? AND proposal_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(entityId, proposalId.toString()) as { id: string } | undefined;
  if (linked) {
    const s = getSnapshot(db, linked.id)!;
    return sameContent(s, a) ? s : null;
  }
  return listSnapshotsForPeriod(db, entityId, utf8(a.periodId)).find((s) => sameContent(s, a)) ?? null;
}

const isSuperseded = (db: Db, s: SnapshotRow) => s.seq < getLatestSnapshotSeq(db, s.entityId, s.periodId);

/**
 * Why a snapshot must not be anchored for the state its month is in, or null (design 1c §4). Reopening a month leaves its
 * snapshot and any proposal for it in place; anchoring them would put books on chain that are being, or have been, replaced.
 * The entries of a month that was never reopened are the ones its snapshot was frozen from.
 */
function booksRefusal(db: Db, s: SnapshotRow): ApiError | null {
  const lock = getPeriodLock(db, s.entityId, s.periodId);
  if (lock.status !== 'LOCKED') {
    return new ApiError(409, 'PERIOD_NOT_LOCKED', `period ${s.periodId} is open: snapshot ${s.id} is from before that; lock the period and freeze it again`);
  }
  if (lock.reopenCount === 0) return null;
  const jes = listJournal(db, s.entityId, s.periodId).map((r) => JSON.parse(r.jeJson) as JournalEntry);
  if (jes.length > 0 && buildMerkle(jes).manifest.merkleRoot === s.merkleRoot) return null;
  return new ApiError(409, 'ANCHOR_SUPERSEDED', `the books of ${s.periodId} changed after snapshot ${s.id}; freeze the period again and anchor that`);
}

/**
 * Why the service must not sponsor a transaction that can EXECUTE this proposal (approve, executeMatured), or null.
 * The view's iCanApprove / iCanExecute come from the same answer, so the hint and the gate cannot drift.
 * - anchor: only an unanchored snapshot of this company with exactly this content that is still the latest version of its
 *   period (S-F2: a superseded version would make a known-stale root an on-chain fact), of a locked month whose books are
 *   still the snapshot's (booksRefusal).
 * - addSigner: the address must be an unrevoked credential of a CURRENT member, under that member's code (the lookup
 *   proposeAddSigner uses). A proposal made straight on chain for anyone else cannot be prevented, nor its approval by a
 *   signer paying their own gas; this only makes sure the service never pays for approving or executing it.
 */
function executionRefusal(db: Db, entityId: string, p: OpenProposal): ApiError | null {
  const a = p.action;
  if (a.kind === 'anchor') {
    const snap = snapshotFor(db, entityId, a, p.id);
    if (!snap) return mismatch(`anchor proposal ${p.id} does not match any snapshot of this company (manifest hash, merkle root or period differ)`);
    if (snap.status === 'ANCHORED') return mismatch(`snapshot ${snap.id} is already anchored`);
    if (isSuperseded(db, snap)) {
      return new ApiError(409, 'ANCHOR_SUPERSEDED', `snapshot ${snap.id} is no longer the latest version of ${snap.periodId}; propose the latest one`);
    }
    return booksRefusal(db, snap);
  }
  if (a.kind === 'addSigner') {
    const owner = findCompanyCredentialOwner(db, entityId, a.address);
    if (owner === null || hex(deriveMemberRef(entityId, owner)) !== hex(a.memberRef)) {
      return mismatch(`proposal ${p.id} would add someone who is not a member of this company with that unrevoked credential`);
    }
  }
  return null;
}

/**
 * Writes ANCHORED and the anchors row for one SnapshotAnchored event, and only when ALL hold (design §5.2 確認): the event
 * is about this company's chain, and its manifest hash, merkle root and period are those of a snapshot of this company
 * (`expected` when the transaction was built for one). The caller obtained the event filtered by the ORIGINAL package id.
 * Anything else writes nothing and returns null. A chain seq already recorded is returned as is (idempotent; the unique
 * (entity_id, package_id, seq) index backs this up). Status and row are one DB transaction.
 */
function recordAnchor(deps: ChainDeps, ent: EntityRow, ev: AnchoredEvent, digest: string, expected?: string): AnchorRow | null {
  if (!sameChain(ev.chainId, ent.chainObjectId)) return null;
  const pkg = deps.cfg.anchorOriginalPackageId; // rows are keyed by the ORIGINAL (type-defining) id: stable across upgrades
  const seq = Number(ev.seq);
  const snap = expected !== undefined ? getSnapshot(deps.db, expected) : snapshotFor(deps.db, ent.id, ev, ev.proposalId);
  if (!snap || snap.entityId !== ent.id || !sameContent(snap, ev)) return null;
  const existing = getAnchorBySeq(deps.db, ent.id, pkg, seq);
  if (existing) return existing.snapshotId === snap.id ? existing : null;
  if (snap.status !== 'FROZEN' && snap.status !== 'PENDING_REVIEW' && snap.status !== 'ANCHORED') return null;
  const row: AnchorRow = {
    id: `anchor-${ent.id}-${pkg}-${seq}`, entityId: ent.id, snapshotId: snap.id, seq, link: hex(ev.link), digest,
    explorerUrl: `${deps.cfg.explorerBase}/tx/${digest}`, anchoredAt: deps.now().toISOString(),
    packageId: pkg, proposalId: ev.proposalId.toString(), preparer: normalizeAddress(ev.preparer),
    approvers: ev.approvers.map((a) => normalizeAddress(a)),
  };
  deps.db.transaction(() => {
    if (snap.status !== 'ANCHORED') setSnapshotStatus(deps.db, snap.id, 'ANCHORED');
    deps.db.prepare('UPDATE snapshots SET proposal_id = ? WHERE id = ?').run(row.proposalId, snap.id);
    insertAnchor(deps.db, row);
  })();
  return row;
}

// ---- view ----

function viewLabels(deps: ChainDeps, entityId: string): (memberHex: string) => MemberLabelDTO {
  const byHex = new Map<string, MemberLabelDTO>();
  for (const m of listMembers(deps.db, entityId)) {
    byHex.set(hex(deriveMemberRef(entityId, m.accountId)), { memberAccountId: m.accountId, memberEmail: m.email });
  }
  return (h) => byHex.get(h) ?? { memberAccountId: null, memberEmail: null };
}

function credentialOf(db: Db, address: string, accountId: string | null): { kind: 'zklogin' | 'wallet' | null; revoked: boolean } {
  if (accountId === null) return { kind: null, revoked: false };
  const r = db.prepare(
    `SELECT kind, revoked_at AS revokedAt FROM credential WHERE address = ? AND account_id = ?
     ORDER BY (revoked_at IS NULL) DESC, rowid DESC LIMIT 1`,
  ).get(address, accountId) as { kind: 'zklogin' | 'wallet'; revokedAt: string | null } | undefined;
  return r ? { kind: r.kind, revoked: r.revokedAt !== null } : { kind: null, revoked: false };
}

const iso = (ms: bigint) => new Date(Number(ms)).toISOString();

function buildView(deps: ChainDeps, ent: EntityRow, accountId: string, state: ChainState): ChainViewDTO {
  const label = viewLabels(deps, ent.id);
  const nowMs = BigInt(deps.now().getTime());
  const mine = listCredentials(deps.db, accountId).map((c) => c.address);

  const signers: ChainSignerDTO[] = state.signers.map((s) => {
    const l = label(hex(s.memberRef));
    const c = credentialOf(deps.db, s.address, l.memberAccountId);
    return { address: s.address, ...l, credentialKind: c.kind, credentialRevoked: c.revoked };
  });

  const proposals = state.proposals.map((p): ChainProposalDTO => {
    const f = proposalFacts(state, p, nowMs);
    const pw = powers(state, p, f, mine, nowMs);
    // Anchor and add-signer proposals are compared with the database: approvable / executable only when prepare would
    // sponsor it (executionRefusal, the same function prepare uses).
    const snap = p.action.kind === 'anchor' ? snapshotFor(deps.db, ent.id, p.action, p.id) : null;
    const superseded = snap !== null && f.staleReason === null && isSuperseded(deps.db, snap);
    const approvable = executionRefusal(deps.db, ent.id, p) === null;
    return {
      id: p.id.toString(),
      action: actionDTO(p, label, snap?.id ?? null),
      proposer: { address: p.proposer, ...label(hex(p.proposerMemberRef)) },
      approvals: p.approvals.map((a) => ({ address: a.address, counted: f.countedAddresses.has(a.address), ...label(hex(a.memberRef)) })),
      expiresAt: iso(p.expiresAtMs),
      delayEndsAt: f.delayEndsAtMs === null ? null : iso(f.delayEndsAtMs),
      votesHave: f.votesHave, votesNeeded: f.votesNeeded,
      iCanApprove: pw.canApprove && approvable, iCanVeto: pw.canVeto, iCanWithdraw: pw.canWithdraw,
      iCanExecute: pw.canExecute && approvable, iCanPrune: pw.canPrune, // canPrune comes from the chain rules only: never for 'superseded'
      staleReason: superseded ? 'superseded' : f.staleReason,
    };
  });
  return {
    enabled: true, chainObjectId: ent.chainObjectId, seq: Number(state.seq),
    adminThreshold: Number(state.adminThreshold), anchorThreshold: Number(state.anchorThreshold),
    signers, proposals,
    // Set by the last reconciliation: anchors on chain this service has no row for (design §5.2).
    unrecordedAnchors: getUnrecordedAnchors(deps.db, ent.id),
    addCandidates: addCandidates(deps, ent.id, state, accountId, mine.some((a) => memberOfAddress(state, a) !== null)),
    anchorVotesNeeded: anchorVotesNeeded(state),
  };
}

/**
 * Credentials a signer may propose to add: each one must pass the very lookup prepare uses for proposeAddSigner
 * (unrevoked credential of a current member), and not be on the list or the target of an open add-signer proposal.
 */
function addCandidates(deps: ChainDeps, entityId: string, state: ChainState, viewer: string, viewerIsSigner: boolean): AddCandidateDTO[] {
  const taken = new Set(state.signers.map((s) => s.address));
  for (const p of state.proposals) if (p.action.kind === 'addSigner') taken.add(p.action.address);
  const out: AddCandidateDTO[] = [];
  for (const m of listMembers(deps.db, entityId)) {
    if (!viewerIsSigner && m.accountId !== viewer) continue; // non-signers learn nobody else's credential address
    for (const c of listCredentials(deps.db, m.accountId)) {
      const address = normalizeAddress(c.address);
      if (taken.has(address) || findCompanyCredentialOwner(deps.db, entityId, address) === null) continue;
      out.push({ address, memberAccountId: m.accountId, memberEmail: m.email, credentialKind: c.kind });
    }
  }
  return out.sort((a, b) => a.memberEmail.localeCompare(b.memberEmail) || a.address.localeCompare(b.address));
}

function actionDTO(p: OpenProposal, label: (h: string) => MemberLabelDTO, snapshotId: string | null): ChainActionDTO {
  const a = p.action;
  switch (a.kind) {
    case 'addSigner': return { kind: 'addSigner', address: a.address, ...label(hex(a.memberRef)) };
    case 'removeSigner': return { kind: 'removeSigner', address: a.address };
    case 'setThresholds': return { kind: 'setThresholds', admin: Number(a.admin), anchor: Number(a.anchor) };
    case 'anchor': return {
      kind: 'anchor', manifestHash: hex(a.manifestHash), merkleRoot: hex(a.merkleRoot),
      periodId: Buffer.from(a.periodId).toString('utf8'), baseSeq: Number(a.baseSeq), supersedesSeq: Number(a.supersedesSeq),
      snapshotId,
    };
  }
}

const DISABLED_VIEW: ChainViewDTO = {
  enabled: false, chainObjectId: null, seq: 0, adminThreshold: 0, anchorThreshold: 0, signers: [], proposals: [], unrecordedAnchors: false,
  addCandidates: [], anchorVotesNeeded: null,
};

export async function getChainView(deps: ChainDeps, entityId: string, accountId: string): Promise<ChainViewDTO> {
  const ent = getEntity(deps.db, entityId);
  if (!ent || !isMember(deps.db, entityId, accountId)) throw entityNotFound(entityId);
  const state = await reconcileEntity(deps, entityId);
  const fresh = getEntity(deps.db, entityId)!;
  if (fresh.chainObjectId === null) return { ...DISABLED_VIEW };
  // The state reconciliation read is the one shown; if it could not read, read again here so the error surfaces.
  return buildView(deps, fresh, accountId, state ?? await readState(deps, entityId, fresh.chainObjectId));
}

// ---- prepare ----

function findCompanyCredentialOwner(db: Db, entityId: string, address: string): string | null {
  const r = db.prepare(
    `SELECT c.account_id AS accountId FROM credential c JOIN membership m ON m.account_id = c.account_id
     WHERE m.entity_id = ? AND c.address = ? AND c.revoked_at IS NULL`,
  ).get(entityId, address) as { accountId: string } | undefined;
  return r?.accountId ?? null;
}

function findProposal(state: ChainState, id: string): OpenProposal {
  const p = state.proposals.find((x) => x.id === BigInt(id));
  if (!p) throw mismatch(`no open proposal ${id}`);
  return p;
}

/** Everything a proposing intent shares: the list is not full where relevant and the member is under its open-proposal cap. */
function assertCanPropose(state: ChainState, member: string): void {
  const open = state.proposals.filter((p) => hex(p.proposerMemberRef) === member).length;
  if (open >= MAX_OPEN_PER_MEMBER) {
    throw mismatch(`you already have ${MAX_OPEN_PER_MEMBER} open proposals; withdraw one, or prune an expired or stale one (they count until cleared)`);
  }
}

interface Planned {
  chainIntent: ChainIntent; stored: ClientIntent;
  /** Set when landing can put a snapshot on chain: which one (null = could not be told). Decided from the chain's proposal. */
  anchors?: { snapshotId: string | null };
}

function planIntent(deps: ChainDeps, ent: EntityRow, accountId: string, sender: string, intent: ClientIntent, state: ChainState | null): Planned {
  if (intent.kind === 'createChain') {
    return { stored: intent, chainIntent: { kind: 'createChain', entityRef: deriveEntityRef(ent.id), memberRef: deriveMemberRef(ent.id, accountId) } };
  }
  const chainObjectId = ent.chainObjectId!;
  const st = state!;
  const member = memberOfAddress(st, sender);
  if (member === null) throw new ApiError(403, 'NOT_A_SIGNER', 'this credential is not on the chain signer list');
  const nowMs = BigInt(deps.now().getTime());
  switch (intent.kind) {
    case 'proposeAddSigner': {
      const owner = findCompanyCredentialOwner(deps.db, ent.id, intent.credentialAddress);
      if (owner === null) throw mismatch('that address is not an unrevoked credential of a member of this company');
      if (st.signers.some((s) => s.address === intent.credentialAddress)) throw mismatch('that address is already on the signer list');
      if (st.signers.length >= MAX_SIGNERS) throw mismatch(`the signer list is full (${MAX_SIGNERS})`);
      assertCanPropose(st, member);
      return { stored: intent, chainIntent: { kind: 'proposeAddSigner', chainObjectId, address: intent.credentialAddress, memberRef: deriveMemberRef(ent.id, owner) } };
    }
    case 'proposeRemoveSigner': {
      if (!st.signers.some((s) => s.address === intent.address)) throw mismatch('that address is not on the signer list');
      if (st.signers.length <= 1) throw mismatch('the last address cannot be removed');
      assertCanPropose(st, member);
      return { stored: intent, chainIntent: { kind: 'proposeRemoveSigner', chainObjectId, address: intent.address } };
    }
    case 'proposeSetThresholds':
      assertCanPropose(st, member);
      return { stored: intent, chainIntent: { kind: 'proposeSetThresholds', chainObjectId, admin: BigInt(intent.admin), anchor: BigInt(intent.anchor) } };
    case 'proposeAnchor': {
      const snap = getSnapshot(deps.db, intent.snapshotId)!; // checked by checkAnchorSnapshot before the chain read
      // Anchored on chain already (its outcome not recorded yet): proposing it again would anchor the same content twice.
      if (st.lastAnchor !== null && plainHex(snap.manifestHash) === hex(st.lastAnchor.manifestHash)) {
        throw new ApiError(409, 'ALREADY_ANCHORED', `snapshot ${snap.id} is the chain's latest anchor; it is recorded on the next read`);
      }
      // One open proposal per snapshot (design §5.2): a live one with this content (made here or straight on chain) is approved, not repeated.
      if (st.proposals.some((p) => p.action.kind === 'anchor' && sameContent(snap, p.action) && proposalFacts(st, p, nowMs).staleReason === null)) {
        throw mismatch('an open proposal already anchors this snapshot; approve that one');
      }
      assertCanPropose(st, member);
      let args;
      try {
        // Hashes and period come from the SERVER snapshot row, never from the client.
        args = buildAnchorArgs({
          manifestHash: snap.manifestHash, merkleRoot: snap.merkleRoot, periodId: snap.periodId,
          supersedesSeq: computeSupersedesChainSeq(deps.db, ent.id, snap.periodId, deps.cfg.anchorOriginalPackageId),
        });
      } catch (e) {
        if (e instanceof AnchorError) throw new ApiError(400, e.code, e.message);
        throw e;
      }
      return { stored: intent, chainIntent: { kind: 'proposeAnchor', chainObjectId, args, baseSeq: st.seq }, anchors: { snapshotId: snap.id } };
    }
    default: {
      const p = findProposal(st, intent.proposalId);
      let anchors: Planned['anchors'];
      if (intent.kind === 'approve' || intent.kind === 'executeMatured') {
        // The two intents that can execute a proposal: sponsor only what the database holds (ids are never reused, content
        // is immutable, so what is checked here is what the chain executes), before anything is sponsored.
        const refusal = executionRefusal(deps.db, ent.id, p);
        if (refusal) throw refusal;
        if (p.action.kind === 'anchor') anchors = { snapshotId: snapshotFor(deps.db, ent.id, p.action, p.id)?.id ?? null };
      }
      const f = proposalFacts(st, p, nowMs);
      const pw = powers(st, p, f, [sender], nowMs);
      const need = { approve: pw.canApprove, withdraw: pw.canWithdraw, veto: pw.canVeto, executeMatured: pw.canExecute, prune: pw.canPrune }[intent.kind];
      if (!need) throw mismatch(`${intent.kind} would not be accepted for proposal ${intent.proposalId} in its current state`);
      return { stored: intent, chainIntent: { kind: intent.kind, chainObjectId, proposalId: BigInt(intent.proposalId) }, ...(anchors ? { anchors } : {}) };
    }
  }
}

/** The checks the old anchor prepare made on the snapshot, in its order (404 before the chain is even looked at). */
function checkAnchorSnapshot(db: Db, entityId: string, snapshotId: string): void {
  const snap = getSnapshot(db, snapshotId);
  // A snapshot of another company is indistinguishable from one that does not exist.
  if (!snap || snap.entityId !== entityId) throw new ApiError(404, 'SNAPSHOT_NOT_FOUND', `no snapshot ${snapshotId}`);
  if (snap.status !== 'FROZEN') throw new ApiError(409, 'ILLEGAL_TRANSITION', `snapshot ${snap.status}, expected FROZEN`);
  // S-F2: a superseded version would make a known-stale root an on-chain fact.
  const latestSeq = getLatestSnapshotSeq(db, snap.entityId, snap.periodId);
  if (snap.seq < latestSeq) {
    throw new ApiError(409, 'ANCHOR_SUPERSEDED', `snapshot seq ${snap.seq} superseded by seq ${latestSeq}; anchor the latest`);
  }
  const refusal = booksRefusal(db, snap);
  if (refusal) throw refusal;
}

export async function prepareChainTx(
  deps: ChainDeps,
  a: { entityId: string; accountId: string; sender: string; intent: ClientIntent },
): Promise<{ bytes: string; digest: string }> {
  const intent = parseClientIntent(a.intent);
  const sender = normAddr(a.sender, 'sender');
  return deps.mutex.run(a.entityId, async () => {
    const ent = getEntity(deps.db, a.entityId);
    if (!ent || !isMember(deps.db, a.entityId, a.accountId)) throw entityNotFound(a.entityId);
    if (!hasActiveCredential(deps.db, a.accountId, sender)) {
      throw new ApiError(403, 'CREDENTIAL_NOT_OWNED', 'sender is not an unrevoked credential of this account');
    }
    const now = deps.now();
    const since = new Date(now.getTime() - RATE_WINDOW_MS).toISOString();
    const accKey = `a:${a.accountId}`; const entKey = `e:${a.entityId}`;
    if (countChainTxSince(deps.db, { accountId: a.accountId }, since) + (inflight.get(accKey) ?? 0) >= RATE_PER_ACCOUNT
      || countChainTxSince(deps.db, { entityId: a.entityId }, since) + (inflight.get(entKey) ?? 0) >= RATE_PER_ENTITY) {
      throw new ApiError(429, 'RATE_LIMITED', 'too many chain transaction requests; try again later');
    }

    // Reserved in the same tick as the check, before any await: parallel requests all see each other.
    let sponsored!: { bytes: string; digest: string };
    reserve(accKey); reserve(entKey);
    try {
      let state: ChainState | null = null;
      if (intent.kind === 'proposeAnchor') checkAnchorSnapshot(deps.db, ent.id, intent.snapshotId);
      if (intent.kind === 'createChain') {
        if (ent.chainObjectId !== null) throw new ApiError(409, 'CHAIN_ALREADY_PROVISIONED', 'this company already has its chain');
      } else {
        if (ent.chainObjectId === null) throw new ApiError(409, 'CHAIN_NOT_PROVISIONED', `entity ${ent.id} has no on-chain anchor chain`);
        state = await readState(deps, ent.id, ent.chainObjectId);
      }
      const plan = planIntent(deps, ent, a.accountId, sender, intent, state);
      const sharedVersion = plan.chainIntent.kind === 'createChain' ? undefined : await initialSharedVersion(deps, ent.chainObjectId!);
      const built = await buildChainTx(deps.cfg.anchorPackageId, plan.chainIntent, { chainInitialSharedVersion: sharedVersion });
      // Only the one function this transaction calls, taken from the package's own list.
      const allowed = allChainMoveCallTargets(deps.cfg.anchorPackageId).filter((t) => t === built.moveCallTarget);
      if (allowed.length !== 1) throw new ApiError(500, 'INTERNAL', 'built transaction calls a function outside the sponsored list');

      try {
        sponsored = await deps.sponsor.sponsor({ txKind: built.txKind, sender, allowedMoveCallTargets: allowed });
      } catch (e) {
        if (e instanceof ApiError) throw e;
        throw sponsorUnavailable('the sponsorship request failed');
      }
      const intentJson = JSON.stringify(plan.stored);
      deps.db.transaction(() => {
        // A newer request for the same thing replaces an unsigned older one. The old digest is only written off: if it
        // ever did land, the chain shows it (chain state is the authority, never this record).
        for (const old of listChainTxByStatus(deps.db, a.entityId, ['AWAITING_SIGNATURE'])) {
          if (old.accountId === a.accountId && old.intentJson === intentJson) transitionChainTx(deps.db, old.digest, ['AWAITING_SIGNATURE'], 'NOT_LANDED');
        }
        insertChainTx(deps.db, {
          digest: sponsored.digest, entityId: a.entityId, accountId: a.accountId, sender, intentJson,
          status: 'AWAITING_SIGNATURE', abortCode: null, createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + deps.cfg.chainTxTtlSeconds * 1000).toISOString(),
          canAnchor: plan.anchors !== undefined, snapshotId: plan.anchors?.snapshotId ?? null,
        });
      })();
    } finally { release(accKey); release(entKey); }
    return { bytes: sponsored.bytes, digest: sponsored.digest };
  });
}

// ---- outcomes ----

/**
 * What a successful transaction changes in the database. Idempotent: the same transaction applied twice gives the same
 * rows. A chain is accepted only when the event says it is THIS company's (entity_ref), created by an unrevoked credential
 * of the requesting member, under that member's code. Anchoring: see applyAnchorOutcome.
 */
function applySuccess(deps: ChainDeps, row: ChainTxRow, outcome: Extract<TxOutcome, { status: 'success' }>): void {
  const intent = JSON.parse(row.intentJson) as ClientIntent;
  if (intent.kind !== 'createChain') { applyAnchorOutcome(deps, row, intent, outcome); return; }
  const created = outcome.events.find((e): e is Extract<ChainEvent, { type: 'ChainCreated' }> => e.type === 'ChainCreated');
  if (!created) throw mismatch('the transaction did not create a chain');
  const ok = hex(created.entityRef) === hex(deriveEntityRef(row.entityId))
    && normalizeAddress(created.creator) === row.sender && normalizeAddress(outcome.sender) === row.sender
    && hex(created.memberRef) === hex(deriveMemberRef(row.entityId, row.accountId))
    && hasActiveCredential(deps.db, row.accountId, normalizeAddress(created.creator))
    // credentials outlive membership: a creator who left the company while the transaction was in flight must not become its only signer
    && isMember(deps.db, row.entityId, row.accountId);
  if (!ok) throw mismatch('the created chain does not belong to this company or was not created by this member');
  const ent = getEntity(deps.db, row.entityId);
  if (ent?.chainObjectId === created.chainId) return;
  const won = enableEntityChain(deps.db, row.entityId, {
    chainObjectId: created.chainId, originalPackageId: deps.cfg.anchorOriginalPackageId,
    by: row.accountId, at: deps.now().toISOString(), digest: row.digest,
  });
  if (!won) throw new ApiError(409, 'CHAIN_ALREADY_PROVISIONED', 'this company already has its chain; the chain just created is not used');
}

/**
 * Snapshot states from a landed transaction of this company (design §5.2 table):
 * - proposeAnchor: the proposal on THIS company's chain either executed at once (its SnapshotAnchored is confirmed against
 *   the snapshot the transaction was built for) or waits: FROZEN -> PENDING_REVIEW with its id;
 * - approve (and anything else): a SnapshotAnchored for that proposal is confirmed against the company's snapshot;
 * - a ProposalCancelled on this chain returns the snapshot pending on that proposal to FROZEN.
 * A confirmation that fails writes nothing and is reported as INTENT_STATE_MISMATCH (never a partial repair).
 */
function applyAnchorOutcome(deps: ChainDeps, row: ChainTxRow, intent: ClientIntent, outcome: Extract<TxOutcome, { status: 'success' }>): void {
  const ent = getEntity(deps.db, row.entityId);
  if (!ent || ent.chainObjectId === null) return;
  const ours = outcome.events.filter((e) => sameChain(e.chainId, ent.chainObjectId));
  for (const e of ours) {
    if (e.type !== 'ProposalCancelled') continue;
    for (const s of listSnapshotsByStatus(deps.db, ent.id, 'PENDING_REVIEW')) if (s.proposalId === e.proposalId.toString()) revertSnapshotToFrozen(deps.db, s.id);
  }
  const anchored = (id: bigint) => outcome.events.find((e): e is AnchoredEvent => e.type === 'SnapshotAnchored' && e.proposalId === id);
  const refused = () => mismatch('the anchor this transaction made does not match the snapshot on this company\'s chain; nothing was recorded');
  if (intent.kind === 'proposeAnchor') {
    const created = ours.find((e): e is Extract<ChainEvent, { type: 'ProposalCreated' }> => e.type === 'ProposalCreated');
    if (!created || normalizeAddress(outcome.sender) !== row.sender) throw mismatch('the transaction did not open an anchor proposal on this company\'s chain');
    const ev = anchored(created.proposalId);
    if (ev) { if (!recordAnchor(deps, ent, ev, row.digest, intent.snapshotId)) throw refused(); return; }
    const snap = getSnapshot(deps.db, intent.snapshotId);
    if (snap?.status === 'FROZEN') markSnapshotPendingReview(deps.db, snap.id, created.proposalId.toString());
    return;
  }
  if (intent.kind === 'approve' || intent.kind === 'executeMatured') {
    const ev = anchored(BigInt(intent.proposalId));
    if (ev && !recordAnchor(deps, ent, ev, row.digest)) throw refused();
  }
}

/**
 * Settles one record from what the chain says about its digest. Apply and status change are one DB transaction, so a
 * crash cannot leave a landed transaction marked done without its rows (or the other way round).
 * Returns the guard error when the transaction succeeded on chain but was not adopted.
 */
function settle(deps: ChainDeps, row: ChainTxRow, outcome: TxOutcome, expired: boolean): ApiError | null {
  const open: ChainTxRow['status'][] = ['AWAITING_SIGNATURE', 'SUBMITTED', 'NOT_LANDED'];
  if (outcome.status === 'aborted') {
    transitionChainTx(deps.db, row.digest, open, 'ABORTED', outcome.abortCode);
    return null;
  }
  if (outcome.status === 'notFound') {
    if (expired) transitionChainTx(deps.db, row.digest, ['SUBMITTED'], 'NOT_LANDED');
    return null;
  }
  const refused: { err: ApiError | null } = { err: null };
  deps.db.transaction(() => {
    // Its own savepoint: a refusal leaves none of its writes behind, the status change still happens.
    try { deps.db.transaction(() => applySuccess(deps, row, outcome))(); } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      refused.err = e;
    }
    transitionChainTx(deps.db, row.digest, open, 'SUCCEEDED');
  })();
  return refused.err;
}

const isExpired = (deps: ChainDeps, row: ChainTxRow) => Date.parse(row.expiresAt) <= deps.now().getTime();

/**
 * How long after a record's lifetime a SUBMITTED transaction is still expected to land. The lifetime is the
 * sponsor's acceptance window (design V6: about 60 s), so a hand-over in its last second is accepted and reaches the
 * chain after the lifetime. Until this grace is over such a record is neither written off nor treated as over.
 */
export const LANDING_GRACE_MS = 60_000;
export const landingOver = (deps: ChainDeps, row: Pick<ChainTxRow, 'expiresAt'>) =>
  Date.parse(row.expiresAt) + LANDING_GRACE_MS <= deps.now().getTime();

/**
 * Brings the records of one company in line with the chain: unsigned records past their lifetime are written off,
 * submitted ones are looked up by digest (final state, or NOT_LANDED once past their lifetime plus the landing grace
 * and still not found),
 * and, while the company has no chain, a createChain written off earlier is looked up again (it may have landed late).
 * A lookup that fails is skipped; it is tried again on the next call.
 * Then, for a company with a chain, the snapshots and anchors follow the chain object (reconcileAnchors), from `known` (a
 * state the caller already read) or a fresh read. Returns that state, or null when there is no chain or it could not be read.
 */
export async function reconcileEntity(deps: ChainDeps, entityId: string, known?: ChainState): Promise<ChainState | null> {
  return deps.mutex.run(entityId, async () => {
    const lookup = async (row: ChainTxRow): Promise<TxOutcome | null> => {
      try { return await deps.chain.getTxOutcome(row.digest, deps.cfg.anchorOriginalPackageId, { timeoutMs: 0 }); } catch { return null; }
    };
    for (const row of listChainTxByStatus(deps.db, entityId, ['AWAITING_SIGNATURE', 'SUBMITTED'])) {
      if (row.status === 'AWAITING_SIGNATURE') {
        if (isExpired(deps, row)) transitionChainTx(deps.db, row.digest, ['AWAITING_SIGNATURE'], 'NOT_LANDED');
        continue;
      }
      const over = landingOver(deps, row);   // decided before the lookup: an answer from before the deadline must not write it off
      const outcome = await lookup(row);
      if (outcome) settle(deps, row, outcome, over);
    }
    if (getEntity(deps.db, entityId)?.chainObjectId === null) {
      const lost = listChainTxByStatus(deps.db, entityId, ['NOT_LANDED'])
        .filter((r) => (JSON.parse(r.intentJson) as ClientIntent).kind === 'createChain').slice(-5);
      for (const row of lost) {
        const outcome = await lookup(row);
        if (outcome && outcome.status !== 'notFound') settle(deps, row, outcome, true);
      }
    }
    const ent = getEntity(deps.db, entityId);
    if (!ent || ent.chainObjectId === null) return null;
    let state = known ?? null;
    if (state === null) {
      try { state = await readState(deps, entityId, ent.chainObjectId); } catch { return null; }
    }
    await reconcileAnchors(deps, ent, state);
    return state;
  });
}

/**
 * Design §5.2 "不經服務、直接呼叫合約的動作": the database catches up with the chain object even without its own records.
 * 1. The object's last anchor not yet recorded: the events of the transaction it names (lastAnchor.digest, base58, read
 *    filtered by the ORIGINAL package id) are searched for THE event of that anchor, picked by content (chain, seq,
 *    proposal id, manifest hash) never by position (one transaction can anchor twice); it is confirmed like any other.
 * 2. A PENDING_REVIEW snapshot whose proposal is no longer open (withdrawn, vetoed, pruned, executed without being the
 *    last anchor) goes back to FROZEN.
 * 3. A FROZEN snapshot with exactly one live open proposal of exactly its content (proposed straight on chain, or a
 *    read that lagged behind in step 2 earlier) is pending that proposal.
 * 4. unrecordedAnchors: the chain has more anchors than rows of this package after all that.
 */
async function reconcileAnchors(deps: ChainDeps, ent: EntityRow, state: ChainState): Promise<void> {
  const { db } = deps;
  const pkg = deps.cfg.anchorOriginalPackageId;
  const last = state.lastAnchor;
  if (last !== null && state.seq > 0n && !getAnchorBySeq(db, ent.id, pkg, Number(state.seq))) {
    let outcome: TxOutcome | null = null;
    try { outcome = await deps.chain.getTxOutcome(last.digest, deps.cfg.anchorOriginalPackageId, { timeoutMs: 0 }); } catch { outcome = null; }
    if (outcome?.status === 'success') {
      const hits = outcome.events.filter((e): e is AnchoredEvent => e.type === 'SnapshotAnchored'
        && sameChain(e.chainId, ent.chainObjectId) && e.seq === state.seq && e.proposalId === last.proposalId
        && hex(e.manifestHash) === hex(last.manifestHash));
      if (hits.length === 1) recordAnchor(deps, ent, hits[0]!, last.digest);
    }
  }
  const open = new Set(state.proposals.map((p) => p.id.toString()));
  for (const s of listSnapshotsByStatus(db, ent.id, 'PENDING_REVIEW')) {
    if (s.proposalId !== null && open.has(s.proposalId)) continue;
    // §5.2: back to FROZEN only if the chain's last anchor is NOT this snapshot. If it is, its outcome could not be read
    // yet (step 1 recorded nothing): it stays pending until a later reconcile records it, so it is never re-proposed.
    if (last !== null && (s.proposalId === last.proposalId.toString() || plainHex(s.manifestHash) === hex(last.manifestHash))) continue;
    revertSnapshotToFrozen(db, s.id);
  }
  const nowMs = BigInt(deps.now().getTime());
  const live = state.proposals.filter((p) => p.action.kind === 'anchor' && proposalFacts(state, p, nowMs).staleReason === null);
  for (const s of listSnapshotsByStatus(db, ent.id, 'FROZEN')) {
    const m = live.filter((p) => p.action.kind === 'anchor' && sameContent(s, p.action));
    if (m.length === 1) markSnapshotPendingReview(db, s.id, m[0]!.id.toString());
  }
  setUnrecordedAnchors(db, ent.id, listAnchorsOfPackage(db, ent.id, pkg).length < Number(state.seq));
}

// ---- execute ----

const abortedError = (code: string | null) => new ApiError(409, 'CHAIN_TX_ABORTED', `the transaction was aborted on chain: ${code ?? 'unknown reason'}`);
const REREAD_ATTEMPTS = 4;
const REREAD_MS = 400;

/** Whether an object read already shows what the (successful) transaction did. Used only to decide whether to re-read. */
function reflects(intent: ClientIntent, events: ChainEvent[], s: ChainState): boolean {
  const open = (id: bigint) => s.proposals.some((p) => p.id === id);
  switch (intent.kind) {
    case 'createChain': return true;
    case 'proposeAnchor': {
      // Open (waiting for approval) or executed at once (the object's last anchor is this proposal).
      const created = events.find((e): e is Extract<ChainEvent, { type: 'ProposalCreated' }> => e.type === 'ProposalCreated');
      return !created || open(created.proposalId) || s.lastAnchor?.proposalId === created.proposalId;
    }
    case 'proposeAddSigner': case 'proposeRemoveSigner': case 'proposeSetThresholds': {
      const created = events.find((e): e is Extract<ChainEvent, { type: 'ProposalCreated' }> => e.type === 'ProposalCreated');
      if (!created || open(created.proposalId)) return true;
      // Not open: either executed at once (one-person company) or the read is behind. The effect tells which.
      if (intent.kind === 'proposeAddSigner') return s.signers.some((x) => x.address === intent.credentialAddress);
      if (intent.kind === 'proposeRemoveSigner') return !s.signers.some((x) => x.address === intent.address);
      return Number(s.adminThreshold) === intent.admin && Number(s.anchorThreshold) === intent.anchor;
    }
    case 'approve': {
      const id = BigInt(intent.proposalId);
      // An approval that anchored: a read showing the proposal gone is not enough (it may predate the proposal); the last anchor must be it.
      if (events.some((e) => e.type === 'SnapshotAnchored' && e.proposalId === id)) return s.lastAnchor?.proposalId === id;
      const approver = events.find((e): e is Extract<ChainEvent, { type: 'ProposalApproved' }> => e.type === 'ProposalApproved')?.approver;
      const p = s.proposals.find((x) => x.id === id);
      return !p || (approver !== undefined && p.approvals.some((x) => x.address === normalizeAddress(approver))) || (p.delayStartedAtMs !== null);
    }
    case 'executeMatured': {
      const p = s.proposals.find((x) => x.id === BigInt(intent.proposalId));
      // A valid delay (started, and the list unchanged since) is what execute_matured leaves behind; a stale read shows none or a voided one.
      return !p || (p.delayStartedAtMs !== null && p.delayListVersion === s.listVersion);
    }
    default: return !open(BigInt(intent.proposalId)); // withdraw, veto, prune
  }
}

/** Bounded: at most REREAD_ATTEMPTS reads until `done` holds. A read that still lags is returned as is; the next view reads again. */
async function readUntil(deps: ChainDeps, entityId: string, done: (s: ChainState) => boolean): Promise<ChainState> {
  const ent = getEntity(deps.db, entityId)!;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let state: ChainState | null = null;
  let lastErr: unknown = null;
  for (let i = 0; i < REREAD_ATTEMPTS; i++) {
    try {
      state = await readState(deps, ent.id, ent.chainObjectId!);
      lastErr = null;
      if (done(state)) break;
    } catch (e) { lastErr = e; }
    if (i < REREAD_ATTEMPTS - 1) await sleep(REREAD_MS);
  }
  if (state === null) {
    // The transaction landed and the record is final; only the picture is not readable yet. Retrying this call is safe.
    throw lastErr instanceof ApiError ? lastErr : unreachable(lastErr);
  }
  return state;
}

/** The answer to a final transaction: the chain view after reconciling with that read, and the anchor this transaction made. */
async function resultAfter(deps: ChainDeps, row: ChainTxRow, events: ChainEvent[] | null): Promise<ChainTxResultDTO> {
  const intent = JSON.parse(row.intentJson) as ClientIntent;
  const state = await readUntil(deps, row.entityId, (s) => events === null || reflects(intent, events, s));
  await reconcileEntity(deps, row.entityId, state);
  const ent = getEntity(deps.db, row.entityId)!;
  const made = listAnchorsOfPackage(deps.db, ent.id, deps.cfg.anchorOriginalPackageId).find((a) => a.digest === row.digest);
  return { status: 'SUCCEEDED', chain: buildView(deps, ent, row.accountId, state), anchor: made ? toAnchorDTO(made, deps.cfg.anchorOriginalPackageId) : null };
}

/**
 * Review Focus 1: an approval that aborted because another approval completed the anchor first. Decided from the chain
 * state read again, never from the abort code (not stable across transports): the proposal is gone AND the object's last
 * anchor is that proposal AND the anchor is recorded for a snapshot of this company. Then the answer is that anchor.
 */
async function completedByAnother(deps: ChainDeps, row: ChainTxRow): Promise<ChainTxResultDTO | null> {
  const intent = JSON.parse(row.intentJson) as ClientIntent;
  if (intent.kind !== 'approve') return null;
  const id = BigInt(intent.proposalId);
  let state: ChainState;
  try { state = await readUntil(deps, row.entityId, (s) => !s.proposals.some((p) => p.id === id)); } catch { return null; }
  if (state.proposals.some((p) => p.id === id) || state.lastAnchor?.proposalId !== id) return null;
  await reconcileEntity(deps, row.entityId, state);
  const ent = getEntity(deps.db, row.entityId)!;
  const done = listAnchorsOfPackage(deps.db, ent.id, deps.cfg.anchorOriginalPackageId).find((a) => a.proposalId === id.toString() && a.seq === Number(state.seq));
  if (!done) return null;
  return { status: 'SUCCEEDED', chain: buildView(deps, ent, row.accountId, state), anchor: toAnchorDTO(done, deps.cfg.anchorOriginalPackageId) };
}

export async function executeChainTx(
  deps: ChainDeps,
  a: { entityId: string; accountId: string; digest: string; signature: string },
): Promise<ChainTxResultDTO> {
  if (typeof a.digest !== 'string' || typeof a.signature !== 'string' || a.digest.length === 0 || a.signature.length === 0) {
    throw validation('digest and signature are required');
  }
  // Only a transaction this server prepared, for this company and this account, is ever handed to the sponsor.
  let row = getChainTx(deps.db, a.digest);
  if (!row || row.entityId !== a.entityId || row.accountId !== a.accountId || !isMember(deps.db, a.entityId, a.accountId)) throw unknownTx();

  if (row.status === 'ABORTED') {
    const won = await completedByAnother(deps, row);
    if (won) return won;
    throw abortedError(row.abortCode);
  }
  if (row.status === 'NOT_LANDED') throw mismatch('this transaction expired or was replaced by a newer request; prepare it again');
  // A signer addition is handed to the sponsor only while its target is still an unrevoked credential of a current member
  // (the lookup prepare used). Checked and moved to SUBMITTED in the company mutex section that member removal also runs
  // in, which refuses while such a record is in flight (signerGuard): whichever comes first, the other one is refused.
  const addTargetGone = (r: ChainTxRow) => {
    const i = JSON.parse(r.intentJson) as ClientIntent;
    return i.kind === 'proposeAddSigner' && findCompanyCredentialOwner(deps.db, r.entityId, i.credentialAddress) === null;
  };
  // The same for an anchor whose month was reopened after prepare checked it: asked about the snapshot prepare recorded, not
  // looked up again. What cannot be told is refused; a transaction that cannot anchor (a signer change, a withdrawal) never is.
  const booksGone = (r: ChainTxRow): ApiError | null => {
    if (r.canAnchor === null) {
      const { kind } = JSON.parse(r.intentJson) as ClientIntent;
      return ['proposeAnchor', 'approve', 'executeMatured'].includes(kind)
        ? mismatch('this transaction was prepared by an earlier version of the service; prepare it again') : null;
    }
    if (!r.canAnchor) return null;
    const snap = r.snapshotId === null ? null : getSnapshot(deps.db, r.snapshotId);
    return snap === null ? mismatch('the snapshot this transaction would anchor cannot be found; prepare it again') : booksRefusal(deps.db, snap);
  };
  let handOver = true;
  await deps.mutex.run(row.entityId, async () => {
    // Read again now that the lock is held: while this call waited, a newer request of the same member may have
    // replaced the record, or another call may have finished it.
    const current = getChainTx(deps.db, a.digest)!;
    if (current.status === 'NOT_LANDED') throw mismatch('this transaction expired or was replaced by a newer request; prepare it again');
    if (current.status === 'AWAITING_SIGNATURE') {
      if (isExpired(deps, current)) {
        transitionChainTx(deps.db, current.digest, ['AWAITING_SIGNATURE'], 'NOT_LANDED');
        throw mismatch('this transaction expired; prepare it again');
      }
      if (addTargetGone(current)) {
        // Never handed to the sponsor, so it cannot land: final, and cannot be executed later.
        transitionChainTx(deps.db, current.digest, ['AWAITING_SIGNATURE'], 'NOT_LANDED');
        throw mismatch('the person this transaction would add as a signer is no longer a member of this company (or that credential was revoked); nothing was submitted');
      }
      const refusal = booksGone(current);
      if (refusal) {
        transitionChainTx(deps.db, current.digest, ['AWAITING_SIGNATURE'], 'NOT_LANDED');
        throw refusal;
      }
      transitionChainTx(deps.db, current.digest, ['AWAITING_SIGNATURE'], 'SUBMITTED');
    } else if (current.status !== 'SUBMITTED' || addTargetGone(current) || booksGone(current)) {
      // Final meanwhile, or already handed over once for a target or books that are gone (it may have landed): not handed over
      // (again); the chain lookup below decides as usual.
      handOver = false;
    }
  });
  row = getChainTx(deps.db, a.digest)!;

  if (row.status !== 'SUCCEEDED') {
    // The sponsor may throw or time out although the transaction landed; whatever it says is not used. The chain decides.
    if (handOver) { try { await deps.sponsor.execute({ digest: row.digest, signature: a.signature }); } catch { /* by design */ } }
    let outcome: TxOutcome;
    try { outcome = await deps.chain.getTxOutcome(row.digest, deps.cfg.anchorOriginalPackageId); } catch (e) { throw unreachable(e); }
    if (outcome.status === 'notFound') return { status: 'SUBMITTED' };
    const refused = await deps.mutex.run(row.entityId, async () => settle(deps, row!, outcome, false));
    if (outcome.status === 'aborted') {
      const won = await completedByAnother(deps, row);
      if (won) return won;
      throw abortedError(outcome.abortCode);
    }
    if (refused) throw refused;
    return resultAfter(deps, row, outcome.events);
  }
  // Already final (a repeat of a call that did succeed): same answer again, read fresh.
  if ((JSON.parse(row.intentJson) as ClientIntent).kind === 'createChain' && getChainEnabledDigest(deps.db, row.entityId) !== row.digest) {
    throw mismatch('the chain this transaction created was not adopted for this company');
  }
  return resultAfter(deps, row, null);
}
