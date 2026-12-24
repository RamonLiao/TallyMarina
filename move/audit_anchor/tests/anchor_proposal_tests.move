/// Anchoring goes through proposals (design §5.1: the anchor action, R2, R3,
/// R4, R8, R10, R16; "最近一次錨定" on the chain object). A preparer proposes,
/// reviewers approve, and the approval that meets `anchor_threshold` appends
/// to the hash chain in the same transaction.
///
/// Cast: members A (A1), B (B1), C (C1), one address each. X is never a signer.
#[test_only]
module audit_anchor::anchor_proposal_tests;

use audit_anchor::audit_anchor::{Self as aa, EntityAnchorChain};
use sui::bcs;
use sui::clock::{Self, Clock};
use sui::event;
use sui::test_scenario::{Self as ts, Scenario};
use std::hash;

const A1: address = @0xA1;
const B1: address = @0xB1;
const C1: address = @0xC1;
const X: address = @0x99;

const REF_A: vector<u8> = b"member-a";
const REF_B: vector<u8> = b"member-b";
const REF_C: vector<u8> = b"member-c";

const PERIOD: vector<u8> = b"2026-Q1";
/// Known-answer link for prev = 32 zero bytes, manifest = h32(1),
/// merkle = h32(2), period = "2026-Q1", seq = 1 (same value as the module's
/// `test_known_answer_link_derivation`, computed independently).
const KAT_LINK: vector<u8> = x"613b233b56499430f4871741504ec4a8a7b2a378609f1481041ff62d02451725";

// === Scenario helpers: one helper call = one transaction by `who` ===

fun start(): (Scenario, Clock) {
    let mut sc = ts::begin(A1);
    aa::create_chain(b"entity-1", REF_A, sc.ctx());
    let clock = clock::create_for_testing(sc.ctx());
    (sc, clock)
}

fun finish(sc: Scenario, clock: Clock) {
    clock.destroy_for_testing();
    sc.end();
}

/// Read-only look at the chain in a fresh transaction. Read events before
/// calling this: it ends the current transaction.
macro fun read<$R>($sc: &mut Scenario, $f: |&EntityAnchorChain| -> $R): $R {
    let sc = $sc;
    sc.next_tx(X);
    let chain = ts::take_shared<EntityAnchorChain>(sc);
    let r = $f(&chain);
    ts::return_shared(chain);
    r
}

/// A valid 32-byte hash with the low byte set to `tag`.
fun h32(tag: u8): vector<u8> {
    let mut v = x"0000000000000000000000000000000000000000000000000000000000000000";
    *(&mut v[31]) = tag;
    v
}

fun bytes_of_len(n: u64): vector<u8> {
    let mut v = vector[];
    n.do!(|_| v.push_back(7u8));
    v
}

fun propose_anchor_full(
    sc: &mut Scenario,
    clock: &Clock,
    who: address,
    manifest_hash: vector<u8>,
    merkle_root: vector<u8>,
    period_id: vector<u8>,
    base_seq: u64,
): u64 {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    let id = aa::next_proposal_id_for_test(&chain);
    aa::propose_anchor(&mut chain, manifest_hash, merkle_root, period_id, base_seq, 0, clock, sc.ctx());
    ts::return_shared(chain);
    id
}

/// Propose anchoring h32(tag) / h32(tag + 1) for PERIOD on top of `base_seq`.
fun propose_anchor_as(sc: &mut Scenario, clock: &Clock, who: address, tag: u8, base_seq: u64): u64 {
    propose_anchor_full(sc, clock, who, h32(tag), h32(tag + 1), PERIOD, base_seq)
}

fun propose_add(sc: &mut Scenario, clock: &Clock, who: address, addr: address, member_ref: vector<u8>): u64 {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    let id = aa::next_proposal_id_for_test(&chain);
    aa::propose_add_signer(&mut chain, addr, member_ref, clock, sc.ctx());
    ts::return_shared(chain);
    id
}

fun propose_remove(sc: &mut Scenario, clock: &Clock, who: address, addr: address): u64 {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    let id = aa::next_proposal_id_for_test(&chain);
    aa::propose_remove_signer(&mut chain, addr, clock, sc.ctx());
    ts::return_shared(chain);
    id
}

fun set_thresholds(sc: &mut Scenario, clock: &Clock, admin: u64, anchor: u64) {
    sc.next_tx(A1);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    let id = aa::next_proposal_id_for_test(&chain);
    aa::propose_set_thresholds(&mut chain, admin, anchor, clock, sc.ctx());
    ts::return_shared(chain);
    approve_as(sc, clock, B1, id);
}

fun approve_as(sc: &mut Scenario, clock: &Clock, who: address, id: u64) {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::approve(&mut chain, id, clock, sc.ctx());
    ts::return_shared(chain);
}

fun execute_as(sc: &mut Scenario, clock: &Clock, who: address, id: u64) {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::execute_matured(&mut chain, id, clock, sc.ctx());
    ts::return_shared(chain);
}

fun prune_as(sc: &mut Scenario, clock: &Clock, who: address, id: u64) {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::prune(&mut chain, id, clock, sc.ctx());
    ts::return_shared(chain);
}

fun veto_as(sc: &mut Scenario, who: address, id: u64) {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::veto(&mut chain, id, sc.ctx());
    ts::return_shared(chain);
}

fun chain_id(sc: &mut Scenario): ID {
    read!(sc, |c| object::id(c))
}

/// Digest of the transaction the scenario is currently in.
fun current_digest(sc: &mut Scenario): vector<u8> {
    *sc.ctx().digest()
}

/// The `SnapshotAnchored` an anchor of h32(tag) / h32(tag + 1) for PERIOD,
/// supersedes_seq 0, should emit.
fun expected_anchored(
    cid: ID,
    seq: u64,
    tag: u8,
    link: vector<u8>,
    proposal_id: u64,
    preparer: address,
    approvers: vector<address>,
): aa::SnapshotAnchored {
    aa::snapshot_anchored_for_test(
        cid, seq, PERIOD, h32(tag), h32(tag + 1), link, 0, proposal_id, preparer, approvers,
    )
}

/// Members A (A1) and B (B1); thresholds admin 2, anchor 2.
fun two_members(): (Scenario, Clock) {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, B1, REF_B); // sole member: executes at once
    (sc, clock)
}

/// Members A, B, C; thresholds admin 2, anchor 2.
fun three_members(): (Scenario, Clock) {
    let (mut sc, clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    approve_as(&mut sc, &clock, B1, id);
    (sc, clock)
}

// === Behaviour ===

#[test]
/// C2 / R3 + R4: a one-member company anchors in one transaction:
/// votes needed = min(2, 1) = 1, met by the preparer's own vote. The chain
/// records the anchor for reconciliation, with the digest of this transaction.
fun sole_signer_anchor_executes_in_one_tx() {
    let (mut sc, clock) = start();
    assert!(read!(&mut sc, |c| aa::last_anchor_proposal_id(c)) == 0); // 0 = never anchored
    assert!(read!(&mut sc, |c| aa::last_anchor_manifest_hash(c)) == vector[]);
    assert!(read!(&mut sc, |c| aa::last_anchor_digest(c)) == vector[]);

    let id = propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    let digest = current_digest(&mut sc);
    let anchored = event::events_by_type<aa::SnapshotAnchored>();
    let cid = chain_id(&mut sc);
    let link = read!(&mut sc, |c| aa::latest_link(c));
    assert!(id == 1);
    assert!(anchored == vector[expected_anchored(cid, 1, 1, link, id, A1, vector[A1])]);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 1);
    assert!(read!(&mut sc, |c| aa::last_anchor_proposal_id(c)) == 1);
    assert!(read!(&mut sc, |c| aa::last_anchor_manifest_hash(c)) == h32(1));
    assert!(read!(&mut sc, |c| aa::last_anchor_digest(c)) == digest);
    assert!(read!(&mut sc, |c| aa::open_proposal_count(c)) == 0);
    finish(sc, clock);
}

#[test]
/// C3 / R4: with two members the preparer's proposal waits; the reviewer's
/// approval appends in its own transaction, and the event names both.
fun two_members_anchor_waits_for_reviewer() {
    let (mut sc, clock) = two_members();
    let id = propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    let propose_digest = current_digest(&mut sc);
    assert!(event::events_by_type<aa::SnapshotAnchored>() == vector[]);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 0);
    assert!(read!(&mut sc, |c| aa::last_anchor_proposal_id(c)) == 0);
    assert!(read!(&mut sc, |c| aa::has_proposal(c, id)));

    approve_as(&mut sc, &clock, B1, id);
    let approve_digest = current_digest(&mut sc);
    let anchored = event::events_by_type<aa::SnapshotAnchored>();
    let cid = chain_id(&mut sc);
    let link = read!(&mut sc, |c| aa::latest_link(c));
    assert!(anchored == vector[expected_anchored(cid, 1, 1, link, id, A1, vector[A1, B1])]);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 1);
    assert!(read!(&mut sc, |c| aa::last_anchor_proposal_id(c)) == id);
    assert!(read!(&mut sc, |c| aa::last_anchor_manifest_hash(c)) == h32(1));
    // The executing transaction is the approval, not the proposal.
    assert!(read!(&mut sc, |c| aa::last_anchor_digest(c)) == approve_digest);
    assert!(approve_digest != propose_digest);
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, id)));
    finish(sc, clock);
}

#[test]
/// R12 + R3: with the anchor threshold at 1, any one signer anchors alone,
/// even in a company with two members.
fun anchor_threshold_one_lets_any_signer_anchor_alone() {
    let (mut sc, clock) = two_members();
    set_thresholds(&mut sc, &clock, 2, 1);
    let id = propose_anchor_as(&mut sc, &clock, B1, 1, 0);
    let anchored = event::events_by_type<aa::SnapshotAnchored>();
    let cid = chain_id(&mut sc);
    let link = read!(&mut sc, |c| aa::latest_link(c));
    assert!(anchored == vector[expected_anchored(cid, 1, 1, link, id, B1, vector[B1])]);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 1);
    finish(sc, clock);
}

#[test]
/// The hash chain is byte-for-byte the pre-proposal formula:
/// link = sha2_256(prev_link || manifest_hash || merkle_root || period_id || bcs(seq)),
/// both for the first anchor (pinned known answer) and for the next one.
fun link_matches_legacy_formula() {
    let (mut sc, clock) = start();
    propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    let link1 = read!(&mut sc, |c| aa::latest_link(c));
    assert!(link1 == KAT_LINK);

    propose_anchor_as(&mut sc, &clock, A1, 3, 1);
    let mut preimage = link1;
    preimage.append(h32(3));
    preimage.append(h32(4));
    preimage.append(PERIOD);
    preimage.append(bcs::to_bytes(&2u64));
    assert!(read!(&mut sc, |c| aa::latest_link(c)) == hash::sha2_256(preimage));
    assert!(read!(&mut sc, |c| aa::seq(c)) == 2);
    finish(sc, clock);
}

#[test]
/// R10: two proposals on the same base_seq; the first to execute wins and the
/// other is void. Anyone (here a non-signer) may clear it, reason "stale".
fun competing_anchor_proposals_first_wins() {
    let (mut sc, clock) = two_members();
    let first = propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    let second = propose_anchor_as(&mut sc, &clock, A1, 3, 0);
    approve_as(&mut sc, &clock, B1, first);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 1);
    assert!(read!(&mut sc, |c| aa::last_anchor_proposal_id(c)) == first);

    prune_as(&mut sc, &clock, X, second);
    let cancelled = event::events_by_type<aa::ProposalCancelled>();
    let cid = chain_id(&mut sc);
    assert!(
        cancelled == vector[aa::proposal_cancelled_for_test(cid, second, X, aa::reason_stale_for_test())],
    );
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, second)));
    assert!(read!(&mut sc, |c| aa::seq(c)) == 1);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EStaleAnchor)]
/// R10: approving the losing proposal aborts. Three members with anchor
/// threshold 3, so this approval would not reach the count: only the stale
/// check can stop it.
fun approve_stale_anchor_proposal_aborts() {
    let (mut sc, clock) = three_members();
    set_thresholds(&mut sc, &clock, 2, 3);
    let first = propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    let second = propose_anchor_as(&mut sc, &clock, A1, 3, 0);
    approve_as(&mut sc, &clock, B1, first);
    approve_as(&mut sc, &clock, C1, first);
    approve_as(&mut sc, &clock, B1, second);
    finish(sc, clock);
}

#[test]
/// R2 + decision 4: a reviewer removed from the list after approving is not
/// counted and is not listed as an approver.
fun anchor_approvers_exclude_removed_signers() {
    let (mut sc, clock) = three_members();
    set_thresholds(&mut sc, &clock, 2, 3);
    let id = propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    approve_as(&mut sc, &clock, B1, id);
    let rm = propose_remove(&mut sc, &clock, A1, B1);
    approve_as(&mut sc, &clock, C1, rm);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    assert!(read!(&mut sc, |c| aa::seq(c)) == 0);

    // Needed is now min(3, 2) = 2; A counts, B no longer does, C completes.
    approve_as(&mut sc, &clock, C1, id);
    let anchored = event::events_by_type<aa::SnapshotAnchored>();
    let cid = chain_id(&mut sc);
    let link = read!(&mut sc, |c| aa::latest_link(c));
    assert!(anchored == vector[expected_anchored(cid, 1, 1, link, id, A1, vector[A1, C1])]);
    finish(sc, clock);
}

#[test]
/// Decision 4: the preparer is the proposing address as recorded, even after
/// it left the list; it is not an approver then, and its vote does not count.
fun anchor_preparer_kept_after_removal() {
    let (mut sc, clock) = three_members();
    let id = propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    let rm = propose_remove(&mut sc, &clock, B1, A1);
    approve_as(&mut sc, &clock, C1, rm);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, A1)));

    approve_as(&mut sc, &clock, B1, id); // 1 of min(2, 2): A's vote no longer counts
    assert!(read!(&mut sc, |c| aa::seq(c)) == 0);
    approve_as(&mut sc, &clock, C1, id);
    let anchored = event::events_by_type<aa::SnapshotAnchored>();
    let cid = chain_id(&mut sc);
    let link = read!(&mut sc, |c| aa::latest_link(c));
    assert!(anchored == vector[expected_anchored(cid, 1, 1, link, id, A1, vector[B1, C1])]);
    finish(sc, clock);
}

#[test]
/// R16: the count is recomputed against current thresholds. Lowering the
/// anchor threshold to 1 after proposing lets any signer execute it.
fun anchor_threshold_lowered_then_execute_matured_anchors() {
    let (mut sc, clock) = two_members();
    let id = propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    set_thresholds(&mut sc, &clock, 2, 1);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 0);
    execute_as(&mut sc, &clock, B1, id);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 1);
    assert!(read!(&mut sc, |c| aa::last_anchor_proposal_id(c)) == id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotVetoable)]
/// Anchor proposals recuse no one and cannot be vetoed.
fun anchor_proposal_cannot_be_vetoed() {
    let (mut sc, clock) = two_members();
    let id = propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    veto_as(&mut sc, B1, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ETooManyOpenProposals)]
/// R11: anchor proposals count toward the per-member cap of 3.
fun anchor_proposals_count_toward_member_cap() {
    let (mut sc, clock) = two_members();
    propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    propose_anchor_as(&mut sc, &clock, A1, 3, 0);
    propose_anchor_as(&mut sc, &clock, A1, 5, 0);
    propose_anchor_as(&mut sc, &clock, A1, 7, 0);
    finish(sc, clock);
}

// === Rejected at proposal time ===
// Two members, so a bad proposal that slipped through would only sit open:
// the proposal-time check is the only thing that can stop these inputs.

#[test, expected_failure(abort_code = aa::EBadHashLen)]
fun anchor_bad_hash_len_aborts() {
    let (mut sc, clock) = two_members();
    propose_anchor_full(&mut sc, &clock, A1, x"deadbeef", h32(2), PERIOD, 0);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EBadHashLen)]
fun anchor_bad_merkle_root_len_aborts() {
    let (mut sc, clock) = two_members();
    propose_anchor_full(&mut sc, &clock, A1, h32(1), bytes_of_len(33), PERIOD, 0);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ERefTooLong)]
fun anchor_period_too_long_aborts() {
    let (mut sc, clock) = two_members();
    propose_anchor_full(&mut sc, &clock, A1, h32(1), h32(2), bytes_of_len(65), 0);
    finish(sc, clock);
}

#[test]
/// Boundary: a period id of exactly 64 bytes is accepted.
fun anchor_period_of_64_bytes_accepted() {
    let (mut sc, clock) = start();
    propose_anchor_full(&mut sc, &clock, A1, h32(1), h32(2), bytes_of_len(64), 0);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 1);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EStaleAnchor)]
/// R10: base_seq must equal chain.seq when proposing.
fun propose_anchor_wrong_base_seq_aborts() {
    let (mut sc, clock) = two_members();
    propose_anchor_as(&mut sc, &clock, A1, 1, 1);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EProposalLive)]
/// R8 / R10: a live anchor proposal (not expired, base_seq still current)
/// cannot be pruned.
fun prune_live_anchor_proposal_aborts() {
    let (mut sc, clock) = two_members();
    let id = propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    prune_as(&mut sc, &clock, X, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EWrongVersion)]
/// PAT-VM-1: anchoring on an object from an older package version is refused.
fun anchor_on_older_object_version_aborts() {
    let (mut sc, clock) = two_members();
    sc.next_tx(A1);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::set_version_for_test(&mut chain, 0);
    aa::propose_anchor(&mut chain, h32(1), h32(2), PERIOD, 0, 0, &clock, sc.ctx());
    ts::return_shared(chain);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotSigner)]
/// R1: someone off the list cannot propose an anchor.
fun non_signer_cannot_propose_anchor() {
    let (mut sc, clock) = start();
    propose_anchor_as(&mut sc, &clock, X, 1, 0);
    finish(sc, clock);
}
