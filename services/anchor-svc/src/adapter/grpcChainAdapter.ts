import { toBase58, fromBase64 } from '@mysten/sui/utils';
import {
  HASH_LEN,
  type ChainEvent, type ChainState, type OpenProposal, type ProposalAction, type SignerEntry,
  type SuiChainPort, type TxOutcome, type TxOutcomeOptions,
} from '../domain/types.js';
import { normalizeAddress } from '../core/address.js';

const MODULE = 'audit_anchor';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_MS = 500;

type Json = Record<string, unknown>;

// ---- strict field readers: a missing or oddly-typed field throws, never defaults ----

function obj(v: unknown, what: string): Json {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${what}: expected an object`);
  return v as Json;
}
function field(o: Json, name: string, what: string): unknown {
  const v = o[name];
  if (v === undefined || v === null) throw new Error(`${what}: missing required field "${name}"`);
  return v;
}
// gRPC JSON renders vector<u8> as base64; accept raw bytes / number[] defensively (test doubles, other transports).
function bytes(o: Json, name: string, what: string): Uint8Array {
  const v = field(o, name, what);
  if (v instanceof Uint8Array) return v;
  if (typeof v === 'string') return fromBase64(v);
  if (Array.isArray(v) && v.every((x) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 255)) return Uint8Array.from(v as number[]);
  throw new Error(`${what}: field "${name}" is not a byte vector`);
}
function u64(o: Json, name: string, what: string): bigint {
  const v = field(o, name, what);
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v);
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  throw new Error(`${what}: field "${name}" is not a u64 (${JSON.stringify(v)})`);
}
function addr(o: Json, name: string, what: string): string {
  const v = field(o, name, what);
  if (typeof v !== 'string') throw new Error(`${what}: field "${name}" is not an address`);
  try { return normalizeAddress(v); } catch { throw new Error(`${what}: field "${name}" is not a valid address (${v})`); }
}
function arr(o: Json, name: string, what: string): unknown[] {
  const v = field(o, name, what);
  if (!Array.isArray(v)) throw new Error(`${what}: field "${name}" is not an array`);
  return v;
}
/** Move Option<u64> as rendered by gRPC JSON (measured): the key is present; `null` = none, a decimal string = some. An ABSENT key throws. */
function optU64(o: Json, name: string, what: string): bigint | null {
  if (o[name] === null) return null; // real encoding of Option::none
  return u64(o, name, what); // absent key: u64() -> field() throws "missing required field"
}
/** VecMap<K,V> renders as { contents: [{ key, value }] }. */
function vecMap(o: Json, name: string, what: string): Array<{ key: unknown; value: unknown }> {
  const m = obj(field(o, name, what), `${what}.${name}`);
  return arr(m, 'contents', `${what}.${name}`).map((e, i) => {
    const entry = obj(e, `${what}.${name}.contents[${i}]`);
    return { key: field(entry, 'key', `${what}.${name}.contents[${i}]`), value: field(entry, 'value', `${what}.${name}.contents[${i}]`) };
  });
}

function parseAction(v: unknown, what: string): ProposalAction {
  const a = obj(v, `${what}.action`);
  const variant = a['@variant'];
  const w = `${what}.action(${String(variant)})`;
  switch (variant) {
    case 'AddSigner': return { kind: 'addSigner', address: addr(a, 'addr', w), memberRef: bytes(a, 'member_ref', w) };
    case 'RemoveSigner': return { kind: 'removeSigner', address: addr(a, 'addr', w) };
    case 'SetThresholds': return { kind: 'setThresholds', admin: u64(a, 'admin', w), anchor: u64(a, 'anchor', w) };
    case 'Anchor':
      return {
        kind: 'anchor', manifestHash: bytes(a, 'manifest_hash', w), merkleRoot: bytes(a, 'merkle_root', w),
        periodId: bytes(a, 'period_id', w), baseSeq: u64(a, 'base_seq', w), supersedesSeq: u64(a, 'supersedes_seq', w),
      };
    default:
      throw new Error(`${what}: unknown action variant "${String(variant)}"`);
  }
}

function parseProposal(key: unknown, value: unknown): OpenProposal {
  if (typeof key !== 'string' || !/^\d+$/.test(key)) throw new Error(`proposal key is not a u64 (${JSON.stringify(key)})`);
  const what = `proposal ${key}`;
  const p = obj(value, what);
  const delayStartedAtMs = optU64(p, 'delay_started_at_ms', what);
  // present even when no delay started (measured: "0"); always read so an absent field throws
  const listVersionAtDelay = u64(p, 'delay_list_version', what);
  return {
    id: BigInt(key),
    action: parseAction(field(p, 'action', what), what),
    proposer: addr(p, 'proposer', what),
    proposerMemberRef: bytes(p, 'proposer_member', what),
    approvals: arr(p, 'approvals', what).map((x, i) => {
      const ap = obj(x, `${what}.approvals[${i}]`);
      return { address: addr(ap, 'addr', `${what}.approvals[${i}]`), memberRef: bytes(ap, 'member_ref', `${what}.approvals[${i}]`) };
    }),
    createdAtMs: u64(p, 'created_at_ms', what),
    expiresAtMs: u64(p, 'expires_at_ms', what),
    delayStartedAtMs,
    delayListVersion: delayStartedAtMs === null ? null : listVersionAtDelay,
  };
}

function parseChain(f: Json): ChainState {
  const what = 'chain object';
  const signers: SignerEntry[] = vecMap(f, 'signers', what).map(({ key, value }) => {
    if (typeof key !== 'string') throw new Error(`${what}: signer key is not an address`);
    const memberRef = typeof value === 'string' ? fromBase64(value) : bytes({ v: value }, 'v', `${what}.signers`);
    return { address: normalizeAddress(key), memberRef };
  });

  const lastId = u64(f, 'last_anchor_proposal_id', what);
  const lastHash = bytes(f, 'last_anchor_manifest_hash', what);
  const lastDigest = bytes(f, 'last_anchor_digest', what);
  let lastAnchor: ChainState['lastAnchor'] = null;
  if (lastId === 0n) {
    if (lastHash.length !== 0 || lastDigest.length !== 0) throw new Error(`${what}: last anchor fields set but last_anchor_proposal_id is 0`);
  } else {
    if (lastDigest.length !== HASH_LEN) throw new Error(`${what}: last_anchor_digest is ${lastDigest.length} bytes, expected ${HASH_LEN}`);
    if (lastHash.length !== HASH_LEN) throw new Error(`${what}: last_anchor_manifest_hash is ${lastHash.length} bytes, expected ${HASH_LEN}`);
    // The chain stores ctx.digest() raw bytes; the transaction digest string clients use is their base58.
    lastAnchor = { proposalId: lastId, manifestHash: lastHash, digest: toBase58(lastDigest) };
  }

  return {
    entityRef: bytes(f, 'entity_ref', what),
    latestLink: bytes(f, 'latest_link', what),
    seq: u64(f, 'seq', what),
    version: u64(f, 'version', what),
    listVersion: u64(f, 'list_version', what),
    signers,
    adminThreshold: u64(f, 'admin_threshold', what),
    anchorThreshold: u64(f, 'anchor_threshold', what),
    proposals: vecMap(f, 'proposals', what).map(({ key, value }) => parseProposal(key, value)),
    lastAnchor,
  };
}

// ---- events ----

const CANCEL_REASONS = ['withdrawn', 'vetoed', 'expired', 'stale'] as const;

function parseEvent(name: string, j: Json): ChainEvent | null {
  const w = `event ${name}`;
  switch (name) {
    case 'ChainCreated':
      return { type: 'ChainCreated', chainId: addr(j, 'chain_id', w), entityRef: bytes(j, 'entity_ref', w), creator: addr(j, 'creator', w), memberRef: bytes(j, 'creator_member_ref', w) };
    case 'ProposalCreated':
      return { type: 'ProposalCreated', chainId: addr(j, 'chain_id', w), proposalId: u64(j, 'proposal_id', w), proposer: addr(j, 'proposer', w) };
    case 'ProposalApproved':
      return { type: 'ProposalApproved', chainId: addr(j, 'chain_id', w), proposalId: u64(j, 'proposal_id', w), approver: addr(j, 'approver', w) };
    case 'ProposalCancelled': {
      const r = field(j, 'reason', w);
      const code = typeof r === 'number' && Number.isInteger(r) ? r : typeof r === 'string' && /^\d+$/.test(r) ? Number(r) : -1;
      const reason = code >= 0 && code < CANCEL_REASONS.length ? CANCEL_REASONS[code] : undefined;
      if (!reason) throw new Error(`${w}: unknown cancel reason ${JSON.stringify(r)}`);
      return { type: 'ProposalCancelled', chainId: addr(j, 'chain_id', w), proposalId: u64(j, 'proposal_id', w), by: addr(j, 'actor', w), reason };
    }
    case 'SnapshotAnchored':
      return {
        type: 'SnapshotAnchored', chainId: addr(j, 'chain_id', w), seq: u64(j, 'seq', w), periodId: bytes(j, 'period_id', w),
        manifestHash: bytes(j, 'manifest_hash', w), merkleRoot: bytes(j, 'merkle_root', w), link: bytes(j, 'link', w),
        supersedesSeq: u64(j, 'supersedes_seq', w), proposalId: u64(j, 'proposal_id', w), preparer: addr(j, 'preparer', w),
        approvers: arr(j, 'approvers', w).map((a, i) => {
          if (typeof a !== 'string') throw new Error(`${w}: approvers[${i}] is not an address`);
          return normalizeAddress(a);
        }),
      };
    default:
      return null; // other events of this module (SignerAdded, ...) are not part of ChainEvent
  }
}

/** "<pkg>::<module>::<Name>" → parts; package normalised. Generic types (`<...>`) are not used by this module. */
function splitEventType(t: string): { pkg: string; module: string; name: string } | null {
  const parts = t.split('::');
  if (parts.length !== 3) return null;
  try { return { pkg: normalizeAddress(parts[0]!), module: parts[1]!, name: parts[2]! }; } catch { return null; }
}

/**
 * "THIS transaction is not (yet) readable". Measured on testnet: an RpcError with code NOT_FOUND whose
 * message is URL-encoded `Transaction <digest> not found`; the SDK throws the same text decoded when the
 * response is empty. A bare NOT_FOUND code is NOT enough: grpc-web maps any HTTP 404 (wrong URL, proxy)
 * to code NOT_FOUND with message "Not Found". Anything that does not name this digest is a transport error.
 */
function isNotFound(e: unknown, digest: string): boolean {
  if (!e || typeof e !== 'object') return false;
  const m = (e as { message?: unknown }).message;
  if (typeof m !== 'string') return false;
  let decoded = m;
  try { decoded = decodeURIComponent(m); } catch { /* keep raw */ }
  return decoded === `Transaction ${digest} not found`;
}

export interface GrpcAdapterDeps {
  /** Injectable so tests do not really wait. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Reads the chain object and transaction outcomes over gRPC. `client` is a
 * SuiGrpcClient; only `client.core` is used. Anything it does not understand
 * throws (fail-closed) rather than yielding a default.
 */
export class SuiGrpcChainAdapter implements SuiChainPort {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly client: { core: GrpcCore }, deps: GrpcAdapterDeps = {}) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? (() => Date.now());
  }

  async getChainState(chainObjectId: string): Promise<ChainState> {
    const res = await this.client.core.getObject({ objectId: chainObjectId, include: { json: true } });
    const f = res?.object?.json;
    if (!f) throw new Error(`object ${chainObjectId} not found or json unavailable (gRPC)`);
    return parseChain(f);
  }

  /** `owner.Shared.initialSharedVersion` of the chain object, needed by buildChainTx. */
  async getChainInitialSharedVersion(chainObjectId: string): Promise<bigint> {
    const res = await this.client.core.getObject({ objectId: chainObjectId });
    const owner = res?.object?.owner as { $kind?: string; Shared?: { initialSharedVersion?: string } } | undefined;
    const v = owner?.$kind === 'Shared' ? owner.Shared?.initialSharedVersion : undefined;
    if (typeof v !== 'string' || !/^\d+$/.test(v)) throw new Error(`object ${chainObjectId} is not a shared object (gRPC shape)`);
    return BigInt(v);
  }

  /**
   * `originalPackageId` is the ORIGINAL (type-defining) package id: after an upgrade a struct's type tag
   * keeps it, while call targets use the newest id. Events typed with any other package are dropped.
   * Events of this package about OTHER chain objects are returned too: the caller must check `chainId`.
   */
  async getTxOutcome(digest: string, originalPackageId: string, opts: TxOutcomeOptions = {}): Promise<TxOutcome> {
    const pkg = normalizeAddress(originalPackageId);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
    const deadline = this.now() + timeoutMs;

    for (;;) {
      let res: unknown;
      try {
        res = await this.client.core.getTransaction({ digest, include: { events: true, transaction: true } });
      } catch (e) {
        if (!isNotFound(e, digest)) throw e; // transport / server errors are not "notFound"
        if (this.now() >= deadline) return { status: 'notFound' };
        await this.sleep(Math.min(pollMs, Math.max(0, deadline - this.now())));
        continue;
      }
      return this.parseOutcome(res, digest, pkg);
    }
  }

  private parseOutcome(res: unknown, digest: string, pkg: string): TxOutcome {
    const r = obj(res, `transaction ${digest}`);
    const tx = obj(r['Transaction'] ?? r['FailedTransaction'], `transaction ${digest}`);
    const sender = (tx['transaction'] as { sender?: unknown } | null | undefined)?.sender;
    if (typeof sender !== 'string') throw new Error(`transaction ${digest}: sender unavailable`);
    const senderN = normalizeAddress(sender);
    const status = obj(tx['status'], `transaction ${digest}.status`);

    if (status['success'] !== true) {
      return { status: 'aborted', abortCode: abortIdentifier(status['error']), sender: senderN };
    }
    const raw = tx['events'];
    if (!Array.isArray(raw)) throw new Error(`transaction ${digest}: events unavailable`);
    const events: ChainEvent[] = [];
    for (const e of raw) {
      const ev = obj(e, `transaction ${digest}.events[]`);
      const t = typeof ev['eventType'] === 'string' ? splitEventType(ev['eventType']) : null;
      if (!t || t.pkg !== pkg || t.module !== MODULE) continue;
      const parsed = parseEvent(t.name, obj(ev['json'], `event ${t.name}.json`));
      if (parsed) events.push(parsed);
    }
    return { status: 'success', events, sender: senderN };
  }
}

/** Most specific stable identifier for a failed execution. */
function abortIdentifier(error: unknown): string {
  const e = (error ?? {}) as { $kind?: string; message?: string; MoveAbort?: { abortCode?: string; location?: { module?: string; functionName?: string; function?: number }; cleverError?: { constantName?: string } } };
  if (e.$kind === 'MoveAbort' && e.MoveAbort) {
    const m = e.MoveAbort;
    if (m.cleverError?.constantName) return m.cleverError.constantName;
    const fn = m.location?.functionName ?? (m.location?.function !== undefined ? `fn${m.location.function}` : '?');
    return `${m.location?.module ?? '?'}::${fn}#${m.abortCode ?? '?'}`;
  }
  return e.$kind ?? e.message ?? 'Unknown';
}

// Minimal structural type of the SuiGrpcClient.core surface we use.
interface GrpcCore {
  getObject(args: { objectId: string; include?: { json?: boolean } }): Promise<{ object?: { json?: Record<string, unknown> | null; owner?: unknown } }>;
  getTransaction(args: { digest: string; include?: { events?: boolean; transaction?: boolean } }): Promise<unknown>;
}
