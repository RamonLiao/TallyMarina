/// Signer list, thresholds, proposals and signer-list changes (design §5.1,
/// rules R1–R17). Authority comes from the transaction sender; votes are
/// counted per member (`member_ref`), not per address.
///
/// Cast: member A holds addresses A1 (and A2 in some tests), member B holds
/// B1 (and B2), members C, D, E hold one address each. X is never a signer.
#[test_only]
module audit_anchor::governance_tests;

use audit_anchor::audit_anchor::{Self as aa, EntityAnchorChain};
use sui::clock::{Self, Clock};
use sui::event;
use sui::test_scenario::{Self as ts, Scenario};

const A1: address = @0xA1;
const A2: address = @0xA2;
const B1: address = @0xB1;
const B2: address = @0xB2;
const C1: address = @0xC1;
const D1: address = @0xD1;
const E1: address = @0xE1;
const X: address = @0x99;

const REF_A: vector<u8> = b"member-a";
const REF_B: vector<u8> = b"member-b";
const REF_C: vector<u8> = b"member-c";
const REF_D: vector<u8> = b"member-d";
const REF_E: vector<u8> = b"member-e";

// The spec's numbers, restated so a silent change in the module fails here.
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

/// Read-only look at the chain in a fresh transaction (a shared object
/// returned in a transaction can only be taken again after `next_tx`).
/// Read events before calling this: it ends the current transaction.
macro fun read<$R>($sc: &mut Scenario, $f: |&EntityAnchorChain| -> $R): $R {
    let sc = $sc;
    sc.next_tx(X);
    let chain = ts::take_shared<EntityAnchorChain>(sc);
    let r = $f(&chain);
    ts::return_shared(chain);
    r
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

fun chain_id(sc: &mut Scenario): ID {
    read!(sc, |c| object::id(c))
}

/// Members A (A1) and B (B1); admin threshold 2.
fun two_members(): (Scenario, Clock) {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, B1, REF_B); // sole member: executes at once
    (sc, clock)
}

/// Members A (A1, A2) and B (B1).
fun two_members_a_has_two_addresses(): (Scenario, Clock) {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, A2, REF_A);
    propose_add(&mut sc, &clock, A1, B1, REF_B);
    (sc, clock)
}

/// Members A, B, C, one address each; admin threshold 2.
fun three_members(): (Scenario, Clock) {
    let (mut sc, clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    approve_as(&mut sc, &clock, B1, id);
    (sc, clock)
}

/// Members A, B, C, D, one address each; admin threshold 2.
fun four_members(): (Scenario, Clock) {
    let (mut sc, clock) = three_members();
    let id = propose_add(&mut sc, &clock, A1, D1, REF_D);
    approve_as(&mut sc, &clock, B1, id);
    (sc, clock)
}

/// Raise the admin threshold with A proposing and B approving.
fun set_admin_threshold(sc: &mut Scenario, clock: &Clock, admin: u64) {
    let id = propose_thresholds(sc, clock, A1, admin, 2);
    approve_as(sc, clock, B1, id);
}

/// A distinct address that no other test uses.
fun nth_address(i: u64): address {
    sui::address::from_u256(0x1000 + (i as u256))
}

fun member_ref_of_len(n: u64): vector<u8> {
    let mut v = vector[];
    n.do!(|_| v.push_back(7u8));
    v
}

// === Step 1: behaviour ===

#[test]
/// R13: whoever creates the chain is its first signer, with the default
/// thresholds, and the creation event carries who and which member.
fun create_chain_makes_sender_first_signer() {
    let mut sc = ts::begin(A1);
    aa::create_chain(b"entity-1", REF_A, sc.ctx());
    let created = event::events_by_type<aa::ChainCreated>();
    sc.next_tx(A1);
    let id = chain_id(&mut sc);
    assert!(created == vector[aa::chain_created_for_test(id, b"entity-1", A1, REF_A)]);
    assert!(read!(&mut sc, |c| aa::is_signer(c, A1)));
    assert!(read!(&mut sc, |c| aa::member_ref_of(c, A1)) == REF_A);
    assert!(read!(&mut sc, |c| aa::signer_count(c)) == 1);
    assert!(read!(&mut sc, |c| aa::admin_threshold(c)) == 2);
    assert!(read!(&mut sc, |c| aa::anchor_threshold(c)) == 2);
    assert!(read!(&mut sc, |c| aa::seq(c)) == 0);
    sc.end();
}

#[test]
/// R14: any signer can lift an old object to the package version.
fun migrate_by_signer_bumps_version() {
    let (mut sc, clock) = two_members();
    sc.next_tx(B1);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::set_version_for_test(&mut chain, 0);
    aa::migrate(&mut chain, sc.ctx());
    assert!(aa::version(&chain) == 1);
    ts::return_shared(chain);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotSigner)]
/// R14: migrate is a write; someone off the list cannot trigger it.
fun migrate_by_non_signer_aborts() {
    let (mut sc, clock) = start();
    sc.next_tx(X);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::set_version_for_test(&mut chain, 0);
    aa::migrate(&mut chain, sc.ctx());
    ts::return_shared(chain);
    finish(sc, clock);
}

#[test]
/// R17: a member's second credential joins by its own proposal under the
/// same member_ref.
fun second_address_of_same_member_is_added_by_proposal() {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, A2, REF_A);
    assert!(read!(&mut sc, |c| aa::signer_count(c)) == 2);
    assert!(read!(&mut sc, |c| aa::member_ref_of(c, A2)) == read!(&mut sc, |c| aa::member_ref_of(c, A1)));
    finish(sc, clock);
}

#[test]
/// R3 + R4: with one member, required votes = min(2, 1) = 1 and the proposer's
/// own vote meets it, so the proposal executes inside the creating transaction.
fun sole_signer_add_executes_immediately() {
    let (mut sc, clock) = start();
    let id = propose_add(&mut sc, &clock, A1, B1, REF_B);
    let added = event::events_by_type<aa::SignerAdded>();
    let cid = chain_id(&mut sc);
    assert!(id == 1); // proposal ids start at 1
    assert!(added == vector[aa::signer_added_for_test(cid, 1, B1, REF_B)]);
    assert!(read!(&mut sc, |c| aa::is_signer(c, B1)));
    assert!(read!(&mut sc, |c| aa::open_proposal_count(c)) == 0);
    finish(sc, clock);
}

#[test]
/// The creation event records the whole action, the proposer and the expiry.
fun proposal_created_event_carries_action() {
    let (mut sc, mut clock) = two_members();
    clock.increment_for_testing(1000);
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    let created = event::events_by_type<aa::ProposalCreated>();
    let cid = chain_id(&mut sc);
    assert!(
        created == vector[
            aa::proposal_created_add_for_test(cid, id, C1, REF_C, A1, 1000 + PROPOSAL_TTL_MS),
        ],
    );
    finish(sc, clock);
}

#[test]
/// R2 + R4: with two members a list change needs the other member, and the
/// approval that meets the count executes it in the same transaction.
fun two_members_add_needs_second_member() {
    let (mut sc, clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    assert!(id == 2); // id 1 was consumed by adding B; ids are never reused
    assert!(!read!(&mut sc, |c| aa::is_signer(c, C1)));
    assert!(read!(&mut sc, |c| aa::has_proposal(c, id)));
    approve_as(&mut sc, &clock, B1, id);
    assert!(read!(&mut sc, |c| aa::is_signer(c, C1)));
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, id)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EMemberAlreadyApproved)]
/// R2: votes are per member. A second address of the proposing member adds
/// nothing, and saying so twice is refused rather than silently ignored.
fun same_member_second_address_adds_no_vote() {
    let (mut sc, clock) = two_members_a_has_two_addresses();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    approve_as(&mut sc, &clock, A2, id);
    finish(sc, clock);
}

#[test]
/// R2: the other member's approval is the one that counts.
fun same_member_second_address_other_member_completes() {
    let (mut sc, clock) = two_members_a_has_two_addresses();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    approve_as(&mut sc, &clock, B1, id);
    assert!(read!(&mut sc, |c| aa::is_signer(c, C1)));
    finish(sc, clock);
}

#[test]
/// R5 (rev4): another member proposing to remove one of A's two addresses
/// recuses A, even though it is not A's last address. In a two-member company
/// that leaves B alone, so the removal is delayed 72 hours (R6), then executes.
fun other_members_removal_of_one_of_two_addresses_recuses_owner() {
    let (mut sc, mut clock) = two_members_a_has_two_addresses();
    let id = propose_remove(&mut sc, &clock, B1, A2);
    assert!(read!(&mut sc, |c| aa::is_signer(c, A2)));
    assert!(read!(&mut sc, |c| aa::has_proposal(c, id)));
    clock.increment_for_testing(REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, B1, id);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, A2)));
    assert!(read!(&mut sc, |c| aa::is_signer(c, A1)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ESubjectCannotApprove)]
/// R5 (rev4): the recused owner cannot approve the removal of one of its
/// addresses, from either address.
fun owner_cannot_approve_removal_of_one_of_its_two_addresses() {
    let (mut sc, clock) = two_members_a_has_two_addresses();
    let id = propose_remove(&mut sc, &clock, B1, A2);
    approve_as(&mut sc, &clock, A1, id);
    finish(sc, clock);
}

#[test]
/// R5 (rev4): a member's OWN proposal to drop one of its addresses follows the
/// general rule: not recused, not delayed, and its own vote counts. With two
/// members min(2, 2) = 2, so A's vote plus B's approval executes it at once.
fun own_key_rotation_follows_general_rule() {
    let (mut sc, clock) = two_members_a_has_two_addresses();
    let id = propose_remove(&mut sc, &clock, A1, A2);
    assert!(read!(&mut sc, |c| aa::is_signer(c, A2)));
    approve_as(&mut sc, &clock, B1, id);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, A2)));
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, id)));
    finish(sc, clock);
}

#[test]
/// R5 + R6: a one-member company rotating its own key is the member's own
/// proposal, so nobody is recused and nothing is delayed.
fun sole_member_key_rotation_is_not_delayed() {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, A2, REF_A);
    propose_remove(&mut sc, &clock, A2, A1);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, A1)));
    assert!(read!(&mut sc, |c| aa::open_proposal_count(c)) == 0);
    finish(sc, clock);
}

#[test]
/// R6 (second half): after C recuses, two members remain eligible, so the
/// removal executes on reaching the count, with no delay.
fun three_members_removal_executes_without_delay() {
    let (mut sc, clock) = three_members();
    let id = propose_remove(&mut sc, &clock, A1, C1);
    approve_as(&mut sc, &clock, B1, id);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, C1)));
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, id)));
    finish(sc, clock);
}

#[test]
/// R5 (rev4): a member proposing to remove its own last address is not
/// recused; its own vote counts, so C plus one other member (min(2, 3) = 2)
/// is enough.
fun own_last_address_removal_counts_own_vote() {
    let (mut sc, clock) = three_members();
    let id = propose_remove(&mut sc, &clock, C1, C1);
    assert!(read!(&mut sc, |c| aa::is_signer(c, C1)));
    approve_as(&mut sc, &clock, A1, id); // C, A = 2
    assert!(!read!(&mut sc, |c| aa::is_signer(c, C1)));
    finish(sc, clock);
}

#[test]
/// R3 + R6: threshold 3 with C recused means min(3, 2) = 2 votes, i.e. both
/// other members; that is not a one-person decision, so no delay.
fun three_members_threshold_three_removal_needs_both_others_no_veto() {
    let (mut sc, clock) = three_members();
    set_admin_threshold(&mut sc, &clock, 3);
    assert!(read!(&mut sc, |c| aa::admin_threshold(c)) == 3);
    let id = propose_remove(&mut sc, &clock, A1, C1);
    assert!(read!(&mut sc, |c| aa::is_signer(c, C1)));
    approve_as(&mut sc, &clock, B1, id);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, C1)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotVetoable)]
/// R6: the veto exists only where one person decides; with two eligible
/// members the subject cannot veto.
fun three_members_threshold_three_removal_cannot_be_vetoed() {
    let (mut sc, clock) = three_members();
    set_admin_threshold(&mut sc, &clock, 3);
    let id = propose_remove(&mut sc, &clock, A1, C1);
    veto_as(&mut sc, C1, id);
    finish(sc, clock);
}

#[test]
/// R6: in a two-member company removing B is A's decision alone, so it waits
/// 72 hours from reaching the count, after which any signer can execute.
fun two_members_removal_is_delayed_then_executes() {
    let (mut sc, mut clock) = two_members();
    let id = propose_remove(&mut sc, &clock, A1, B1);
    assert!(read!(&mut sc, |c| aa::is_signer(c, B1)));
    assert!(read!(&mut sc, |c| aa::has_proposal(c, id)));
    clock.increment_for_testing(REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, A1, id);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, id)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotMatured)]
/// R6: one millisecond before the delay ends, execution is refused.
fun two_members_removal_execute_before_maturity_aborts() {
    let (mut sc, mut clock) = two_members();
    let id = propose_remove(&mut sc, &clock, A1, B1);
    clock.increment_for_testing(REMOVAL_DELAY_MS - 1);
    execute_as(&mut sc, &clock, A1, id);
    finish(sc, clock);
}

#[test]
/// R6: the member being removed can veto during the delay; the proposal is
/// gone, B stays, and the cancellation says it was a veto by B.
fun two_members_removal_can_be_vetoed() {
    let (mut sc, mut clock) = two_members();
    let id = propose_remove(&mut sc, &clock, A1, B1);
    clock.increment_for_testing(3_600_000);
    veto_as(&mut sc, B1, id);
    let cancelled = event::events_by_type<aa::ProposalCancelled>();
    let cid = chain_id(&mut sc);
    assert!(
        cancelled == vector[aa::proposal_cancelled_for_test(cid, id, B1, aa::reason_vetoed_for_test())],
    );
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, id)));
    assert!(read!(&mut sc, |c| aa::is_signer(c, B1)));
    finish(sc, clock);
}

#[test]
/// R12: thresholds change by proposal; the event carries old and new values.
fun set_thresholds_applies() {
    let (mut sc, clock) = two_members();
    let id = propose_thresholds(&mut sc, &clock, A1, 3, 1);
    assert!(read!(&mut sc, |c| aa::admin_threshold(c)) == 2);
    approve_as(&mut sc, &clock, B1, id);
    let changed = event::events_by_type<aa::ThresholdsChanged>();
    let cid = chain_id(&mut sc);
    assert!(changed == vector[aa::thresholds_changed_for_test(cid, id, 2, 2, 3, 1)]);
    assert!(read!(&mut sc, |c| aa::admin_threshold(c)) == 3);
    assert!(read!(&mut sc, |c| aa::anchor_threshold(c)) == 1);
    finish(sc, clock);
}

#[test]
/// R9: the proposer's member may withdraw from any of its addresses.
fun withdraw_by_proposers_other_address() {
    let (mut sc, clock) = two_members_a_has_two_addresses();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    withdraw_as(&mut sc, A2, id);
    let cancelled = event::events_by_type<aa::ProposalCancelled>();
    let cid = chain_id(&mut sc);
    assert!(
        cancelled == vector[aa::proposal_cancelled_for_test(cid, id, A2, aa::reason_withdrawn_for_test())],
    );
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, id)));
    finish(sc, clock);
}

#[test]
/// R8: after 7 days an unmet proposal is dead and anyone may clear it.
fun expired_proposal_can_be_pruned_by_anyone() {
    let (mut sc, mut clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    clock.increment_for_testing(PROPOSAL_TTL_MS + 1);
    prune_as(&mut sc, &clock, X, id);
    let cancelled = event::events_by_type<aa::ProposalCancelled>();
    let cid = chain_id(&mut sc);
    assert!(
        cancelled == vector[aa::proposal_cancelled_for_test(cid, id, X, aa::reason_expired_for_test())],
    );
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, id)));
    finish(sc, clock);
}

#[test]
/// R16 + R2: B's approval stops counting once B is off the list.
fun recount_after_approver_removed() {
    let (mut sc, clock) = four_members();
    set_admin_threshold(&mut sc, &clock, 3);
    let add_e = propose_add(&mut sc, &clock, A1, E1, REF_E);
    approve_as(&mut sc, &clock, B1, add_e); // A, B = 2 of 3
    assert!(!read!(&mut sc, |c| aa::is_signer(c, E1)));

    let remove_b = propose_remove(&mut sc, &clock, A1, B1);
    approve_as(&mut sc, &clock, C1, remove_b);
    approve_as(&mut sc, &clock, D1, remove_b); // A, C, D = min(3, 3)
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));

    approve_as(&mut sc, &clock, C1, add_e); // A, C = 2: B no longer counts
    assert!(!read!(&mut sc, |c| aa::is_signer(c, E1)));
    approve_as(&mut sc, &clock, D1, add_e); // A, C, D = 3
    assert!(read!(&mut sc, |c| aa::is_signer(c, E1)));
    finish(sc, clock);
}

/// Two members; A's removal of B1 is in its delay, then B gains B2.
fun removal_of_b_then_b_gains_second_address(): (Scenario, Clock, u64) {
    let (mut sc, clock) = two_members();
    let remove_b = propose_remove(&mut sc, &clock, A1, B1);
    let add_b2 = propose_add(&mut sc, &clock, A1, B2, REF_B);
    approve_as(&mut sc, &clock, B1, add_b2);
    assert!(read!(&mut sc, |c| aa::is_signer(c, B2)));
    (sc, clock, remove_b)
}

#[test]
/// R5 (rev4) + R16 rev3: B gaining B2 does not end B's recusal (A proposed
/// the removal), so it stays a one-person removal. The add changed the list,
/// so at 72h execute_matured restarts the delay instead of executing; 72h
/// after the restart it executes and B keeps only B2.
fun subject_gaining_address_stays_recused_and_delay_restarts() {
    let (mut sc, mut clock, remove_b) = removal_of_b_then_b_gains_second_address();
    clock.increment_for_testing(REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, A1, remove_b);
    let started = event::events_by_type<aa::RemovalDelayStarted>();
    let cid = chain_id(&mut sc);
    let t = REMOVAL_DELAY_MS;
    assert!(
        started == vector[
            aa::removal_delay_started_for_test(
                cid, remove_b, t, t + REMOVAL_DELAY_MS, t + REMOVAL_DELAY_MS + PROPOSAL_TTL_MS,
            ),
        ],
    );
    assert!(read!(&mut sc, |c| aa::is_signer(c, B1)));
    assert!(read!(&mut sc, |c| aa::has_proposal(c, remove_b)));
    clock.increment_for_testing(REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, A1, remove_b);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    assert!(read!(&mut sc, |c| aa::is_signer(c, B2)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ESubjectCannotApprove)]
/// R5 (rev4): B stays recused after gaining B2, so B2 cannot approve the
/// removal of B1 either.
fun subject_gaining_address_still_cannot_approve() {
    let (mut sc, clock, remove_b) = removal_of_b_then_b_gains_second_address();
    approve_as(&mut sc, &clock, B2, remove_b);
    finish(sc, clock);
}

#[test]
/// R16: a removal that was not a one-person decision becomes one when the
/// list shrinks; the delay starts from the transaction that notices, and
/// execution then waits the full 72 hours from there.
fun delay_starts_on_recompute_when_list_shrinks() {
    let (mut sc, mut clock) = three_members();
    let remove_c = propose_remove(&mut sc, &clock, A1, C1); // A of 2 needed
    let remove_b = propose_remove(&mut sc, &clock, A1, B1);
    approve_as(&mut sc, &clock, C1, remove_b); // A, C: B removed at once
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));

    // Now only A is eligible on remove_c; A's vote meets min(2, 1) = 1.
    clock.increment_for_testing(1000);
    execute_as(&mut sc, &clock, A1, remove_c); // starts the delay, executes nothing
    assert!(read!(&mut sc, |c| aa::is_signer(c, C1)));
    clock.increment_for_testing(REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, A1, remove_c);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, C1)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotMatured)]
/// R16: the delay counted from the noticing transaction, not from creation.
fun delay_started_on_recompute_is_counted_from_then() {
    let (mut sc, mut clock) = three_members();
    let remove_c = propose_remove(&mut sc, &clock, A1, C1);
    let remove_b = propose_remove(&mut sc, &clock, A1, B1);
    approve_as(&mut sc, &clock, C1, remove_b);
    clock.increment_for_testing(1000);
    execute_as(&mut sc, &clock, A1, remove_c);
    clock.increment_for_testing(REMOVAL_DELAY_MS - 1);
    execute_as(&mut sc, &clock, A1, remove_c);
    finish(sc, clock);
}

#[test]
/// R16: raising the threshold applies to proposals already open.
fun threshold_change_applies_to_open_proposals() {
    let (mut sc, clock) = three_members();
    let add_d = propose_add(&mut sc, &clock, A1, D1, REF_D);
    set_admin_threshold(&mut sc, &clock, 3);
    approve_as(&mut sc, &clock, B1, add_d); // A, B = 2 < min(3, 3)
    assert!(!read!(&mut sc, |c| aa::is_signer(c, D1)));
    assert!(read!(&mut sc, |c| aa::has_proposal(c, add_d)));
    finish(sc, clock);
}

#[test]
/// R8 (second half): a delayed removal lives until 7 days after maturity,
/// well past the plain 7 days from creation.
fun delayed_proposal_executable_until_expiry() {
    let (mut sc, mut clock) = two_members();
    let id = propose_remove(&mut sc, &clock, A1, B1);
    clock.increment_for_testing(REMOVAL_DELAY_MS + PROPOSAL_TTL_MS - 1);
    execute_as(&mut sc, &clock, A1, id);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    finish(sc, clock);
}

#[test]
/// R8: past that window the delayed removal can be cleared by anyone.
fun delayed_proposal_prunable_after_expiry() {
    let (mut sc, mut clock) = two_members();
    let id = propose_remove(&mut sc, &clock, A1, B1);
    clock.increment_for_testing(REMOVAL_DELAY_MS + PROPOSAL_TTL_MS + 1);
    prune_as(&mut sc, &clock, X, id);
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, id)));
    assert!(read!(&mut sc, |c| aa::is_signer(c, B1)));
    finish(sc, clock);
}

// === Step 2: refusals, each naming its abort constant ===

#[test, expected_failure(abort_code = aa::ENotSigner)]
/// R1.
fun non_signer_cannot_propose() {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, X, C1, REF_C);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotSigner)]
/// R1.
fun non_signer_cannot_approve() {
    let (mut sc, clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    approve_as(&mut sc, &clock, X, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotSigner)]
/// R1: signing authority is per chain; a signer of one company's chain has
/// none on another (replaces the old "cap bound to one chain" test).
fun signer_of_other_chain_cannot_propose() {
    let (mut sc, clock) = start();
    sc.next_tx(X);
    aa::create_chain(b"entity-2", REF_B, sc.ctx());
    sc.next_tx(A1);
    // take_shared returns the most recently shared chain: X's.
    let mut other = sc.take_shared<EntityAnchorChain>();
    assert!(aa::is_signer(&other, X));
    aa::propose_add_signer(&mut other, C1, REF_C, &clock, sc.ctx());
    ts::return_shared(other);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ESubjectCannotApprove)]
/// R5.
fun subject_cannot_approve_own_removal() {
    let (mut sc, clock) = three_members();
    let id = propose_remove(&mut sc, &clock, A1, C1);
    approve_as(&mut sc, &clock, C1, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ELastSigner)]
/// R7.
fun cannot_remove_last_address() {
    let (mut sc, clock) = start();
    propose_remove(&mut sc, &clock, A1, A1);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EProposalExpired)]
/// R8.
fun approve_after_expiry_aborts() {
    let (mut sc, mut clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    clock.increment_for_testing(PROPOSAL_TTL_MS + 1);
    approve_as(&mut sc, &clock, B1, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EProposalNotFound)]
fun approve_unknown_proposal_aborts() {
    let (mut sc, clock) = two_members();
    approve_as(&mut sc, &clock, B1, 42);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EProposalNotFound)]
fun withdraw_unknown_proposal_aborts() {
    let (mut sc, clock) = two_members();
    withdraw_as(&mut sc, A1, 42);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EProposalNotFound)]
fun veto_unknown_proposal_aborts() {
    let (mut sc, clock) = two_members();
    veto_as(&mut sc, B1, 42);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EProposalNotFound)]
fun prune_unknown_proposal_aborts() {
    let (mut sc, clock) = two_members();
    prune_as(&mut sc, &clock, X, 42);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ESignerNotFound)]
/// The reader refuses rather than inventing an empty member_ref.
fun member_ref_of_non_signer_aborts() {
    let (mut sc, clock) = start();
    read!(&mut sc, |c| aa::member_ref_of(c, X));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ESignerExists)]
/// Two members, so the proposal would stay open: only the propose-time check
/// can stop it.
fun add_existing_signer_aborts() {
    let (mut sc, clock) = two_members();
    propose_add(&mut sc, &clock, A1, B1, REF_B);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ESignerExists)]
/// Two open proposals add the same address; the second to execute is refused.
fun add_existing_signer_rechecked_at_execution() {
    let (mut sc, clock) = two_members();
    let first = propose_add(&mut sc, &clock, A1, C1, REF_C);
    let second = propose_add(&mut sc, &clock, A1, C1, REF_C);
    approve_as(&mut sc, &clock, B1, first);
    approve_as(&mut sc, &clock, B1, second);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ESignerNotFound)]
fun remove_non_signer_aborts() {
    let (mut sc, clock) = two_members();
    propose_remove(&mut sc, &clock, A1, X);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ESignerNotFound)]
/// Two open proposals remove the same address; the second to execute is refused.
fun remove_non_signer_rechecked_at_execution() {
    let (mut sc, clock) = three_members();
    let first = propose_remove(&mut sc, &clock, A1, C1);
    let second = propose_remove(&mut sc, &clock, B1, C1);
    approve_as(&mut sc, &clock, B1, first); // C removed
    approve_as(&mut sc, &clock, A1, second); // A, B meet 2; C is gone
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ETooManySigners)]
/// R11: the 33rd address. Two members, so without the propose-time check the
/// proposal would just sit open.
fun signer_cap_enforced() {
    let (mut sc, clock) = start();
    30u64.do!(|i| { propose_add(&mut sc, &clock, A1, nth_address(i), REF_A); });
    propose_add(&mut sc, &clock, A1, B1, REF_B);
    assert!(read!(&mut sc, |c| aa::signer_count(c)) == 32);
    propose_add(&mut sc, &clock, A1, C1, REF_C);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ETooManySigners)]
/// R11: two adds proposed at 31 signers; the one that would make 33 is
/// refused when it executes.
fun signer_cap_rechecked_at_execution() {
    let (mut sc, clock) = start();
    29u64.do!(|i| { propose_add(&mut sc, &clock, A1, nth_address(i), REF_A); });
    propose_add(&mut sc, &clock, A1, B1, REF_B);
    assert!(read!(&mut sc, |c| aa::signer_count(c)) == 31);
    let first = propose_add(&mut sc, &clock, A1, C1, REF_C);
    let second = propose_add(&mut sc, &clock, A1, D1, REF_D);
    approve_as(&mut sc, &clock, B1, first);
    approve_as(&mut sc, &clock, B1, second);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ETooManyOpenProposals)]
/// R11: a member's 4th open proposal, made from a second address so the cap
/// is shown to be per member, not per address.
fun per_member_open_proposal_cap_enforced() {
    let (mut sc, clock) = two_members_a_has_two_addresses();
    propose_add(&mut sc, &clock, A1, C1, REF_C);
    propose_add(&mut sc, &clock, A1, D1, REF_D);
    propose_add(&mut sc, &clock, A1, E1, REF_E);
    assert!(read!(&mut sc, |c| aa::open_proposal_count(c)) == 3);
    propose_add(&mut sc, &clock, A2, X, REF_E);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EAdminThresholdTooLow)]
/// R12.
fun admin_threshold_below_two_aborts() {
    let (mut sc, clock) = two_members();
    propose_thresholds(&mut sc, &clock, A1, 1, 2);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EAnchorThresholdTooLow)]
/// R12.
fun anchor_threshold_zero_aborts() {
    let (mut sc, clock) = two_members();
    propose_thresholds(&mut sc, &clock, A1, 2, 0);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EThresholdTooHigh)]
/// R12.
fun threshold_above_32_aborts() {
    let (mut sc, clock) = two_members();
    propose_thresholds(&mut sc, &clock, A1, 33, 2);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EThresholdTooHigh)]
/// R12: the upper bound holds for the anchor threshold too.
fun anchor_threshold_above_32_aborts() {
    let (mut sc, clock) = two_members();
    propose_thresholds(&mut sc, &clock, A1, 2, 33);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotProposer)]
/// R9.
fun non_proposer_member_cannot_withdraw() {
    let (mut sc, clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    withdraw_as(&mut sc, B1, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotSubject)]
/// R6: only the member being removed may veto.
fun non_subject_cannot_veto() {
    let (mut sc, clock) = two_members();
    let id = propose_remove(&mut sc, &clock, A1, B1);
    veto_as(&mut sc, A1, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotVetoable)]
/// R6: three members, so the removal is not a one-person decision; the
/// subject (C) still cannot veto it.
fun veto_on_non_delayed_proposal_aborts() {
    let (mut sc, clock) = three_members();
    let id = propose_remove(&mut sc, &clock, A1, C1);
    veto_as(&mut sc, C1, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EProposalLive)]
/// R8: only dead proposals may be cleared without authority.
fun prune_live_proposal_aborts() {
    let (mut sc, clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    prune_as(&mut sc, &clock, X, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ERefTooLong)]
fun member_ref_over_64_bytes_aborts() {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, B1, member_ref_of_len(65));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ERefTooLong)]
/// The creator's member_ref is bounded the same way.
fun create_chain_member_ref_over_64_bytes_aborts() {
    let mut sc = ts::begin(A1);
    aa::create_chain(b"entity-1", member_ref_of_len(65), sc.ctx());
    sc.end();
}

#[test]
/// A member_ref of exactly 64 bytes is accepted.
fun member_ref_of_64_bytes_accepted() {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, B1, member_ref_of_len(64));
    assert!(read!(&mut sc, |c| aa::is_signer(c, B1)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EProposalExpired)]
/// R8 (second half): 7 days after maturity the delayed removal is dead.
fun delayed_proposal_expires_seven_days_after_maturity() {
    let (mut sc, mut clock) = two_members();
    let id = propose_remove(&mut sc, &clock, A1, B1);
    clock.increment_for_testing(REMOVAL_DELAY_MS + PROPOSAL_TTL_MS + 1);
    execute_as(&mut sc, &clock, A1, id);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EWrongVersion)]
/// PAT-VM-1: governance writes carry the same version gate as anchoring.
fun propose_on_old_version_aborts() {
    let (mut sc, clock) = start();
    sc.next_tx(A1);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::set_version_for_test(&mut chain, 0);
    aa::propose_add_signer(&mut chain, B1, REF_B, &clock, sc.ctx());
    ts::return_shared(chain);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EWrongVersion)]
/// PAT-VM-1: prune needs no authority but is still a write.
fun prune_on_old_version_aborts() {
    let (mut sc, mut clock) = two_members();
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    clock.increment_for_testing(PROPOSAL_TTL_MS + 1);
    sc.next_tx(X);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::set_version_for_test(&mut chain, 0);
    aa::prune(&mut chain, id, &clock, sc.ctx());
    ts::return_shared(chain);
    finish(sc, clock);
}

// === Fix round 1: delay restarts after a list change; delay start is an event ===

const HOUR_MS: u64 = 3_600_000;

/// Reviewer's scenario up to the moment before A executes #1, at t = 80h.
/// t=0: A proposes removing B1 (#1); a one-person decision, delay starts at 0.
/// t=1h: B adds B2 (A approves); B stays recused on #1 (A proposed it, R5
/// rev4), but the list changed.
/// t=80h: B proposes removing B2 and A approves; B2 is gone, so #1 is a
/// one-person removal again, but the list changed since its delay started.
fun restart_setup(): (Scenario, Clock, u64) {
    let (mut sc, mut clock) = two_members();
    let remove_b1 = propose_remove(&mut sc, &clock, A1, B1);
    clock.increment_for_testing(HOUR_MS);
    let add_b2 = propose_add(&mut sc, &clock, B1, B2, REF_B);
    approve_as(&mut sc, &clock, A1, add_b2);
    clock.increment_for_testing(79 * HOUR_MS);
    let remove_b2 = propose_remove(&mut sc, &clock, B1, B2);
    approve_as(&mut sc, &clock, A1, remove_b2);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B2)));
    (sc, clock, remove_b1)
}

#[test]
/// R16 rev3 (a): the old start (t=0, already 80h > 72h ago) does not count
/// after the list changed. execute_matured restarts the delay from t=80h
/// instead of removing B1, emits the restart, and B can still veto.
fun delay_restarts_after_list_change_and_subject_can_veto() {
    let (mut sc, clock, remove_b1) = restart_setup();
    execute_as(&mut sc, &clock, A1, remove_b1);
    let started = event::events_by_type<aa::RemovalDelayStarted>();
    let cid = chain_id(&mut sc);
    let t = 80 * HOUR_MS;
    assert!(
        started == vector[
            aa::removal_delay_started_for_test(
                cid, remove_b1, t, t + REMOVAL_DELAY_MS, t + REMOVAL_DELAY_MS + PROPOSAL_TTL_MS,
            ),
        ],
    );
    assert!(read!(&mut sc, |c| aa::is_signer(c, B1)));
    assert!(read!(&mut sc, |c| aa::has_proposal(c, remove_b1)));
    veto_as(&mut sc, B1, remove_b1);
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, remove_b1)));
    assert!(read!(&mut sc, |c| aa::is_signer(c, B1)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::ENotMatured)]
/// R16 rev3 (b): after the restart, the full 72h must pass again.
fun restarted_delay_execute_before_new_maturity_aborts() {
    let (mut sc, mut clock, remove_b1) = restart_setup();
    execute_as(&mut sc, &clock, A1, remove_b1); // restarts at 80h
    clock.increment_for_testing(REMOVAL_DELAY_MS - 1);
    execute_as(&mut sc, &clock, A1, remove_b1);
    finish(sc, clock);
}

#[test]
/// R16 rev3 (b): exactly 72h after the restart, execution succeeds.
fun restarted_delay_executes_after_new_maturity() {
    let (mut sc, mut clock, remove_b1) = restart_setup();
    execute_as(&mut sc, &clock, A1, remove_b1);
    clock.increment_for_testing(REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, A1, remove_b1);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    finish(sc, clock);
}

#[test]
/// R16 rev3 (c) + R8: expiry after a restart is restart + 72h + 7d. One
/// millisecond before it, execution still works (the expiry recorded at t=0
/// was 72h + 7d, long gone by then).
fun restarted_delay_live_until_new_expiry() {
    let (mut sc, mut clock, remove_b1) = restart_setup();
    execute_as(&mut sc, &clock, A1, remove_b1);
    clock.increment_for_testing(REMOVAL_DELAY_MS + PROPOSAL_TTL_MS - 1);
    execute_as(&mut sc, &clock, A1, remove_b1);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EProposalExpired)]
/// R16 rev3 (c) + R8: at restart + 72h + 7d the proposal is dead.
fun restarted_delay_expires_at_new_expiry() {
    let (mut sc, mut clock, remove_b1) = restart_setup();
    execute_as(&mut sc, &clock, A1, remove_b1);
    clock.increment_for_testing(REMOVAL_DELAY_MS + PROPOSAL_TTL_MS);
    execute_as(&mut sc, &clock, A1, remove_b1);
    finish(sc, clock);
}

#[test]
/// Finding 2: a delay that starts at creation is recorded with its three
/// times; ProposalCreated keeps the undelayed expiry, superseded by it.
fun delay_started_event_at_proposal_creation() {
    let (mut sc, mut clock) = two_members();
    clock.increment_for_testing(1000);
    let id = propose_remove(&mut sc, &clock, A1, B1);
    let created = event::events_by_type<aa::ProposalCreated>();
    let started = event::events_by_type<aa::RemovalDelayStarted>();
    let cid = chain_id(&mut sc);
    assert!(created.length() == 1);
    assert!(
        started == vector[
            aa::removal_delay_started_for_test(
                cid, id, 1000, 1000 + REMOVAL_DELAY_MS, 1000 + REMOVAL_DELAY_MS + PROPOSAL_TTL_MS,
            ),
        ],
    );
    finish(sc, clock);
}

#[test]
/// Finding 2: a delay started by execute_matured (list shrank) is recorded.
fun delay_started_event_on_execute_matured() {
    let (mut sc, mut clock) = three_members();
    let remove_c = propose_remove(&mut sc, &clock, A1, C1);
    let remove_b = propose_remove(&mut sc, &clock, A1, B1);
    approve_as(&mut sc, &clock, C1, remove_b);
    clock.increment_for_testing(5000);
    execute_as(&mut sc, &clock, A1, remove_c);
    let started = event::events_by_type<aa::RemovalDelayStarted>();
    let cid = chain_id(&mut sc);
    assert!(
        started == vector[
            aa::removal_delay_started_for_test(
                cid, remove_c, 5000, 5000 + REMOVAL_DELAY_MS, 5000 + REMOVAL_DELAY_MS + PROPOSAL_TTL_MS,
            ),
        ],
    );
    finish(sc, clock);
}

#[test]
/// Threshold changes are not list changes: a started delay survives them.
fun threshold_change_does_not_restart_delay() {
    let (mut sc, mut clock) = two_members();
    let id = propose_remove(&mut sc, &clock, A1, B1);
    let t = propose_thresholds(&mut sc, &clock, A1, 3, 2);
    approve_as(&mut sc, &clock, B1, t);
    assert!(read!(&mut sc, |c| aa::admin_threshold(c)) == 3);
    clock.increment_for_testing(REMOVAL_DELAY_MS);
    execute_as(&mut sc, &clock, A1, id);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    finish(sc, clock);
}

#[test]
/// Any add is a list change: A adds a second address while B's removal is in
/// its delay; at 73h the old start no longer counts and the delay restarts.
fun delay_restarts_after_an_add_only() {
    let (mut sc, mut clock) = two_members();
    let remove_b1 = propose_remove(&mut sc, &clock, A1, B1);
    clock.increment_for_testing(HOUR_MS);
    let add_a2 = propose_add(&mut sc, &clock, A1, A2, REF_A);
    approve_as(&mut sc, &clock, B1, add_a2);
    clock.increment_for_testing(72 * HOUR_MS);
    execute_as(&mut sc, &clock, A1, remove_b1);
    assert!(read!(&mut sc, |c| aa::is_signer(c, B1)));
    assert!(read!(&mut sc, |c| aa::has_proposal(c, remove_b1)));
    finish(sc, clock);
}

#[test]
/// Any remove is a list change: A drops its second address while B's removal
/// is in its delay; at 73h the delay restarts instead of executing.
fun delay_restarts_after_a_remove_only() {
    let (mut sc, mut clock) = two_members_a_has_two_addresses();
    let remove_b1 = propose_remove(&mut sc, &clock, A1, B1);
    clock.increment_for_testing(HOUR_MS);
    let remove_a2 = propose_remove(&mut sc, &clock, A1, A2);
    approve_as(&mut sc, &clock, B1, remove_a2);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, A2)));
    clock.increment_for_testing(72 * HOUR_MS);
    execute_as(&mut sc, &clock, A1, remove_b1);
    assert!(read!(&mut sc, |c| aa::is_signer(c, B1)));
    assert!(read!(&mut sc, |c| aa::has_proposal(c, remove_b1)));
    finish(sc, clock);
}

// === Task 3 fix round 1 (rev4): R5 recusal by proposer, R2 approvals bound to member ===

/// Members A (A1), B (B1, B2), C (C1); admin threshold 2.
fun three_members_b_has_two_addresses(): (Scenario, Clock) {
    let (mut sc, clock) = three_members();
    let id = propose_add(&mut sc, &clock, B1, B2, REF_B);
    approve_as(&mut sc, &clock, A1, id);
    assert!(read!(&mut sc, |c| aa::is_signer(c, B2)));
    (sc, clock)
}

#[test]
/// R5 (rev4): "another member" is judged by the proposer's member recorded at
/// creation. B1 proposes dropping B2 (B's own rotation), then B1 itself is
/// removed by A and C before execution. The proposal is still B's own: B is
/// not recused, B2 may approve (B1's earlier vote no longer counts, R2), and
/// B2 plus A meet min(2, 3) = 2.
fun proposer_member_record_survives_proposer_address_removal() {
    let (mut sc, clock) = three_members_b_has_two_addresses();
    let rotate = propose_remove(&mut sc, &clock, B1, B2); // B = 1 of 2
    let remove_b1 = propose_remove(&mut sc, &clock, A1, B1);
    approve_as(&mut sc, &clock, C1, remove_b1); // B recused; A, C = 2
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    assert!(read!(&mut sc, |c| aa::has_proposal(c, rotate)));

    approve_as(&mut sc, &clock, B2, rotate); // B = 1 again (from B2)
    assert!(read!(&mut sc, |c| aa::is_signer(c, B2)));
    approve_as(&mut sc, &clock, A1, rotate); // B, A = 2
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B2)));
    assert!(read!(&mut sc, |c| aa::signer_count(c)) == 2);
    finish(sc, clock);
}

#[test]
/// R2 (rev4): an address removed and re-added under the SAME member brings
/// its approval back, because it is the same member's vote. Admin threshold 3:
/// A, B1 (as B, re-added as B) and C = 3 executes.
fun readded_under_same_member_old_approval_counts_again() {
    let (mut sc, clock) = three_members();
    set_admin_threshold(&mut sc, &clock, 3);
    let p = propose_add(&mut sc, &clock, A1, D1, REF_D); // A
    approve_as(&mut sc, &clock, B1, p); // A, B = 2 of 3

    let rm = propose_remove(&mut sc, &clock, A1, B1); // B recused: min(3, 2) = 2
    approve_as(&mut sc, &clock, C1, rm);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    let add = propose_add(&mut sc, &clock, A1, B1, REF_B); // min(3, 2) = 2
    approve_as(&mut sc, &clock, C1, add);
    assert!(read!(&mut sc, |c| aa::member_ref_of(c, B1)) == REF_B);

    approve_as(&mut sc, &clock, C1, p); // A, B (old, same member), C = 3
    assert!(read!(&mut sc, |c| aa::is_signer(c, D1)));
    finish(sc, clock);
}

#[test]
/// R2 (rev4): B holds B1 and B2. B1 approves P as B, is removed, and is
/// re-added as member Z. B still exists (via B2), but B1's old approval no
/// longer counts for B either: B1's member is now Z, not the B it approved
/// as. So A + C = 2 of 3 leaves P open, and B2 may still approve for B.
fun readded_address_old_approval_does_not_count_for_its_old_member() {
    let (mut sc, clock) = three_members_b_has_two_addresses();
    set_admin_threshold(&mut sc, &clock, 3);
    let p = propose_add(&mut sc, &clock, A1, D1, REF_D); // A
    approve_as(&mut sc, &clock, B1, p); // A, B = 2 of 3

    let rm = propose_remove(&mut sc, &clock, A1, B1); // B recused: min(3, 2) = 2
    approve_as(&mut sc, &clock, C1, rm);
    assert!(!read!(&mut sc, |c| aa::is_signer(c, B1)));
    let add = propose_add(&mut sc, &clock, A1, B1, b"member-z"); // min(3, 3) = 3
    approve_as(&mut sc, &clock, C1, add);
    approve_as(&mut sc, &clock, B2, add);
    assert!(read!(&mut sc, |c| aa::member_ref_of(c, B1)) == b"member-z");

    approve_as(&mut sc, &clock, C1, p); // A, C = 2: B1's vote as B is void
    assert!(!read!(&mut sc, |c| aa::is_signer(c, D1)));
    approve_as(&mut sc, &clock, B2, p); // A, C, B = 3
    assert!(read!(&mut sc, |c| aa::is_signer(c, D1)));
    finish(sc, clock);
}
