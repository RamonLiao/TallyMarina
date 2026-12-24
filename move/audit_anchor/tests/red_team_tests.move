/// Red-team attack tests (1b design §2 反目標, §5.1 R1–R17, §6).
///
/// Naming: `known_*` tests demonstrate a limitation the design already accepts
/// (§6, revision log); every other test shows an attack being stopped
/// (expected_failure naming the guard, or a state assertion that the attack
/// had no effect). The three former exploit tests (F1, F2) are now
/// regression tests for the rev4 fixes to R5 and R2.
///
/// Cast: member A holds A1 (and A2 in some tests), member B holds B1 (and B2),
/// members C, D hold one address each. X is never a signer. P is a puppet
/// address the sole signer adds under an invented member_ref.
#[test_only]
module audit_anchor::red_team_tests;

use audit_anchor::audit_anchor::{Self as aa, EntityAnchorChain};
use sui::clock::{Self, Clock};
use sui::test_scenario::{Self as ts, Scenario};

const A1: address = @0xA1;
const A2: address = @0xA2;
const B1: address = @0xB1;
const B2: address = @0xB2;
const C1: address = @0xC1;
const D1: address = @0xD1;
const P: address = @0xEE;
const X: address = @0x99;

const REF_A: vector<u8> = b"member-a";
const REF_B: vector<u8> = b"member-b";
const REF_C: vector<u8> = b"member-c";
const REF_D: vector<u8> = b"member-d";
const REF_Z: vector<u8> = b"member-z";

const PROPOSAL_TTL_MS: u64 = 604_800_000; // 7 days
const REMOVAL_DELAY_MS: u64 = 259_200_000; // 72 hours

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

macro fun read<$R>($sc: &mut Scenario, $f: |&EntityAnchorChain| -> $R): $R {
    let sc = $sc;
    sc.next_tx(X);
    let chain = ts::take_shared<EntityAnchorChain>(sc);
    let r = $f(&chain);
    ts::return_shared(chain);
    r
}

fun h32(tag: u8): vector<u8> {
    let mut v = x"0000000000000000000000000000000000000000000000000000000000000000";
    *(&mut v[31]) = tag;
    v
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

fun propose_thresholds(sc: &mut Scenario, clock: &Clock, who: address, admin: u64, anchor: u64): u64 {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    let id = aa::next_proposal_id_for_test(&chain);
    aa::propose_set_thresholds(&mut chain, admin, anchor, clock, sc.ctx());
    ts::return_shared(chain);
    id
}

/// Propose anchoring h32(tag) / h32(tag + 1) for "2026-Q1" on `base_seq`.
fun propose_anchor_as(sc: &mut Scenario, clock: &Clock, who: address, tag: u8, base_seq: u64): u64 {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    let id = aa::next_proposal_id_for_test(&chain);
    aa::propose_anchor(&mut chain, h32(tag), h32(tag + 1), b"2026-Q1", base_seq, 0, clock, sc.ctx());
    ts::return_shared(chain);
    id
}

fun approve_as(sc: &mut Scenario, clock: &Clock, who: address, id: u64) {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::approve(&mut chain, id, clock, sc.ctx());
    ts::return_shared(chain);
}

fun withdraw_as(sc: &mut Scenario, who: address, id: u64) {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::withdraw(&mut chain, id, sc.ctx());
    ts::return_shared(chain);
}

fun veto_as(sc: &mut Scenario, who: address, id: u64) {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::veto(&mut chain, id, sc.ctx());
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

fun set_version(sc: &mut Scenario, v: u64) {
    sc.next_tx(X);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::set_version_for_test(&mut chain, v);
    ts::return_shared(chain);
}

/// Members A (A1) and B (B1); admin and anchor threshold 2.
fun two_members(): (Scenario, Clock) {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, B1, REF_B);
    (sc, clock)
}

/// Members A (A1) and B (B1, B2) — B signs with two credentials (T6/T8, R17).
fun two_members_b_has_two_addresses(): (Scenario, Clock) {
    let (mut sc, clock) = two_members();
    let id = propose_add(&mut sc, &clock, B1, B2, REF_B);
    approve_as(&mut sc, &clock, A1, id);
    (sc, clock)
}

/// Members A, B, C, one address each; admin threshold 3 (anchor 2).
fun three_members_threshold_three(): (Scenario, Clock) {
    let (mut sc, clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    approve_as(&mut sc, &clock, B1, id);
    let id = propose_thresholds(&mut sc, &clock, A1, 3, 2);
    approve_as(&mut sc, &clock, B1, id);
    assert!(read!(&mut sc, |c| aa::admin_threshold(c)) == 3);
    (sc, clock)
}

// =====================================================================
// Goal 1 — access control
// =====================================================================

#[test, expected_failure(abort_code = aa::ENotSigner)]
/// R1: a non-signer cannot push a met proposal over the line.
fun rt_non_signer_cannot_execute_matured() {
    let (mut sc, clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    execute_as(&mut sc, &clock, X, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotSigner)]
/// R1/R9: a non-signer cannot withdraw someone's proposal.
fun rt_non_signer_cannot_withdraw() {
    let (mut sc, clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    withdraw_as(&mut sc, X, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotSigner)]
/// R1/R6: a non-signer cannot veto a delayed removal.
fun rt_non_signer_cannot_veto() {
    let (mut sc, clock) = two_members();
    let id = propose_remove(&mut sc, &clock, A1, B1);
    veto_as(&mut sc, X, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EMemberAlreadyApproved)]
/// 反目標 "one person, two addresses, two votes" on the anchor path: the
/// preparer's second address cannot be the reviewer.
fun rt_preparer_second_address_cannot_review_anchor() {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, A2, REF_A);
    propose_add(&mut sc, &clock, A1, B1, REF_B);
    let id = propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    approve_as(&mut sc, &clock, A2, id);
    finish(sc, clock);
}

#[test]
/// R2 across a key rotation: A1 approves, A1 is rotated out, then A2 approves
/// again. A's member vote is still counted once, so the proposal stays open.
fun rt_rotation_does_not_give_member_a_second_vote() {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, A2, REF_A);
    propose_add(&mut sc, &clock, A1, B1, REF_B);
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    approve_as(&mut sc, &clock, B1, id);
    let id = propose_thresholds(&mut sc, &clock, A1, 3, 2);
    approve_as(&mut sc, &clock, B1, id);

    let target = propose_add(&mut sc, &clock, B1, D1, REF_D); // B votes
    approve_as(&mut sc, &clock, A1, target); // A votes (2 of 3)

    let rot = propose_remove(&mut sc, &clock, A2, A1); // rotation: A, B, C needed
    approve_as(&mut sc, &clock, B1, rot);
    approve_as(&mut sc, &clock, C1, rot);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, A1)));

    approve_as(&mut sc, &clock, A2, target); // A's vote again — still one vote
    assert!(read!(&mut sc, |c| aa::has_proposal(c, target)));
    assert!(!read!(&mut sc, |c| aa::is_signer(c, D1)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotSigner)]
/// A removed address no longer acts: after B1 is removed (delay elapsed),
/// it cannot withdraw the proposal it opened while it was a signer.
fun rt_removed_address_cannot_withdraw_its_old_proposal() {
    let (mut sc, mut clock) = two_members();
    let old = propose_add(&mut sc, &clock, B1, C1, REF_C);
    let rm = propose_remove(&mut sc, &clock, A1, B1);
    clock.increment_for_testing(REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, A1, rm);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    withdraw_as(&mut sc, B1, old);
    finish(sc, clock);
}

#[test]
/// A removed member's leftover proposal does not keep its author's vote; the
/// remaining sole member must approve it explicitly (R2, R3).
fun rt_removed_members_leftover_proposal_needs_fresh_vote() {
    let (mut sc, mut clock) = two_members();
    let old = propose_add(&mut sc, &clock, B1, C1, REF_C);
    let rm = propose_remove(&mut sc, &clock, A1, B1);
    clock.increment_for_testing(REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, A1, rm);
    // Count is now min(2, 1) = 1 but B1's vote no longer counts: still open.
    assert!(read!(&mut sc, |c| aa::has_proposal(c, old)));
    assert!(!read!(&mut sc, |c| aa::is_signer(c, C1)));
    approve_as(&mut sc, &clock, A1, old);
    assert!(read!(&mut sc, |c| aa::is_signer(c, C1)));
    finish(sc, clock);
}

#[test]
/// KNOWN LIMITATION (§6, first bullet): the sole signer adds a puppet address
/// under an invented member_ref without anyone else, then "reviews" its own
/// anchor with it. Shown so the limitation is pinned by a test, not a finding.
fun known_sole_signer_puppet_member_reviews_own_anchor() {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, P, b"invented-member");
    assert!(read!(&mut sc, |c| aa::is_signer(c, P)));
    let id = propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 0); // needs 2 members now
    approve_as(&mut sc, &clock, P, id);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 1);
    finish(sc, clock);
}

// =====================================================================
// Goal 2 — removal rules
// =====================================================================

#[test]
/// Regression F1 (R5 rev4): in a two-member company A can remove a member who
/// signs with two credentials, one address at a time. A proposed both, so B
/// is recused on each; each is a one-person removal, delayed 72h (R6). The
/// first execution changes the list, so the second delay restarts (R16 rev3)
/// and B gets a fresh veto window for its last address.
fun two_member_multi_address_member_is_removable() {
    let (mut sc, mut clock) = two_members_b_has_two_addresses();
    let rm_b1 = propose_remove(&mut sc, &clock, A1, B1);
    let rm_b2 = propose_remove(&mut sc, &clock, A1, B2);
    assert!(read!(&mut sc, |c| aa::is_signer(c, B1) && aa::is_signer(c, B2)));

    clock.increment_for_testing(REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, A1, rm_b1);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    execute_as(&mut sc, &clock, A1, rm_b2); // list changed: delay restarts
    assert!(read!(&mut sc, |c| aa::is_signer(c, B2)));

    clock.increment_for_testing(REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, A1, rm_b2);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B2)));
    assert!(read!(&mut sc, |c| aa::signer_count(c)) == 1); // A1 only
    finish(sc, clock);
}

#[test]
/// Companion to the regression above (expected result changed by R5 rev4: was
/// `ENotVetoable`). Another member's removal of one of B's two addresses
/// recuses B and is a one-person decision, so B may veto it.
fun rt_multi_address_subject_can_veto_removal_by_other_member() {
    let (mut sc, clock) = two_members_b_has_two_addresses();
    let id = propose_remove(&mut sc, &clock, A1, B1);
    veto_as(&mut sc, B2, id);
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, id)));
    assert!(read!(&mut sc, |c| aa::is_signer(c, B1)));
    finish(sc, clock);
}

#[test]
/// Regression F1 (R5 rev4; R6's example "三人公司門檻設為 3，另外兩人同意即可"):
/// with admin threshold 3, A and C remove both of B's addresses, one proposal
/// each. B is recused on each, so min(3, 2) = 2 votes (A, C) execute at once:
/// two eligible members, so no delay.
fun three_member_threshold_three_multi_address_member_is_removable() {
    let (mut sc, clock) = three_members_threshold_three();
    // B gets a second credential (needs A, B, C — routine R17 flow).
    let id = propose_add(&mut sc, &clock, B1, B2, REF_B);
    approve_as(&mut sc, &clock, A1, id);
    approve_as(&mut sc, &clock, C1, id);
    assert!(read!(&mut sc, |c| aa::is_signer(c, B2)));

    let rm_b1 = propose_remove(&mut sc, &clock, A1, B1);
    approve_as(&mut sc, &clock, C1, rm_b1);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    let rm_b2 = propose_remove(&mut sc, &clock, A1, B2);
    approve_as(&mut sc, &clock, C1, rm_b2);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B2)));
    assert!(read!(&mut sc, |c| aa::signer_count(c)) == 2); // A1, C1
    assert!(read!(&mut sc, |c| aa::open_proposal_count(c)) == 0);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ELastSigner)]
/// R7: a sole member with two addresses rotates one out (immediate, no
/// delay), then tries to remove the last one. Its own proposal (R5 rev4: not
/// recused), so its own vote meets min(2, 1) = 1; the executor's own
/// last-signer check stops it.
fun rt_sole_member_rotates_then_removes_last_address() {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, A2, REF_A);
    propose_remove(&mut sc, &clock, A1, A1);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, A1)));
    propose_remove(&mut sc, &clock, A2, A2);
    finish(sc, clock);
}

#[test]
/// R6 boundary: the delayed removal executes at exactly start + 72h (the
/// subject had the full window).
fun rt_delayed_removal_executes_at_exact_maturity() {
    let (mut sc, mut clock) = two_members();
    clock.set_for_testing(1_000);
    let id = propose_remove(&mut sc, &clock, A1, B1);
    clock.set_for_testing(1_000 + REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, A1, id);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotMatured)]
/// R6 boundary: one millisecond before maturity the removal is refused.
fun rt_delayed_removal_one_ms_early_aborts() {
    let (mut sc, mut clock) = two_members();
    clock.set_for_testing(1_000);
    let id = propose_remove(&mut sc, &clock, A1, B1);
    clock.set_for_testing(1_000 + REMOVAL_DELAY_MS - 1);
    execute_as(&mut sc, &clock, A1, id);
    finish(sc, clock);
}

// =====================================================================
// Goal 3 — stale and replayed authority
// =====================================================================

#[test]
/// Regression F2 (R2 rev4): B1 approves P as member B, is removed, and is
/// re-added under a NEW member_ref (Z). The old approval was given as B, so it
/// does not count for Z: after C approves, A + C = 2 of 3 and P stays open.
/// Z has not approved, so B1 may now approve as Z, which completes P.
fun readded_address_old_approval_does_not_count_for_new_member() {
    let (mut sc, clock) = three_members_threshold_three();
    let p = propose_add(&mut sc, &clock, A1, D1, REF_D); // A votes
    approve_as(&mut sc, &clock, B1, p); // B votes (2 of 3)

    // Remove B1: B recused, eligible {A, C}, needed 2.
    let rm = propose_remove(&mut sc, &clock, A1, B1);
    approve_as(&mut sc, &clock, C1, rm);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));

    // Re-add B1 as a different member Z.
    let add = propose_add(&mut sc, &clock, A1, B1, REF_Z);
    approve_as(&mut sc, &clock, C1, add);
    assert!(read!(&mut sc, |c| aa::member_ref_of(c, B1)) == REF_Z);

    approve_as(&mut sc, &clock, C1, p); // A, C = 2: B1's old vote (as B) is void
    assert!(!read!(&mut sc, |c| aa::is_signer(c, D1)));
    assert!(read!(&mut sc, |c| aa::has_proposal(c, p)));

    approve_as(&mut sc, &clock, B1, p); // Z's own approval: A, C, Z = 3
    assert!(read!(&mut sc, |c| aa::is_signer(c, D1)));
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, p)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EProposalExpired)]
/// R8: a proposal whose count became met by a threshold change (so nobody's
/// approval executed it) cannot be executed after it expired.
fun rt_met_by_threshold_change_but_expired_cannot_execute() {
    let (mut sc, mut clock) = three_members_threshold_three();
    let p = propose_add(&mut sc, &clock, A1, D1, REF_D);
    approve_as(&mut sc, &clock, B1, p); // 2 of 3
    let lower = propose_thresholds(&mut sc, &clock, A1, 2, 2);
    approve_as(&mut sc, &clock, B1, lower);
    approve_as(&mut sc, &clock, C1, lower);
    assert!(read!(&mut sc, |c| aa::has_proposal(c, p))); // met, not executed
    clock.increment_for_testing(PROPOSAL_TTL_MS);
    execute_as(&mut sc, &clock, C1, p);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EProposalNotFound)]
/// A vetoed removal does not come back after its maturity time.
fun rt_vetoed_removal_cannot_be_executed_later() {
    let (mut sc, mut clock) = two_members();
    let id = propose_remove(&mut sc, &clock, A1, B1);
    veto_as(&mut sc, B1, id);
    clock.increment_for_testing(REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, A1, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EProposalNotFound)]
/// A pruned proposal cannot be pruned (or revived) again.
fun rt_pruned_proposal_cannot_be_pruned_twice() {
    let (mut sc, mut clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    clock.increment_for_testing(PROPOSAL_TTL_MS);
    prune_as(&mut sc, &clock, X, id);
    prune_as(&mut sc, &clock, X, id);
    finish(sc, clock);
}

#[test]
/// Ids are never reused: re-proposing the same action after a withdrawal
/// gets a fresh id and the old id stays dead.
fun rt_withdrawn_id_is_never_reused() {
    let (mut sc, clock) = two_members();
    let first = propose_add(&mut sc, &clock, A1, C1, REF_C);
    withdraw_as(&mut sc, A1, first);
    let second = propose_add(&mut sc, &clock, A1, C1, REF_C);
    assert!(second == first + 1);
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, first)));
    approve_as(&mut sc, &clock, B1, second);
    assert!(read!(&mut sc, |c| aa::is_signer(c, C1)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EStaleAnchor)]
/// R10 via composition: in ONE transaction a sole signer anchors on seq 0
/// and then tries a second anchor on the same base_seq 0.
fun rt_two_anchors_for_one_base_seq_in_one_tx() {
    let (mut sc, clock) = start();
    sc.next_tx(A1);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::propose_anchor(&mut chain, h32(1), h32(2), b"2026-Q1", 0, 0, &clock, sc.ctx());
    assert!(aa::seq(&chain) == 1);
    aa::propose_anchor(&mut chain, h32(3), h32(4), b"2026-Q1", 0, 0, &clock, sc.ctx());
    ts::return_shared(chain);
    finish(sc, clock);
}

// =====================================================================
// Goal 4 — hash chain integrity and version gate
// =====================================================================

#[test]
/// seq / latest_link / last-anchor fields stay in agreement across
/// interleaved competing proposals: the losing proposal is stale, pruned
/// as stale, and does not touch the head.
fun rt_last_anchor_fields_follow_the_winner() {
    let (mut sc, clock) = two_members();
    let lose = propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    let win = propose_anchor_as(&mut sc, &clock, B1, 3, 0);
    approve_as(&mut sc, &clock, A1, win);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 1);
    assert!(read!(&mut sc, |c| aa::last_anchor_proposal_id(c)) == win);
    assert!(read!(&mut sc, |c| aa::last_anchor_manifest_hash(c)) == h32(3));
    let link1 = read!(&mut sc, |c| aa::latest_link(c));

    prune_as(&mut sc, &clock, X, lose); // stale → prunable by anyone
    assert!(read!(&mut sc, |c| aa::latest_link(c)) == link1);

    let next = propose_anchor_as(&mut sc, &clock, A1, 5, 1);
    approve_as(&mut sc, &clock, B1, next);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 2);
    assert!(read!(&mut sc, |c| aa::last_anchor_proposal_id(c)) == next);
    assert!(read!(&mut sc, |c| aa::last_anchor_manifest_hash(c)) == h32(5));
    assert!(read!(&mut sc, |c| aa::open_proposal_count(c)) == 0);
    finish(sc, clock);
}

#[test]
/// KNOWN (Low / informational; design revision log rev4 keeps the formula):
/// the link preimage
/// prev || manifest || merkle || period || bcs(seq) does not bind the chain
/// (object id or entity_ref). Two different chains for two different
/// entities anchoring the same public inputs have byte-identical links, so a
/// link value alone does not prove which entity's chain it heads.
/// (Within one chain the preimage is unambiguous: every field but period_id
/// is fixed-length and bcs(seq) is a fixed 8 bytes at the end.)
fun known_link_not_bound_to_chain_identity() {
    let mut sc = ts::begin(A1);
    aa::create_chain(b"entity-1", REF_A, sc.ctx());
    let clock = clock::create_for_testing(sc.ctx());
    sc.next_tx(X);
    let id1 = ts::most_recent_id_shared<EntityAnchorChain>().destroy_some();
    aa::create_chain(b"entity-2-unrelated", b"other", sc.ctx());
    sc.next_tx(X);
    let id2 = ts::most_recent_id_shared<EntityAnchorChain>().destroy_some();
    assert!(id1 != id2);

    sc.next_tx(A1);
    let mut c1 = ts::take_shared_by_id<EntityAnchorChain>(&sc, id1);
    aa::propose_anchor(&mut c1, h32(1), h32(2), b"2026-Q1", 0, 0, &clock, sc.ctx());
    ts::return_shared(c1);
    sc.next_tx(X);
    let mut c2 = ts::take_shared_by_id<EntityAnchorChain>(&sc, id2);
    aa::propose_anchor(&mut c2, h32(1), h32(2), b"2026-Q1", 0, 0, &clock, sc.ctx());
    ts::return_shared(c2);

    sc.next_tx(X);
    let c1 = ts::take_shared_by_id<EntityAnchorChain>(&sc, id1);
    let c2 = ts::take_shared_by_id<EntityAnchorChain>(&sc, id2);
    assert!(aa::seq(&c1) == 1 && aa::seq(&c2) == 1);
    assert!(aa::latest_link(&c1) == aa::latest_link(&c2));
    ts::return_shared(c1);
    ts::return_shared(c2);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EWrongVersion)]
/// PAT-VM-1: an object at a NEWER version (written by a later package) is
/// refused by this package.
fun rt_newer_object_version_refused_by_old_package() {
    let (mut sc, clock) = start();
    set_version(&mut sc, 2);
    propose_add(&mut sc, &clock, A1, B1, REF_B);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotOlderVersion)]
/// migrate cannot downgrade a newer object to this package's version.
fun rt_migrate_cannot_downgrade_newer_object() {
    let (mut sc, clock) = start();
    set_version(&mut sc, 2);
    sc.next_tx(A1);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::migrate(&mut chain, sc.ctx());
    ts::return_shared(chain);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EWrongVersion)]
/// Version gate on veto: an old-version object cannot be written via veto.
fun rt_veto_on_old_version_aborts() {
    let (mut sc, clock) = two_members();
    let id = propose_remove(&mut sc, &clock, A1, B1);
    set_version(&mut sc, 0);
    veto_as(&mut sc, B1, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EWrongVersion)]
/// Version gate on withdraw.
fun rt_withdraw_on_old_version_aborts() {
    let (mut sc, clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    set_version(&mut sc, 0);
    withdraw_as(&mut sc, A1, id);
    finish(sc, clock);
}

// =====================================================================
// Goal 5 — denial of service and bounds
// =====================================================================

#[test, expected_failure(abort_code = aa::ETooManyOpenProposals)]
/// R11: a member cannot exceed its cap by mixing anchor and governance
/// proposals from two addresses.
fun rt_cap_holds_across_kinds_and_addresses() {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, A2, REF_A);
    propose_add(&mut sc, &clock, A1, B1, REF_B);
    propose_anchor_as(&mut sc, &clock, A1, 1, 0);
    propose_thresholds(&mut sc, &clock, A2, 3, 2);
    propose_add(&mut sc, &clock, A2, C1, REF_C);
    assert!(read!(&mut sc, |c| aa::open_proposal_count(c)) == 3);
    propose_remove(&mut sc, &clock, A1, B1);
    finish(sc, clock);
}

#[test]
/// R11: a member at its cap does not stop another member from proposing,
/// and a non-signer's prune frees space only once a proposal is dead.
fun rt_full_cap_of_one_member_does_not_block_others() {
    let (mut sc, mut clock) = two_members();
    propose_add(&mut sc, &clock, A1, C1, REF_C);
    propose_add(&mut sc, &clock, A1, D1, REF_D);
    let third = propose_add(&mut sc, &clock, A1, P, REF_Z);
    let b_anchor = propose_anchor_as(&mut sc, &clock, B1, 1, 0);
    approve_as(&mut sc, &clock, A1, b_anchor);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 1);
    clock.increment_for_testing(PROPOSAL_TTL_MS);
    prune_as(&mut sc, &clock, X, third);
    assert!(read!(&mut sc, |c| aa::open_proposal_count(c)) == 2);
    finish(sc, clock);
}

#[test, expected_failure(arithmetic_error, location = audit_anchor::audit_anchor)]
/// Clock arithmetic: `now + PROPOSAL_TTL_MS` overflows only for timestamps
/// within 7 days of u64::MAX ms (year ~584 million), so this is not reachable
/// with the real Clock; it aborts (checked arithmetic) rather than wrapping.
fun rt_clock_near_u64_max_aborts_not_wraps() {
    let (mut sc, mut clock) = start();
    clock.set_for_testing(18_446_744_073_709_551_615 - PROPOSAL_TTL_MS + 1);
    propose_add(&mut sc, &clock, A1, B1, REF_B);
    finish(sc, clock);
}
