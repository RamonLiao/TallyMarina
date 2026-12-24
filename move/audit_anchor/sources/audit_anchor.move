/// AuditAnchor — per-entity, append-only, tamper-evident hash chain for
/// enterprise accounting audit snapshots.
///
/// Design (architecture spec §4):
/// - `EntityAnchorChain` is a *shared* object of bounded size: it only ever
///   holds the latest link of the chain, never the history (history lives in
///   emitted events), plus a signer list (≤ 32 addresses) and open proposals
///   (≤ 3 per member). This bounds on-chain storage regardless of period count.
/// - Write authority comes only from the transaction sender being on the
///   chain's signer list (1b design §5.1, R1). There is no capability object.
///   In a sponsored transaction the sender is still the signer and the gas
///   payer is not the sender, so sponsoring a transaction gives a third party
///   no authority. Votes are counted per member (`member_ref`), not per
///   address, and each approval is bound to the member its address had when
///   it approved (R2). A member whose address another member proposes to
///   remove is recused from that proposal (R5).
/// - Every write is a proposal: changing the signer list or thresholds, and
///   anchoring a snapshot. A preparer proposes, other members approve, and the
///   approval that meets the threshold executes in the same transaction (R4).
///   The only path that appends to the hash chain is an anchor proposal that
///   met `anchor_threshold` (`settle` → `execute` → `anchor_snapshot`).
/// - Each anchor folds the previous link into a new sha2-256 link, making any
///   gap or tampering detectable by an auditor who re-computes the chain
///   off-chain. Journal-entry detail never touches the chain — only the
///   32-byte `manifest_hash` and `merkle_root` do, preserving privacy while
///   still enabling per-JE inclusion proofs against `merkle_root`.
module audit_anchor::audit_anchor;

use sui::event;
use sui::bcs;
use sui::clock::Clock;
use sui::vec_map::{Self, VecMap};
use std::hash;

/// Module version (PAT-VM-1). Bump on every incompatible package upgrade;
/// state-modifying functions reject objects whose `version` differs, so a
/// stale package version can never write mixed-version state after an upgrade.
const VERSION: u64 = 1;
/// Fixed length (bytes) of every hash field on the chain.
const HASH_LEN: u64 = 32;
/// Maximum length (bytes) of opaque off-chain identifiers carried on-chain.
const MAX_REF_LEN: u64 = 64;
/// Genesis link: 32 zero bytes.
const GENESIS_LINK: vector<u8> =
    x"0000000000000000000000000000000000000000000000000000000000000000";

/// R11: at most this many addresses on a chain's signer list.
const MAX_SIGNERS: u64 = 32;
/// R11: at most this many open proposals per member.
const MAX_OPEN_PER_MEMBER: u64 = 3;
/// R8: an unmet proposal dies this long after creation (7 days).
const PROPOSAL_TTL_MS: u64 = 604_800_000;
/// R6: a one-person removal waits this long after reaching its count (72 hours).
const REMOVAL_DELAY_MS: u64 = 259_200_000;
/// R12: lower bound of the admin threshold.
const MIN_ADMIN_THRESHOLD: u64 = 2;
/// R12: lower bound of the anchor threshold.
const MIN_ANCHOR_THRESHOLD: u64 = 1;
/// Defaults set by `create_chain`.
const DEFAULT_ADMIN_THRESHOLD: u64 = 2;
const DEFAULT_ANCHOR_THRESHOLD: u64 = 2;

/// `ProposalCancelled.reason` values.
const REASON_WITHDRAWN: u8 = 0;
const REASON_VETOED: u8 = 1;
const REASON_EXPIRED: u8 = 2;
const REASON_STALE: u8 = 3;

#[error]
const EBadHashLen: vector<u8> = b"manifest_hash / merkle_root must be exactly 32 bytes";
#[error]
const ERefTooLong: vector<u8> = b"entity_ref / period_id / member_ref exceeds 64 bytes";
#[error]
const ENotSigner: vector<u8> = b"sender is not on this chain's signer list";
#[error]
const EProposalNotFound: vector<u8> = b"no open proposal with this id";
#[error]
const EProposalExpired: vector<u8> = b"proposal has expired; prune it";
#[error]
const EProposalLive: vector<u8> = b"proposal is neither expired nor stale; it cannot be pruned";
#[error]
const EMemberAlreadyApproved: vector<u8> = b"this member has already approved the proposal";
#[error]
const ESubjectCannotApprove: vector<u8> = b"a member cannot approve another member's proposal to remove one of its addresses";
#[error]
const ELastSigner: vector<u8> = b"cannot remove the last address on the signer list";
#[error]
const ESignerExists: vector<u8> = b"address is already on the signer list";
#[error]
const ESignerNotFound: vector<u8> = b"address is not on the signer list";
#[error]
const ETooManySigners: vector<u8> = b"signer list is full (32 addresses)";
#[error]
const ETooManyOpenProposals: vector<u8> = b"this member already has 3 open proposals";
#[error]
const EAdminThresholdTooLow: vector<u8> = b"admin threshold must be at least 2";
#[error]
const EAnchorThresholdTooLow: vector<u8> = b"anchor threshold must be at least 1";
#[error]
const EThresholdTooHigh: vector<u8> = b"thresholds must be at most 32";
#[error]
const ENotProposer: vector<u8> = b"only the proposing member can withdraw a proposal";
#[error]
const ENotVetoable: vector<u8> = b"only a removal decided by a single eligible member can be vetoed";
#[error]
const ENotSubject: vector<u8> = b"only the member being removed can veto";
#[error]
const EVotesNotMet: vector<u8> = b"proposal does not have enough member approvals";
#[error]
const ENotMatured: vector<u8> = b"removal delay has not elapsed";
#[error]
const EStaleAnchor: vector<u8> = b"anchor base_seq does not equal chain.seq (another anchor came first); prune the proposal";
#[error]
const EWrongVersion: vector<u8> = b"chain.version does not match this package VERSION; run migrate first";
#[error]
const ENotOlderVersion: vector<u8> = b"chain.version is not older than this package VERSION; nothing to migrate";

/// Per-entity chain head. Shared; bounded size (R11).
public struct EntityAnchorChain has key {
    id: UID,
    /// PAT-VM-1: object version; writes assert `version == VERSION`.
    version: u64,
    /// Opaque off-chain entity id (≤ 64 bytes).
    entity_ref: vector<u8>,
    /// Latest chain link (32 bytes); genesis = [0u8; 32].
    latest_link: vector<u8>,
    /// Monotonic anchor counter; the canonical ordering for reconciliation.
    seq: u64,
    /// period_id of the most recent anchor (informational).
    last_period: vector<u8>,
    /// Signer address → member_ref (opaque, ≤ 64 bytes). One member may hold
    /// several addresses (R17). Never empty (R7), at most MAX_SIGNERS (R11).
    signers: VecMap<address, vector<u8>>,
    /// Distinct members needed to change the list or thresholds (R12, ≥ 2).
    admin_threshold: u64,
    /// Distinct members needed to anchor (R12, ≥ 1).
    anchor_threshold: u64,
    /// Open proposals by id. At most MAX_OPEN_PER_MEMBER per proposing member.
    proposals: VecMap<u64, Proposal>,
    /// Next proposal id; starts at 1, monotonic, never reused.
    next_proposal_id: u64,
    /// Bumped on every signer-list change (each add, each remove; not on
    /// threshold changes). A started removal delay is valid only while this
    /// still equals the value recorded when it started (R16, rev3).
    list_version: u64,
    /// Last anchor ("最近一次錨定", design §5.1/§5.2), written together with
    /// `seq` and `latest_link`, so the service can reconcile from the object
    /// alone. Proposal id of the last executed anchor; 0 = never anchored.
    last_anchor_proposal_id: u64,
    /// `manifest_hash` of the last anchor; empty if never anchored.
    last_anchor_manifest_hash: vector<u8>,
    /// Digest of the transaction that executed the last anchor; empty if never
    /// anchored.
    last_anchor_digest: vector<u8>,
}

/// What a proposal does once its count is met. A new action is one variant
/// here plus one arm in each `match (action)` below (the compiler lists them):
/// `threshold_for`, `removal_subject` (only removals recuse), `is_stale`
/// (only anchors go stale) and `execute`. Sui's compatible upgrade rejects
/// any new variant on a published enum, so a new action needs a fresh publish.
public enum Action has copy, drop, store {
    AddSigner { addr: address, member_ref: vector<u8> },
    RemoveSigner { addr: address },
    SetThresholds { admin: u64, anchor: u64 },
    /// Append a snapshot. `base_seq` is `chain.seq` when proposed; the anchor
    /// executes only while it still equals `chain.seq` (R10) and then
    /// becomes seq `base_seq + 1`.
    Anchor {
        manifest_hash: vector<u8>,
        merkle_root: vector<u8>,
        period_id: vector<u8>,
        base_seq: u64,
        supersedes_seq: u64,
    },
}

/// One approval: the approving address and its member_ref when it approved
/// (R2, rev4). Stored inside a `Proposal`.
public struct Approval has copy, drop, store {
    addr: address,
    member_ref: vector<u8>,
}

/// An open proposal. Stored inside the chain object.
public struct Proposal has drop, store {
    action: Action,
    proposer: address,
    /// Member of `proposer` when proposed: R9 (who may withdraw), the R11
    /// per-member cap and R5 (whether a removal is proposed by another
    /// member) are keyed on it. Kept even if `proposer` later leaves the list.
    proposer_member: vector<u8>,
    /// Approvals, proposer first, each with the approving address's member at
    /// that moment. Counted per member, and only while the address is still on
    /// the list under that same member (R2).
    approvals: vector<Approval>,
    created_at_ms: u64,
    /// R8: `created + TTL`; when a removal delay starts it becomes
    /// `delay start + REMOVAL_DELAY_MS + TTL`.
    expires_at_ms: u64,
    /// R6: when the one-person removal reached its count.
    delay_started_at_ms: Option<u64>,
    /// `chain.list_version` when the delay started; a mismatch restarts it.
    delay_list_version: u64,
}

/// Emitted on every successful anchor. The auditor/indexer's primary record.
/// F3: a period may be anchored multiple times (restatement); `seq` is the
/// true order and `supersedes_seq` points at the version this one replaces.
/// `preparer` is the proposing address as recorded on the proposal.
/// `approvers` are the addresses whose votes counted at execution (one per
/// member, still on the list under the member they approved as, R2), in
/// approval order; the preparer is first if that holds for it.
public struct SnapshotAnchored has copy, drop {
    chain_id: ID,
    seq: u64,
    period_id: vector<u8>,
    manifest_hash: vector<u8>,
    merkle_root: vector<u8>,
    link: vector<u8>,
    supersedes_seq: u64,
    proposal_id: u64,
    preparer: address,
    approvers: vector<address>,
}

/// Emitted on chain creation so indexers can discover chains and resolve
/// entity_ref → chain_id from the event stream alone (S3 fix: previously the
/// binding existed only in object state). The creator is the first signer (R13).
public struct ChainCreated has copy, drop {
    chain_id: ID,
    entity_ref: vector<u8>,
    creator: address,
    creator_member_ref: vector<u8>,
}

/// `expires_at_ms` is the undelayed expiry (created + 7 days). If the proposal
/// is a removal whose delay starts in this same transaction, the
/// `RemovalDelayStarted` emitted after it carries the expiry that applies.
public struct ProposalCreated has copy, drop {
    chain_id: ID,
    proposal_id: u64,
    action: Action,
    proposer: address,
    expires_at_ms: u64,
}

public struct ProposalApproved has copy, drop {
    chain_id: ID,
    proposal_id: u64,
    approver: address,
}

/// `reason`: 0 withdrawn, 1 vetoed, 2 expired and pruned, 3 stale anchor
/// (base_seq no longer equals chain.seq) and pruned.
public struct ProposalCancelled has copy, drop {
    chain_id: ID,
    proposal_id: u64,
    actor: address,
    reason: u8,
}

/// A one-person removal's 72-hour delay started, or restarted because the
/// signer list changed since it last started (R6, R16). Supersedes any earlier
/// expiry for this proposal, including `ProposalCreated.expires_at_ms`.
public struct RemovalDelayStarted has copy, drop {
    chain_id: ID,
    proposal_id: u64,
    started_at_ms: u64,
    executable_at_ms: u64,
    expires_at_ms: u64,
}

public struct SignerAdded has copy, drop {
    chain_id: ID,
    proposal_id: u64,
    addr: address,
    member_ref: vector<u8>,
}

public struct SignerRemoved has copy, drop {
    chain_id: ID,
    proposal_id: u64,
    addr: address,
    member_ref: vector<u8>,
}

public struct ThresholdsChanged has copy, drop {
    chain_id: ID,
    proposal_id: u64,
    old_admin: u64,
    old_anchor: u64,
    new_admin: u64,
    new_anchor: u64,
}

/// Emitted when a chain object is migrated to the current package VERSION.
public struct ChainMigrated has copy, drop {
    chain_id: ID,
    old_version: u64,
    new_version: u64,
}

/// Create a new per-entity chain and share it. The sender becomes the first
/// signer under `member_ref` (R13); thresholds start at their defaults.
/// Anyone may create a chain for any `entity_ref`; which chain belongs to
/// which company is recorded off-chain (design §5.2).
public fun create_chain(entity_ref: vector<u8>, member_ref: vector<u8>, ctx: &mut TxContext) {
    assert!(entity_ref.length() <= MAX_REF_LEN, ERefTooLong);
    assert!(member_ref.length() <= MAX_REF_LEN, ERefTooLong);

    let mut signers = vec_map::empty();
    signers.insert(ctx.sender(), member_ref);
    let chain = EntityAnchorChain {
        id: object::new(ctx),
        version: VERSION,
        entity_ref,
        latest_link: GENESIS_LINK,
        seq: 0,
        last_period: vector[],
        signers,
        admin_threshold: DEFAULT_ADMIN_THRESHOLD,
        anchor_threshold: DEFAULT_ANCHOR_THRESHOLD,
        proposals: vec_map::empty(),
        next_proposal_id: 1,
        list_version: 0,
        last_anchor_proposal_id: 0,
        last_anchor_manifest_hash: vector[],
        last_anchor_digest: vector[],
    };
    event::emit(ChainCreated {
        chain_id: object::id(&chain),
        entity_ref: chain.entity_ref,
        creator: ctx.sender(),
        creator_member_ref: member_ref,
    });
    transfer::share_object(chain);
}

/// Append one audit snapshot to the chain. Module-private: its only caller is
/// `execute` for an anchor proposal that met its count, so no publicly
/// callable path appends without the signer checks.
///
/// Rechecks at execution what `propose_anchor` checked: version gate, both
/// hashes 32 bytes and `period_id` ≤ 64 (`EBadHashLen` / `ERefTooLong`, F2),
/// and `base_seq == chain.seq` (`EStaleAnchor`, R10: the append-only guard
/// for the shared chain; the link folds in the head as it is now). `seq`
/// overflow aborts by default (F5). Records the last anchor (proposal id,
/// manifest hash, executing transaction digest) in the same write as
/// `seq` / `latest_link`.
fun anchor_snapshot(
    chain: &mut EntityAnchorChain,
    manifest_hash: vector<u8>,
    merkle_root: vector<u8>,
    period_id: vector<u8>,
    base_seq: u64,
    supersedes_seq: u64,
    proposal_id: u64,
    preparer: address,
    approvers: vector<address>,
    digest: vector<u8>,
) {
    // PAT-VM-1: refuse writes from a package whose VERSION doesn't match the object.
    assert!(chain.version == VERSION, EWrongVersion);

    // F2: fixed-length assertions guard against storage-bloat / malformed data.
    assert!(manifest_hash.length() == HASH_LEN, EBadHashLen);
    assert!(merkle_root.length() == HASH_LEN, EBadHashLen);
    assert!(period_id.length() <= MAX_REF_LEN, ERefTooLong);

    // R10 / append-only: the proposal must still sit on the current head.
    assert!(base_seq == chain.seq, EStaleAnchor);

    // F5: default checked arithmetic — overflow aborts.
    let seq = chain.seq + 1;

    // link = sha2_256(prev_link || manifest_hash || merkle_root || period_id || bcs(seq))
    let mut preimage = chain.latest_link;
    preimage.append(manifest_hash);
    preimage.append(merkle_root);
    preimage.append(period_id);
    preimage.append(bcs::to_bytes(&seq));
    let link = hash::sha2_256(preimage);

    chain.latest_link = link;
    chain.seq = seq;
    chain.last_period = period_id;
    chain.last_anchor_proposal_id = proposal_id;
    chain.last_anchor_manifest_hash = manifest_hash;
    chain.last_anchor_digest = digest;

    event::emit(SnapshotAnchored {
        chain_id: object::id(chain),
        seq,
        period_id,
        manifest_hash,
        merkle_root,
        link,
        supersedes_seq,
        proposal_id,
        preparer,
        approvers,
    });
}

// === Signer governance (1b design §5.1, R1–R17) ===
//
// Every approval and every execution decides in this fixed order, always
// against the list and thresholds as they are now (R16):
//   (a) sender is on the list (R1)
//   (b) proposal exists, has not expired (R8) and, for an anchor, its
//       base_seq still equals chain.seq (R10)
//   (c) eligible members = distinct members on the list, minus the member
//       whose address a removal targets when another member proposed it (R5)
//   (d) votes needed = min(threshold, eligible count) (R3); a removal that
//       recused someone and leaves one eligible member is delayed (R6)
//   (e) votes = distinct eligible members with an approval from an address
//       still on the list under the member it approved as (R2)
//   (f) met: a delayed removal starts its delay if not started and stops;
//       anything else executes now and the proposal is removed (R4)

/// Propose adding `addr` under `member_ref`. A member's second credential is
/// added the same way, with the same `member_ref` (R17).
public fun propose_add_signer(
    chain: &mut EntityAnchorChain,
    addr: address,
    member_ref: vector<u8>,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let member = authorize(chain, ctx);
    assert!(member_ref.length() <= MAX_REF_LEN, ERefTooLong);
    assert!(!chain.signers.contains(&addr), ESignerExists);
    assert!(chain.signers.length() < MAX_SIGNERS, ETooManySigners);
    open_proposal(chain, member, Action::AddSigner { addr, member_ref }, clock, ctx);
}

/// Propose removing `addr`. If `addr` belongs to another member, that member
/// is recused, whether or not it is their last address; removing one of your
/// own addresses follows the general rule (R5). The list never becomes empty
/// (R7, checked on execution).
public fun propose_remove_signer(
    chain: &mut EntityAnchorChain,
    addr: address,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let member = authorize(chain, ctx);
    assert!(chain.signers.contains(&addr), ESignerNotFound);
    open_proposal(chain, member, Action::RemoveSigner { addr }, clock, ctx);
}

/// Propose new thresholds (R12): admin ≥ 2, anchor ≥ 1, both ≤ 32. They may
/// exceed the current member count; R3 caps what is actually needed.
public fun propose_set_thresholds(
    chain: &mut EntityAnchorChain,
    admin: u64,
    anchor: u64,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let member = authorize(chain, ctx);
    assert!(admin >= MIN_ADMIN_THRESHOLD, EAdminThresholdTooLow);
    assert!(anchor >= MIN_ANCHOR_THRESHOLD, EAnchorThresholdTooLow);
    assert!(admin <= MAX_SIGNERS, EThresholdTooHigh);
    assert!(anchor <= MAX_SIGNERS, EThresholdTooHigh);
    open_proposal(chain, member, Action::SetThresholds { admin, anchor }, clock, ctx);
}

/// Propose anchoring a snapshot; the sender is its preparer. `base_seq` must
/// be `chain.seq` now; after execution `seq` is `base_seq + 1`. Needs
/// min(`anchor_threshold`, distinct members) member votes, recomputed at
/// every approval (R3, R16); no recusal, no delay, no veto. Inputs are
/// validated here and again at execution. `supersedes_seq` is informational
/// (F3) and not checked.
public fun propose_anchor(
    chain: &mut EntityAnchorChain,
    manifest_hash: vector<u8>,
    merkle_root: vector<u8>,
    period_id: vector<u8>,
    base_seq: u64,
    supersedes_seq: u64,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let member = authorize(chain, ctx);
    assert!(manifest_hash.length() == HASH_LEN, EBadHashLen);
    assert!(merkle_root.length() == HASH_LEN, EBadHashLen);
    assert!(period_id.length() <= MAX_REF_LEN, ERefTooLong);
    assert!(base_seq == chain.seq, EStaleAnchor);
    let action = Action::Anchor { manifest_hash, merkle_root, period_id, base_seq, supersedes_seq };
    open_proposal(chain, member, action, clock, ctx);
}

/// Approve an open proposal. The approval that meets the count executes the
/// action in this transaction (R4), unless it is a delayed removal (R6).
public fun approve(
    chain: &mut EntityAnchorChain,
    proposal_id: u64,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let member = authorize(chain, ctx);
    let now = clock.timestamp_ms();
    assert_live(chain, proposal_id, now);
    let p = chain.proposals.get(&proposal_id);
    let (eligible, _) = eligibility(chain, p);
    assert!(eligible.contains(&member), ESubjectCannotApprove);
    assert!(!has_member_approved(chain, &p.approvals, &member), EMemberAlreadyApproved);

    let approval = Approval { addr: ctx.sender(), member_ref: member };
    chain.proposals.get_mut(&proposal_id).approvals.push_back(approval);
    event::emit(ProposalApproved {
        chain_id: object::id(chain),
        proposal_id,
        approver: ctx.sender(),
    });
    settle(chain, proposal_id, now, false, ctx);
}

/// The proposing member (from any of its addresses) withdraws its proposal (R9).
public fun withdraw(chain: &mut EntityAnchorChain, proposal_id: u64, ctx: &mut TxContext) {
    let member = authorize(chain, ctx);
    assert!(chain.proposals.contains(&proposal_id), EProposalNotFound);
    assert!(chain.proposals.get(&proposal_id).proposer_member == member, ENotProposer);
    cancel(chain, proposal_id, ctx.sender(), REASON_WITHDRAWN);
}

/// The member being removed cancels a removal that, against the current
/// list, is a one-person decision (R6, R16). Allowed at any time before it
/// executes.
public fun veto(chain: &mut EntityAnchorChain, proposal_id: u64, ctx: &mut TxContext) {
    let member = authorize(chain, ctx);
    assert!(chain.proposals.contains(&proposal_id), EProposalNotFound);
    let (eligible, subject) = eligibility(chain, chain.proposals.get(&proposal_id));
    assert!(subject.is_some() && eligible.length() == 1, ENotVetoable);
    assert!(subject.borrow() == &member, ENotSubject);
    cancel(chain, proposal_id, ctx.sender(), REASON_VETOED);
}

/// Any signer executes a proposal whose count is met against the current
/// list; a delayed removal additionally needs its 72 hours elapsed (R6).
/// If the recount finds the removal still needs a delay that has not
/// started, this starts it and executes nothing (R16).
public fun execute_matured(
    chain: &mut EntityAnchorChain,
    proposal_id: u64,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let _ = authorize(chain, ctx);
    let now = clock.timestamp_ms();
    assert_live(chain, proposal_id, now);
    settle(chain, proposal_id, now, true, ctx);
}

/// Anyone clears an expired proposal (R8) or a stale anchor proposal (R10);
/// it only frees space. An expired proposal is reported as expired even if it
/// is also stale.
public fun prune(chain: &mut EntityAnchorChain, proposal_id: u64, clock: &Clock, ctx: &TxContext) {
    assert!(chain.version == VERSION, EWrongVersion);
    assert!(chain.proposals.contains(&proposal_id), EProposalNotFound);
    let p = chain.proposals.get(&proposal_id);
    let expired = clock.timestamp_ms() >= p.expires_at_ms;
    let stale = is_stale(chain, &p.action);
    assert!(expired || stale, EProposalLive);
    cancel(chain, proposal_id, ctx.sender(), if (expired) REASON_EXPIRED else REASON_STALE);
}

/// PAT-VM-1 gate plus R1; returns the sender's member_ref.
fun authorize(chain: &EntityAnchorChain, ctx: &TxContext): vector<u8> {
    assert!(chain.version == VERSION, EWrongVersion);
    assert!(chain.signers.contains(&ctx.sender()), ENotSigner);
    *chain.signers.get(&ctx.sender())
}

/// (b): exists, not expired (R8), not a stale anchor (R10).
fun assert_live(chain: &EntityAnchorChain, proposal_id: u64, now: u64) {
    assert!(chain.proposals.contains(&proposal_id), EProposalNotFound);
    let p = chain.proposals.get(&proposal_id);
    assert!(now < p.expires_at_ms, EProposalExpired);
    assert!(!is_stale(chain, &p.action), EStaleAnchor);
}

/// R10: an anchor proposal is void once `chain.seq` moved past its base.
fun is_stale(chain: &EntityAnchorChain, action: &Action): bool {
    match (action) {
        Action::Anchor { base_seq, .. } => *base_seq != chain.seq,
        Action::AddSigner { .. } | Action::RemoveSigner { .. } | Action::SetThresholds { .. } =>
            false,
    }
}

fun open_proposal(
    chain: &mut EntityAnchorChain,
    member: vector<u8>,
    action: Action,
    clock: &Clock,
    ctx: &TxContext,
) {
    assert!(open_count_of(chain, &member) < MAX_OPEN_PER_MEMBER, ETooManyOpenProposals);
    let now = clock.timestamp_ms();
    let proposal_id = chain.next_proposal_id;
    chain.next_proposal_id = proposal_id + 1;
    let expires_at_ms = now + PROPOSAL_TTL_MS;
    chain.proposals.insert(proposal_id, Proposal {
        action,
        proposer: ctx.sender(),
        proposer_member: member,
        approvals: vector[Approval { addr: ctx.sender(), member_ref: member }],
        created_at_ms: now,
        expires_at_ms,
        delay_started_at_ms: option::none(),
        delay_list_version: 0,
    });
    event::emit(ProposalCreated {
        chain_id: object::id(chain),
        proposal_id,
        action,
        proposer: ctx.sender(),
        expires_at_ms,
    });
    settle(chain, proposal_id, now, false, ctx);
}

/// Steps (c)–(f). `executing` is set by `execute_matured`. There, a count
/// that is not met aborts (`EVotesNotMet`), and a started delay that has not
/// elapsed aborts (`ENotMatured`). A delayed removal whose delay has not
/// started, or whose start is void because the signer list changed since
/// (R16, rev3), has its delay (re)started from `now` and the call returns
/// without executing, on every entry point including `execute_matured`.
/// Only removals have a subject, so only removals can be delayed; an anchor
/// never enters the delay branch.
fun settle(
    chain: &mut EntityAnchorChain,
    proposal_id: u64,
    now: u64,
    executing: bool,
    ctx: &TxContext,
) {
    let p = chain.proposals.get(&proposal_id);
    let (eligible, subject) = eligibility(chain, p);
    let needed = threshold_for(chain, &p.action).min(eligible.length());
    let delayed = subject.is_some() && eligible.length() == 1;
    let votes = count_votes(chain, &p.approvals, &eligible);
    if (votes < needed) {
        assert!(!executing, EVotesNotMet);
        return
    };
    if (delayed) {
        let list_version = chain.list_version;
        let chain_id = object::id(chain);
        let p = chain.proposals.get_mut(&proposal_id);
        let start_valid =
            p.delay_started_at_ms.is_some() && p.delay_list_version == list_version;
        if (!start_valid) {
            let executable_at_ms = now + REMOVAL_DELAY_MS;
            let expires_at_ms = executable_at_ms + PROPOSAL_TTL_MS;
            p.delay_started_at_ms = option::some(now);
            p.delay_list_version = list_version;
            p.expires_at_ms = expires_at_ms;
            event::emit(RemovalDelayStarted {
                chain_id,
                proposal_id,
                started_at_ms: now,
                executable_at_ms,
                expires_at_ms,
            });
            return
        };
        if (!executing) return;
        assert!(now >= *p.delay_started_at_ms.borrow() + REMOVAL_DELAY_MS, ENotMatured);
    };
    execute(chain, proposal_id, ctx);
}

/// Remove the proposal and apply its action. List invariants and anchor
/// inputs are rechecked here because other proposals may have changed the
/// chain since proposing.
fun execute(chain: &mut EntityAnchorChain, proposal_id: u64, ctx: &TxContext) {
    let (_, p) = chain.proposals.remove(&proposal_id);
    let chain_id = object::id(chain);
    match (p.action) {
        Action::AddSigner { addr, member_ref } => {
            assert!(!chain.signers.contains(&addr), ESignerExists);
            assert!(chain.signers.length() < MAX_SIGNERS, ETooManySigners);
            chain.signers.insert(addr, member_ref);
            chain.list_version = chain.list_version + 1;
            event::emit(SignerAdded { chain_id, proposal_id, addr, member_ref });
        },
        Action::RemoveSigner { addr } => {
            assert!(chain.signers.contains(&addr), ESignerNotFound);
            assert!(chain.signers.length() > 1, ELastSigner);
            let (_, member_ref) = chain.signers.remove(&addr);
            chain.list_version = chain.list_version + 1;
            event::emit(SignerRemoved { chain_id, proposal_id, addr, member_ref });
        },
        Action::SetThresholds { admin, anchor } => {
            let old_admin = chain.admin_threshold;
            let old_anchor = chain.anchor_threshold;
            chain.admin_threshold = admin;
            chain.anchor_threshold = anchor;
            event::emit(ThresholdsChanged {
                chain_id,
                proposal_id,
                old_admin,
                old_anchor,
                new_admin: admin,
                new_anchor: anchor,
            });
        },
        Action::Anchor { manifest_hash, merkle_root, period_id, base_seq, supersedes_seq } => {
            let (eligible, _) = eligibility(chain, &p);
            let approvers = counted_approvers(chain, &p.approvals, &eligible);
            anchor_snapshot(
                chain,
                manifest_hash,
                merkle_root,
                period_id,
                base_seq,
                supersedes_seq,
                proposal_id,
                p.proposer,
                approvers,
                *ctx.digest(),
            );
        },
    }
}

fun cancel(chain: &mut EntityAnchorChain, proposal_id: u64, actor: address, reason: u8) {
    let (_, _) = chain.proposals.remove(&proposal_id);
    event::emit(ProposalCancelled {
        chain_id: object::id(chain),
        proposal_id,
        actor,
        reason,
    });
}

/// The threshold an action is counted against.
fun threshold_for(chain: &EntityAnchorChain, action: &Action): u64 {
    match (action) {
        Action::AddSigner { .. } | Action::RemoveSigner { .. } | Action::SetThresholds { .. } =>
            chain.admin_threshold,
        Action::Anchor { .. } => chain.anchor_threshold,
    }
}

/// (c) R5: the distinct members entitled to decide `p` now, and the recused
/// member, if any. Both loops are bounded by MAX_SIGNERS.
fun eligibility(chain: &EntityAnchorChain, p: &Proposal): (vector<vector<u8>>, Option<vector<u8>>) {
    let subject = removal_subject(chain, p);
    let mut eligible = vector[];
    chain.signers.length().do!(|i| {
        let (_, m) = chain.signers.get_entry_by_idx(i);
        if (!eligible.contains(m) && subject != option::some(*m)) eligible.push_back(*m);
    });
    (eligible, subject)
}

/// R5 (rev4): a removal proposed by another member recuses the member the
/// target address belongs to now, whether or not it is their last address.
/// A member removing one of its own addresses is not recused. "Another
/// member" is judged by `proposer_member`, recorded when proposed.
fun removal_subject(chain: &EntityAnchorChain, p: &Proposal): Option<vector<u8>> {
    match (&p.action) {
        Action::RemoveSigner { addr } => {
            if (!chain.signers.contains(addr)) return option::none();
            let target = chain.signers.get(addr);
            if (target != &p.proposer_member) option::some(*target) else option::none()
        },
        Action::AddSigner { .. } | Action::SetThresholds { .. } | Action::Anchor { .. } =>
            option::none(),
    }
}

/// (e) R2: distinct eligible members with a valid approval.
fun count_votes(
    chain: &EntityAnchorChain,
    approvals: &vector<Approval>,
    eligible: &vector<vector<u8>>,
): u64 {
    counted_approvers(chain, approvals, eligible).length()
}

/// The approving addresses whose votes count, in approval order: approval
/// valid (R2), member eligible, first counted address per member only. The
/// vote count and `SnapshotAnchored.approvers` both come from here.
fun counted_approvers(
    chain: &EntityAnchorChain,
    approvals: &vector<Approval>,
    eligible: &vector<vector<u8>>,
): vector<address> {
    let mut voted = vector[];
    let mut counted = vector[];
    approvals.do_ref!(|a| {
        if (is_valid_approval(chain, a)) {
            if (eligible.contains(&a.member_ref) && !voted.contains(&a.member_ref)) {
                voted.push_back(a.member_ref);
                counted.push_back(a.addr);
            }
        }
    });
    counted
}

/// R2 (rev4): an approval counts only while its address is on the list under
/// the member it approved as. An address removed and re-added under another
/// member brings no old approvals; re-added under the same member, it does.
fun is_valid_approval(chain: &EntityAnchorChain, a: &Approval): bool {
    chain.signers.contains(&a.addr) && chain.signers.get(&a.addr) == &a.member_ref
}

/// R2: whether `member` already has a valid approval.
fun has_member_approved(
    chain: &EntityAnchorChain,
    approvals: &vector<Approval>,
    member: &vector<u8>,
): bool {
    approvals.any!(|a| is_valid_approval(chain, a) && &a.member_ref == member)
}

fun open_count_of(chain: &EntityAnchorChain, member: &vector<u8>): u64 {
    let mut n = 0;
    chain.proposals.length().do!(|i| {
        let (_, p) = chain.proposals.get_entry_by_idx(i);
        if (&p.proposer_member == member) n = n + 1;
    });
    n
}

/// PAT-VM-1: migrate a chain object created by an older package version to the
/// current VERSION. Any signer may call it (R14); it only lifts the version.
public fun migrate(chain: &mut EntityAnchorChain, ctx: &mut TxContext) {
    assert!(chain.signers.contains(&ctx.sender()), ENotSigner);
    assert!(chain.version < VERSION, ENotOlderVersion);

    let old_version = chain.version;
    chain.version = VERSION;

    event::emit(ChainMigrated {
        chain_id: object::id(chain),
        old_version,
        new_version: VERSION,
    });
}

// === Read-only accessors (for tests / off-chain) ===

public fun version(chain: &EntityAnchorChain): u64 { chain.version }
public fun latest_link(chain: &EntityAnchorChain): vector<u8> { chain.latest_link }
public fun seq(chain: &EntityAnchorChain): u64 { chain.seq }
public fun entity_ref(chain: &EntityAnchorChain): vector<u8> { chain.entity_ref }
public fun genesis_link(): vector<u8> { GENESIS_LINK }
public fun is_signer(chain: &EntityAnchorChain, addr: address): bool { chain.signers.contains(&addr) }
public fun member_ref_of(chain: &EntityAnchorChain, addr: address): vector<u8> {
    assert!(chain.signers.contains(&addr), ESignerNotFound);
    *chain.signers.get(&addr)
}
public fun signer_count(chain: &EntityAnchorChain): u64 { chain.signers.length() }
public fun admin_threshold(chain: &EntityAnchorChain): u64 { chain.admin_threshold }
public fun anchor_threshold(chain: &EntityAnchorChain): u64 { chain.anchor_threshold }
public fun has_proposal(chain: &EntityAnchorChain, proposal_id: u64): bool {
    chain.proposals.contains(&proposal_id)
}
public fun open_proposal_count(chain: &EntityAnchorChain): u64 { chain.proposals.length() }
/// Proposal id of the last executed anchor; 0 = never anchored.
public fun last_anchor_proposal_id(chain: &EntityAnchorChain): u64 { chain.last_anchor_proposal_id }
/// `manifest_hash` of the last anchor; empty if never anchored.
public fun last_anchor_manifest_hash(chain: &EntityAnchorChain): vector<u8> {
    chain.last_anchor_manifest_hash
}
/// Digest of the transaction that executed the last anchor; empty if never anchored.
public fun last_anchor_digest(chain: &EntityAnchorChain): vector<u8> { chain.last_anchor_digest }

// === Tests ===
// Kept in-module so #[expected_failure] can reference private error
// constants and tests can read struct internals directly. Governance tests
// live in tests/governance_tests.move and use the `*_for_test` helpers below.

#[test_only]
use sui::test_scenario as ts;

#[test_only]
const ADMIN: address = @0xA;
#[test_only]
const ADMIN_REF: vector<u8> = b"member-admin";

#[test_only]
public fun next_proposal_id_for_test(chain: &EntityAnchorChain): u64 { chain.next_proposal_id }

#[test_only]
public fun chain_created_for_test(
    chain_id: ID,
    entity_ref: vector<u8>,
    creator: address,
    creator_member_ref: vector<u8>,
): ChainCreated {
    ChainCreated { chain_id, entity_ref, creator, creator_member_ref }
}

#[test_only]
public fun proposal_created_add_for_test(
    chain_id: ID,
    proposal_id: u64,
    addr: address,
    member_ref: vector<u8>,
    proposer: address,
    expires_at_ms: u64,
): ProposalCreated {
    ProposalCreated {
        chain_id,
        proposal_id,
        action: Action::AddSigner { addr, member_ref },
        proposer,
        expires_at_ms,
    }
}

#[test_only]
public fun removal_delay_started_for_test(
    chain_id: ID,
    proposal_id: u64,
    started_at_ms: u64,
    executable_at_ms: u64,
    expires_at_ms: u64,
): RemovalDelayStarted {
    RemovalDelayStarted { chain_id, proposal_id, started_at_ms, executable_at_ms, expires_at_ms }
}

#[test_only]
public fun signer_added_for_test(
    chain_id: ID,
    proposal_id: u64,
    addr: address,
    member_ref: vector<u8>,
): SignerAdded {
    SignerAdded { chain_id, proposal_id, addr, member_ref }
}

#[test_only]
public fun proposal_cancelled_for_test(
    chain_id: ID,
    proposal_id: u64,
    actor: address,
    reason: u8,
): ProposalCancelled {
    ProposalCancelled { chain_id, proposal_id, actor, reason }
}

#[test_only]
public fun thresholds_changed_for_test(
    chain_id: ID,
    proposal_id: u64,
    old_admin: u64,
    old_anchor: u64,
    new_admin: u64,
    new_anchor: u64,
): ThresholdsChanged {
    ThresholdsChanged { chain_id, proposal_id, old_admin, old_anchor, new_admin, new_anchor }
}

#[test_only]
public fun reason_withdrawn_for_test(): u8 { REASON_WITHDRAWN }
#[test_only]
public fun reason_vetoed_for_test(): u8 { REASON_VETOED }
#[test_only]
public fun reason_expired_for_test(): u8 { REASON_EXPIRED }
#[test_only]
public fun reason_stale_for_test(): u8 { REASON_STALE }

#[test_only]
public fun snapshot_anchored_for_test(
    chain_id: ID,
    seq: u64,
    period_id: vector<u8>,
    manifest_hash: vector<u8>,
    merkle_root: vector<u8>,
    link: vector<u8>,
    supersedes_seq: u64,
    proposal_id: u64,
    preparer: address,
    approvers: vector<address>,
): SnapshotAnchored {
    SnapshotAnchored {
        chain_id,
        seq,
        period_id,
        manifest_hash,
        merkle_root,
        link,
        supersedes_seq,
        proposal_id,
        preparer,
        approvers,
    }
}

#[test_only]
/// Calls the private executor directly, as a stand-in proposal #1 by ADMIN,
/// so the inline tests below exercise the hash chain and the executor's own
/// rechecks (which no public path can reach, since proposing and approving
/// check the same inputs first).
fun append_for_test(
    chain: &mut EntityAnchorChain,
    manifest_hash: vector<u8>,
    merkle_root: vector<u8>,
    period_id: vector<u8>,
    base_seq: u64,
    supersedes_seq: u64,
) {
    anchor_snapshot(
        chain, manifest_hash, merkle_root, period_id, base_seq, supersedes_seq,
        1, ADMIN, vector[ADMIN], vector[],
    );
}

#[test_only]
/// A valid 32-byte hash with the low byte set to `tag` (so callers can make
/// distinct-but-valid hashes).
fun h32(tag: u8): vector<u8> {
    let mut v = x"0000000000000000000000000000000000000000000000000000000000000000";
    *(&mut v[31]) = tag;
    v
}

#[test_only]
/// Simulate an object created by an older package version (create_chain always
/// stamps the current VERSION, so tests need a back-door to age an object).
public fun set_version_for_test(chain: &mut EntityAnchorChain, v: u64) {
    chain.version = v;
}

#[test]
fun test_happy_path_chains_links() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());

    sc.next_tx(ADMIN);
    let mut chain = sc.take_shared<EntityAnchorChain>();

    assert!(seq(&chain) == 0, 0);
    assert!(latest_link(&chain) == genesis_link(), 1);

    // First anchor off the genesis link.
    append_for_test(&mut chain, h32(1), h32(2), b"2026-Q1", 0, 0);
    assert!(seq(&chain) == 1, 2);
    let link1 = latest_link(&chain);
    assert!(link1 != genesis_link(), 3);

    // Second anchor must echo the *new* head; links must differ.
    append_for_test(&mut chain, h32(3), h32(4), b"2026-Q2", 1, 1);
    assert!(seq(&chain) == 2, 4);
    assert!(latest_link(&chain) != link1, 5);

    ts::return_shared(chain);
    sc.end();
}

#[test, expected_failure(abort_code = EStaleAnchor)]
/// The executor's own R10 recheck: an anchor whose base_seq is not the current
/// seq never appends (gap / tamper attempt).
fun test_append_only_rejects_stale_base_seq() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    sc.next_tx(ADMIN);
    let mut chain = sc.take_shared<EntityAnchorChain>();

    // base_seq 1 while seq is 0 → abort.
    append_for_test(&mut chain, h32(1), h32(2), b"2026-Q1", 1, 0);

    ts::return_shared(chain);
    sc.end();
}

#[test, expected_failure(abort_code = EBadHashLen)]
fun test_f2_rejects_short_manifest_hash() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    sc.next_tx(ADMIN);
    let mut chain = sc.take_shared<EntityAnchorChain>();

    // 4-byte manifest_hash → F2 abort.
    append_for_test(&mut chain, x"deadbeef", h32(2), b"2026-Q1", 0, 0);

    ts::return_shared(chain);
    sc.end();
}

#[test, expected_failure(abort_code = EBadHashLen)]
fun test_f2_rejects_short_merkle_root() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    sc.next_tx(ADMIN);
    let mut chain = sc.take_shared<EntityAnchorChain>();

    // 4-byte merkle_root → F2 abort.
    append_for_test(&mut chain, h32(1), x"deadbeef", b"2026-Q1", 0, 0);

    ts::return_shared(chain);
    sc.end();
}

#[test, expected_failure(abort_code = ERefTooLong)]
fun test_f2_rejects_overlong_period_id() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    sc.next_tx(ADMIN);
    let mut chain = sc.take_shared<EntityAnchorChain>();

    // 65-byte period_id (> MAX_REF_LEN) → abort.
    let mut period = vector[];
    65u64.do!(|_| period.push_back(7u8));
    append_for_test(&mut chain, h32(1), h32(2), period, 0, 0);

    ts::return_shared(chain);
    sc.end();
}

#[test]
/// Known-answer test (TST-CV-1): pins the exact preimage layout
/// prev_link || manifest_hash || merkle_root || period_id || bcs(seq).
/// Expected digest computed independently (python hashlib) for
/// prev=32x00, manifest=h32(1), merkle=h32(2), period="2026-Q1", seq=1.
/// Any reordering or dropped component of the preimage fails this test —
/// the `link != prev` assertions elsewhere cannot catch that.
fun test_known_answer_link_derivation() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    sc.next_tx(ADMIN);
    let mut chain = sc.take_shared<EntityAnchorChain>();

    append_for_test(&mut chain, h32(1), h32(2), b"2026-Q1", 0, 0);
    let expected = x"613b233b56499430f4871741504ec4a8a7b2a378609f1481041ff62d02451725";
    assert!(latest_link(&chain) == expected, 0);

    ts::return_shared(chain);
    sc.end();
}

#[test, expected_failure(abort_code = EWrongVersion)]
/// PAT-VM-1: a chain stamped with an older version must reject writes until migrated.
fun test_version_gate_rejects_old_object() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    sc.next_tx(ADMIN);
    let mut chain = sc.take_shared<EntityAnchorChain>();

    set_version_for_test(&mut chain, 0);
    append_for_test(&mut chain, h32(1), h32(2), b"2026-Q1", 0, 0);

    ts::return_shared(chain);
    sc.end();
}

#[test]
/// PAT-VM-1: migrate lifts an old object to VERSION, after which writes
/// succeed: a sole signer's anchor proposal executes in the same transaction.
fun test_migrate_then_anchor_succeeds() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    let clock = sui::clock::create_for_testing(sc.ctx());
    sc.next_tx(ADMIN);
    let mut chain = sc.take_shared<EntityAnchorChain>();

    set_version_for_test(&mut chain, 0);
    migrate(&mut chain, sc.ctx());
    assert!(version(&chain) == 1, 0);
    propose_anchor(&mut chain, h32(1), h32(2), b"2026-Q1", 0, 0, &clock, sc.ctx());
    assert!(seq(&chain) == 1, 1);

    ts::return_shared(chain);
    // ChainMigrated + ProposalCreated + SnapshotAnchored in this tx.
    let effects = sc.next_tx(ADMIN);
    assert!(ts::num_user_events(&effects) == 3, 2);
    clock.destroy_for_testing();
    sc.end();
}

#[test, expected_failure(abort_code = ENotOlderVersion)]
/// migrate on a current-version chain is a no-op refused loudly.
fun test_migrate_rejects_current_version() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    sc.next_tx(ADMIN);
    let mut chain = sc.take_shared<EntityAnchorChain>();

    migrate(&mut chain, sc.ctx());

    ts::return_shared(chain);
    sc.end();
}

#[test]
/// S3: create_chain emits ChainCreated so indexers can discover chains from
/// the event stream alone (previously the binding lived only in object state).
fun test_create_chain_emits_event() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    let effects = sc.next_tx(ADMIN);
    assert!(ts::num_user_events(&effects) == 1, 0);
    sc.end();
}

// === Monkey / boundary tests ===

#[test]
/// Stress: 100 chained anchors. seq stays monotonic and every link is fresh.
fun test_monkey_100_anchors_chain() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    sc.next_tx(ADMIN);
    let mut chain = ts::take_shared<EntityAnchorChain>(&sc);

    let mut prev = genesis_link();
    let mut i = 0u8;
    100u64.do!(|_| {
        let base_seq = seq(&chain);
        append_for_test(&mut chain, h32(i), h32(i), b"P", base_seq, 0);
        let now = latest_link(&chain);
        assert!(now != prev, 100); // collision/no-op would be a tamper hole
        prev = now;
        i = i + 1;
    });
    assert!(seq(&chain) == 100, 101);

    ts::return_shared(chain);
    sc.end();
}

#[test]
/// Boundary: period_id of exactly MAX_REF_LEN (64) bytes is accepted; F3
/// restatement — the same period anchored twice with supersedes_seq set.
fun test_boundary_max_period_and_restatement() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    sc.next_tx(ADMIN);
    let mut chain = ts::take_shared<EntityAnchorChain>(&sc);

    let mut period = vector[];
    64u64.do!(|_| period.push_back(7u8)); // exactly at the limit → ok
    append_for_test(&mut chain, h32(1), h32(2), period, 0, 0);
    assert!(seq(&chain) == 1, 0);

    // Restate the same period (F3): seq advances to 2, supersedes_seq = 1.
    append_for_test(&mut chain, h32(3), h32(4), period, 1, 1);
    assert!(seq(&chain) == 2, 1);

    ts::return_shared(chain);
    sc.end();
}

// === Red-team tests (implementation layer) ===
// Supplement the F1–F5 design tests above with attack vectors that were not
// previously exercised. See move-notes.md red-team section for the threat model.

#[test, expected_failure(abort_code = EStaleAnchor)]
/// Ordering/race: two writers each read the same seq 0, then writer-A commits
/// first (seq → 1). Writer-B, still holding the now-stale base_seq 0, must
/// abort. This proves the append-only `base_seq == seq` check is the
/// concurrency guard for the shared chain — Sui consensus serializes the two
/// shared-object writes, and the second one can no longer match the head.
/// (The public path is `anchor_proposal_tests::competing_anchor_proposals_first_wins`.)
fun test_red_concurrent_writer_loses_on_stale_base_seq() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    sc.next_tx(ADMIN);
    let mut chain = sc.take_shared<EntityAnchorChain>();

    // Both writers observed the genesis head.
    let seq_seen_by_both = seq(&chain);

    // Writer-A commits first; head advances.
    append_for_test(&mut chain, h32(1), h32(2), b"P", seq_seen_by_both, 0);

    // Writer-B replays its stale view of the head → EStaleAnchor.
    append_for_test(&mut chain, h32(3), h32(4), b"P", seq_seen_by_both, 0);

    ts::return_shared(chain);
    sc.end();
}

#[test]
/// Input fuzz: `supersedes_seq` is purely informational — it is emitted, never
/// read by on-chain logic. Confirm an arbitrary MAX_U64 value is accepted and
/// does not corrupt `seq` or the link chain. Also confirms equal manifest/merkle
/// hashes and all-zero (non-genesis) hashes are accepted: validity is length,
/// not content. Off-chain consumers MUST treat supersedes_seq as untrusted.
fun test_red_supersedes_seq_is_inert_metadata() {
    let mut sc = ts::begin(ADMIN);
    create_chain(b"entity-1", ADMIN_REF, sc.ctx());
    sc.next_tx(ADMIN);
    let mut chain = sc.take_shared<EntityAnchorChain>();

    // Garbage supersedes_seq pointing past any real seq; identical hashes.
    let max_u64 = 18446744073709551615u64;
    append_for_test(&mut chain, h32(5), h32(5), b"P", 0, max_u64);
    assert!(seq(&chain) == 1, 0); // seq driven by chain state, not by the arg

    // All-zero hashes (= genesis_link bytes) are valid input; only length matters.
    let link1 = latest_link(&chain);
    append_for_test(&mut chain, genesis_link(), genesis_link(), b"P", 1, 0);
    assert!(seq(&chain) == 2, 1);
    assert!(latest_link(&chain) != link1, 2);

    ts::return_shared(chain);
    sc.end();
}
