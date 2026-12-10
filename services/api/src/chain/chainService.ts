// Turns client "intents" into server-built, sponsored chain transactions and keeps the pending-transaction records.
// The client never supplies transaction content; the server builds it from the intent after checking session,
// membership, credential ownership, chain-list membership and the state the intent presupposes (design §5.2, §6).
import { z } from 'zod';
import type { Db } from '../store/db.js';
import type { ApiConfig } from '../config.js';
import {
  allChainMoveCallTargets, buildChainTx, deriveEntityRef, normalizeAddress,
  type ChainEvent, type ChainIntent, type ChainState, type OpenProposal, type ProposalAction, type TxOutcome,
} from '@subledger/anchor-svc';
import { ApiError, entityNotFound } from '../http/errors.js';
import { enableEntityChain, getChainEnabledDigest, getEntity, type EntityRow } from '../store/entityStore.js';
import { isMember, listMembers } from '../store/tenancyStore.js';
import { hasActiveCredential, listCredentials } from '../store/authStore.js';
import { listAnchors } from '../store/anchorStore.js';
import {
  countChainTxSince, getChainTx, insertChainTx, listChainTxByStatus, transitionChainTx, type ChainTxRow,
} from '../store/chainTxStore.js';
import type { ChainPort, GasSponsorPort } from './ports.js';
import { deriveMemberRef } from './memberRef.js';
import { sponsorUnavailable } from './enokiSponsor.js';
import {
  MAX_OPEN_PER_MEMBER, MAX_SIGNERS, hex, memberOfAddress, powers, proposalFacts, type StaleReason,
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
  | { kind: 'anchor'; manifestHash: string; merkleRoot: string; periodId: string; baseSeq: number; supersedesSeq: number };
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
  staleReason: StaleReason | null;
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
}
/** Task 7 fills this in; shape matches `AnchorDTO` of http/anchorService.ts. */
export interface AnchorResultDTO {
  id: string; snapshotId: string; seq: number; link: string; digest: string; explorerUrl: string; anchoredAt: string;
}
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

/** Validates and NORMALISES (addresses) an intent from outside; the result is also what is stored and compared. */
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
    default: return { kind: i.kind, proposalId: i.proposalId };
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

async function readState(deps: ChainDeps, entityId: string, chainId: string): Promise<ChainState> {
  let s: ChainState;
  try { s = normalizeState(await deps.chain.getChainState(chainId)); } catch (e) { throw unreachable(e); }
  if (hex(s.entityRef) !== hex(deriveEntityRef(entityId))) {
    throw new ApiError(409, 'ENTITY_CHAIN_MISMATCH', `the chain recorded for ${entityId} does not carry its entity_ref`);
  }
  return s;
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
    return {
      id: p.id.toString(),
      action: actionDTO(p, label),
      proposer: { address: p.proposer, ...label(hex(p.proposerMemberRef)) },
      approvals: p.approvals.map((a) => ({ address: a.address, counted: f.countedAddresses.has(a.address), ...label(hex(a.memberRef)) })),
      expiresAt: iso(p.expiresAtMs),
      delayEndsAt: f.delayEndsAtMs === null ? null : iso(f.delayEndsAtMs),
      votesHave: f.votesHave, votesNeeded: f.votesNeeded,
      iCanApprove: pw.canApprove, iCanVeto: pw.canVeto, iCanWithdraw: pw.canWithdraw,
      iCanExecute: pw.canExecute, iCanPrune: pw.canPrune,
      staleReason: f.staleReason,
    };
  });
  const recorded = listAnchors(deps.db, ent.id).length;
  return {
    enabled: true, chainObjectId: ent.chainObjectId, seq: Number(state.seq),
    adminThreshold: Number(state.adminThreshold), anchorThreshold: Number(state.anchorThreshold),
    signers, proposals,
    // One anchor the database lacks can be recovered from the object's last-anchor record; two or more cannot (design §5.2).
    unrecordedAnchors: Number(state.seq) - recorded >= 2,
  };
}

function actionDTO(p: OpenProposal, label: (h: string) => MemberLabelDTO): ChainActionDTO {
  const a = p.action;
  switch (a.kind) {
    case 'addSigner': return { kind: 'addSigner', address: a.address, ...label(hex(a.memberRef)) };
    case 'removeSigner': return { kind: 'removeSigner', address: a.address };
    case 'setThresholds': return { kind: 'setThresholds', admin: Number(a.admin), anchor: Number(a.anchor) };
    case 'anchor': return {
      kind: 'anchor', manifestHash: hex(a.manifestHash), merkleRoot: hex(a.merkleRoot),
      periodId: Buffer.from(a.periodId).toString('utf8'), baseSeq: Number(a.baseSeq), supersedesSeq: Number(a.supersedesSeq),
    };
  }
}

const DISABLED_VIEW: ChainViewDTO = {
  enabled: false, chainObjectId: null, seq: 0, adminThreshold: 0, anchorThreshold: 0, signers: [], proposals: [], unrecordedAnchors: false,
};

export async function getChainView(deps: ChainDeps, entityId: string, accountId: string): Promise<ChainViewDTO> {
  const ent = getEntity(deps.db, entityId);
  if (!ent || !isMember(deps.db, entityId, accountId)) throw entityNotFound(entityId);
  await reconcileEntity(deps, entityId);
  const fresh = getEntity(deps.db, entityId)!;
  if (fresh.chainObjectId === null) return { ...DISABLED_VIEW };
  return buildView(deps, fresh, accountId, await readState(deps, entityId, fresh.chainObjectId));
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

interface Planned { chainIntent: ChainIntent; stored: ClientIntent }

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
    case 'proposeAnchor':
      throw validation('proposeAnchor is not available yet');
    default: {
      const p = findProposal(st, intent.proposalId);
      const f = proposalFacts(st, p, nowMs);
      const pw = powers(st, p, f, [sender], nowMs);
      const need = { approve: pw.canApprove, withdraw: pw.canWithdraw, veto: pw.canVeto, executeMatured: pw.canExecute, prune: pw.canPrune }[intent.kind];
      if (!need) throw mismatch(`${intent.kind} would not be accepted for proposal ${intent.proposalId} in its current state`);
      return { stored: intent, chainIntent: { kind: intent.kind, chainObjectId, proposalId: BigInt(intent.proposalId) } };
    }
  }
}

export async function prepareChainTx(
  deps: ChainDeps,
  a: { entityId: string; accountId: string; sender: string; intent: ClientIntent },
): Promise<{ bytes: string; digest: string }> {
  const intent = parseClientIntent(a.intent);
  if (intent.kind === 'proposeAnchor') throw validation('proposeAnchor is not available yet');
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
        });
      })();
    } finally { release(accKey); release(entKey); }
    return { bytes: sponsored.bytes, digest: sponsored.digest };
  });
}

// ---- outcomes ----

/**
 * What a successful transaction changes in the database. Only chain creation does, today. Idempotent: the same
 * transaction applied twice gives the same rows. A chain is accepted only when the event says it is THIS company's
 * (entity_ref), created by an unrevoked credential of the requesting member, under that member's code.
 */
function applySuccess(deps: ChainDeps, row: ChainTxRow, outcome: Extract<TxOutcome, { status: 'success' }>): void {
  const intent = JSON.parse(row.intentJson) as ClientIntent;
  if (intent.kind !== 'createChain') return;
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
    try { applySuccess(deps, row, outcome); } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      refused.err = e;
    }
    transitionChainTx(deps.db, row.digest, open, 'SUCCEEDED');
  })();
  return refused.err;
}

const isExpired = (deps: ChainDeps, row: ChainTxRow) => Date.parse(row.expiresAt) <= deps.now().getTime();

/**
 * Brings the records of one company in line with the chain: unsigned records past their lifetime are written off,
 * submitted ones are looked up by digest (final state, or NOT_LANDED once past their lifetime and still not found),
 * and, while the company has no chain, a createChain written off earlier is looked up again (it may have landed late).
 * A lookup that fails is skipped; it is tried again on the next call.
 */
export async function reconcileEntity(deps: ChainDeps, entityId: string): Promise<void> {
  await deps.mutex.run(entityId, async () => {
    const lookup = async (row: ChainTxRow): Promise<TxOutcome | null> => {
      try { return await deps.chain.getTxOutcome(row.digest, deps.cfg.anchorOriginalPackageId, { timeoutMs: 0 }); } catch { return null; }
    };
    for (const row of listChainTxByStatus(deps.db, entityId, ['AWAITING_SIGNATURE', 'SUBMITTED'])) {
      const expired = isExpired(deps, row);
      if (row.status === 'AWAITING_SIGNATURE') {
        if (expired) transitionChainTx(deps.db, row.digest, ['AWAITING_SIGNATURE'], 'NOT_LANDED');
        continue;
      }
      const outcome = await lookup(row);
      if (outcome) settle(deps, row, outcome, expired);
    }
    if (getEntity(deps.db, entityId)?.chainObjectId === null) {
      const lost = listChainTxByStatus(deps.db, entityId, ['NOT_LANDED'])
        .filter((r) => (JSON.parse(r.intentJson) as ClientIntent).kind === 'createChain').slice(-5);
      for (const row of lost) {
        const outcome = await lookup(row);
        if (outcome && outcome.status !== 'notFound') settle(deps, row, outcome, true);
      }
    }
  });
}

// ---- execute ----

const abortedError = (code: string | null) => new ApiError(409, 'CHAIN_TX_ABORTED', `the transaction was aborted on chain: ${code ?? 'unknown reason'}`);
const REREAD_ATTEMPTS = 4;
const REREAD_MS = 400;

/** Whether an object read already shows what the (successful) transaction did. Used only to decide whether to re-read. */
function reflects(intent: ClientIntent, events: ChainEvent[], s: ChainState): boolean {
  const open = (id: bigint) => s.proposals.some((p) => p.id === id);
  switch (intent.kind) {
    case 'createChain': case 'proposeAnchor': return true;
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

/** Bounded: at most REREAD_ATTEMPTS reads. A read that still lags is returned as is; the next view reads again. */
async function viewAfter(deps: ChainDeps, row: ChainTxRow, events: ChainEvent[] | null): Promise<ChainViewDTO> {
  const ent = getEntity(deps.db, row.entityId)!;
  const intent = JSON.parse(row.intentJson) as ClientIntent;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let state: ChainState | null = null;
  let lastErr: unknown = null;
  for (let i = 0; i < REREAD_ATTEMPTS; i++) {
    try {
      state = await readState(deps, ent.id, ent.chainObjectId!);
      lastErr = null;
      if (events === null || reflects(intent, events, state)) break;
    } catch (e) { lastErr = e; }
    if (i < REREAD_ATTEMPTS - 1) await sleep(REREAD_MS);
  }
  if (state === null) {
    // The transaction landed and the record is final; only the picture is not readable yet. Retrying this call is safe.
    throw lastErr instanceof ApiError ? lastErr : unreachable(lastErr);
  }
  return buildView(deps, ent, row.accountId, state);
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

  if (row.status === 'ABORTED') throw abortedError(row.abortCode);
  if (row.status === 'NOT_LANDED') throw mismatch('this transaction expired or was replaced by a newer request; prepare it again');
  if (row.status === 'AWAITING_SIGNATURE') {
    if (isExpired(deps, row)) {
      transitionChainTx(deps.db, row.digest, ['AWAITING_SIGNATURE'], 'NOT_LANDED');
      throw mismatch('this transaction expired; prepare it again');
    }
    transitionChainTx(deps.db, row.digest, ['AWAITING_SIGNATURE'], 'SUBMITTED');
  }
  row = getChainTx(deps.db, a.digest)!;

  if (row.status !== 'SUCCEEDED') {
    // The sponsor may throw or time out although the transaction landed; whatever it says is not used. The chain decides.
    try { await deps.sponsor.execute({ digest: row.digest, signature: a.signature }); } catch { /* by design */ }
    let outcome: TxOutcome;
    try { outcome = await deps.chain.getTxOutcome(row.digest, deps.cfg.anchorOriginalPackageId); } catch (e) { throw unreachable(e); }
    if (outcome.status === 'notFound') return { status: 'SUBMITTED' };
    const refused = await deps.mutex.run(row.entityId, async () => settle(deps, row!, outcome, false));
    if (outcome.status === 'aborted') throw abortedError(outcome.abortCode);
    if (refused) throw refused;
    return { status: 'SUCCEEDED', chain: await viewAfter(deps, row, outcome.events), anchor: null };
  }
  // Already final (a repeat of a call that did succeed): same answer again, read fresh.
  if ((JSON.parse(row.intentJson) as ClientIntent).kind === 'createChain' && getChainEnabledDigest(deps.db, row.entityId) !== row.digest) {
    throw mismatch('the chain this transaction created was not adopted for this company');
  }
  return { status: 'SUCCEEDED', chain: await viewAfter(deps, row, null), anchor: null };
}
