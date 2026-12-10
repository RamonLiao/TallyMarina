/// Vote counting (design §5.1 step (e), R2, R5): a member's vote counts once
/// however many valid approvals it holds, a recused member's earlier approval
/// does not count, and `execute_matured` on a count that is not met aborts.
///
/// Each test reaches a state where the deciding check is one specific guard
/// in `counted_approvers` / `settle`; dropping that guard makes it fail:
///   per-member de-dup (`!voted.contains`)  → `vc_readd_same_member_*`
///   eligible filter (`eligible.contains`)  → `vc_recused_subject_*`
///   `EVotesNotMet` assert                  → both `*_execute_aborts` tests
///
/// Cast: member A holds A1 (and A2), members B, C, D hold one address each,
/// E is added by the proposal under test. X is never a signer.
#[test_only]
module audit_anchor::vote_count_tests;

use audit_anchor::audit_anchor::{Self as aa, EntityAnchorChain};
use sui::clock::{Self, Clock};
use sui::test_scenario::{Self as ts, Scenario};

const A1: address = @0xA1;
const A2: address = @0xA2;
const B1: address = @0xB1;
const C1: address = @0xC1;
const D1: address = @0xD1;
const E1: address = @0xE1;
const X: address = @0x99;

const REF_A: vector<u8> = b"member-a";
const REF_B: vector<u8> = b"member-b";
const REF_C: vector<u8> = b"member-c";
const REF_D: vector<u8> = b"member-d";
const REF_E: vector<u8> = b"member-e";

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

fun execute_as(sc: &mut Scenario, clock: &Clock, who: address, id: u64) {
    sc.next_tx(who);
    let mut chain = sc.take_shared<EntityAnchorChain>();
    aa::execute_matured(&mut chain, id, clock, sc.ctx());
    ts::return_shared(chain);
}

/// Members A (A1, A2), B, C; admin threshold 3.
fun a_two_addresses_b_c_threshold_three(): (Scenario, Clock) {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, B1, REF_B);
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    approve_as(&mut sc, &clock, B1, id);
    let id = propose_thresholds(&mut sc, &clock, A1, 3, 2);
    approve_as(&mut sc, &clock, B1, id);
    let id = propose_add(&mut sc, &clock, A1, A2, REF_A);
    approve_as(&mut sc, &clock, B1, id);
    approve_as(&mut sc, &clock, C1, id);
    assert!(read!(&mut sc, |c| aa::admin_threshold(c)) == 3);
    assert!(read!(&mut sc, |c| aa::is_signer(c, A2)));
    (sc, clock)
}

/// Members A (A1, A2), B, C, D; admin threshold `admin`.
fun a_two_addresses_b_c_d(admin: u64): (Scenario, Clock) {
    let (mut sc, clock) = start();
    propose_add(&mut sc, &clock, A1, B1, REF_B);
    let id = propose_add(&mut sc, &clock, A1, C1, REF_C);
    approve_as(&mut sc, &clock, B1, id);
    let id = propose_thresholds(&mut sc, &clock, A1, admin, 2);
    approve_as(&mut sc, &clock, B1, id);
    let id = propose_add(&mut sc, &clock, A1, D1, REF_D);
    approve_as(&mut sc, &clock, B1, id);
    approve_as(&mut sc, &clock, C1, id);
    let id = propose_add(&mut sc, &clock, A1, A2, REF_A);
    approve_as(&mut sc, &clock, B1, id);
    approve_as(&mut sc, &clock, C1, id);
    if (admin == 4) approve_as(&mut sc, &clock, D1, id);
    assert!(read!(&mut sc, |c| aa::admin_threshold(c)) == admin);
    assert!(read!(&mut sc, |c| aa::is_signer(c, A2)));
    assert!(read!(&mut sc, |c| aa::is_signer(c, D1)));
    (sc, clock)
}

/// On `target` (proposed by B, needing all four members): A approves with A1,
/// A1 is rotated out, A approves again with A2, A1 is re-added under A. A now
/// holds two approvals that are both valid (R2: re-added under the same
/// member, the old approval comes back).
fun two_valid_approvals_by_a(sc: &mut Scenario, clock: &Clock, target: u64) {
    approve_as(sc, clock, A1, target);
    let rot = propose_remove(sc, clock, A2, A1); // own address: nobody recused
    approve_as(sc, clock, B1, rot);
    approve_as(sc, clock, C1, rot);
    approve_as(sc, clock, D1, rot);
    assert!(!read!(sc, |c| aa::is_signer(c, A1)));
    approve_as(sc, clock, A2, target); // A1's approval is void, so this is allowed
    let re = propose_add(sc, clock, A2, A1, REF_A);
    approve_as(sc, clock, B1, re);
    approve_as(sc, clock, C1, re);
    approve_as(sc, clock, D1, re);
    assert!(read!(sc, |c| aa::member_ref_of(c, A1)) == REF_A);
}

// =====================================================================
// Per-member de-duplication (R2)
// =====================================================================

#[test]
/// A member with two valid approvals is one vote. Four members, admin 4:
/// B proposes, A has approved twice (A1 and A2, both valid), C approves —
/// that is three members, so the proposal stays open. Counting addresses
/// instead of members would see four approvals and add E with D never asked.
fun vc_readd_same_member_counts_once_on_approve() {
    let (mut sc, clock) = a_two_addresses_b_c_d(4);
    let target = propose_add(&mut sc, &clock, B1, E1, REF_E);
    two_valid_approvals_by_a(&mut sc, &clock, target);

    approve_as(&mut sc, &clock, C1, target); // B, A, C: 3 of 4
    assert!(read!(&mut sc, |c| aa::has_proposal(c, target)));
    assert!(!read!(&mut sc, |c| aa::is_signer(c, E1)));

    approve_as(&mut sc, &clock, D1, target); // the fourth member decides
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, target)));
    assert!(read!(&mut sc, |c| aa::is_signer(c, E1)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EVotesNotMet)]
/// Same double approval on the `execute_matured` path, where an unmet count
/// must abort rather than return quietly. Three members, admin 3: B proposes,
/// A has two valid approvals — two members, so executing aborts. Counting A
/// twice would add D on A and B alone.
fun vc_readd_same_member_counts_once_execute_aborts() {
    let (mut sc, clock) = a_two_addresses_b_c_threshold_three();
    let target = propose_add(&mut sc, &clock, B1, D1, REF_D);
    approve_as(&mut sc, &clock, A1, target);
    let rot = propose_remove(&mut sc, &clock, A2, A1);
    approve_as(&mut sc, &clock, B1, rot);
    approve_as(&mut sc, &clock, C1, rot);
    approve_as(&mut sc, &clock, A2, target);
    let re = propose_add(&mut sc, &clock, A2, A1, REF_A);
    approve_as(&mut sc, &clock, B1, re);
    approve_as(&mut sc, &clock, C1, re);
    assert!(read!(&mut sc, |c| aa::is_signer(c, A1)));
    execute_as(&mut sc, &clock, B1, target);
    finish(sc, clock);
}

// =====================================================================
// Eligible-member filter (R5)
// =====================================================================

/// A proposes removing its own A2 (nobody recused) and B approves. Then A2
/// leaves (B proposes, A recused) and comes back under B. The first proposal
/// is now another member's removal of one of B's addresses: B is recused,
/// yet B1's approval is still valid. `others` are the members besides B who
/// remove A2 (all non-recused members). Returns the first proposal's id.
fun recused_subject_with_valid_approval(sc: &mut Scenario, clock: &Clock, others: vector<address>): u64 {
    let p = propose_remove(sc, clock, A1, A2);
    approve_as(sc, clock, B1, p);
    let r = propose_remove(sc, clock, B1, A2);
    others.do!(|who| approve_as(sc, clock, who, r));
    assert!(!read!(sc, |c| aa::is_signer(c, A2)));
    let re = propose_add(sc, clock, B1, A2, REF_B);
    approve_as(sc, clock, A1, re);
    approve_as(sc, clock, C1, re); // A, B, C: enough with admin 3
    assert!(read!(sc, |c| aa::member_ref_of(c, A2)) == REF_B);
    p
}

#[test]
/// A recused member's earlier approval does not count. Four members, admin 3:
/// with B recused the eligible members are A, C, D and all three are needed.
/// A and C have approved, so the removal stays open; counting B's leftover
/// approval would remove B's address A2 without D.
fun vc_recused_subject_prior_approval_not_counted_on_approve() {
    let (mut sc, clock) = a_two_addresses_b_c_d(3);
    let p = recused_subject_with_valid_approval(&mut sc, &clock, vector[C1, D1]);

    approve_as(&mut sc, &clock, C1, p); // A, C of A, C, D
    assert!(read!(&mut sc, |c| aa::has_proposal(c, p)));
    assert!(read!(&mut sc, |c| aa::is_signer(c, A2)));

    approve_as(&mut sc, &clock, D1, p); // the last eligible member decides
    assert!(!read!(&mut sc, |c| aa::has_proposal(c, p)));
    assert!(!read!(&mut sc, |c| aa::is_signer(c, A2)));
    finish(sc, clock);
}

#[test, expected_failure(abort_code = aa::EVotesNotMet)]
/// Same leftover approval on the `execute_matured` path. Three members,
/// admin 3: with B recused, A and C are eligible and both needed. Only A has
/// voted, so executing aborts; counting B would remove A2 without C.
fun vc_recused_subject_prior_approval_not_counted_execute_aborts() {
    let (mut sc, clock) = a_two_addresses_b_c_threshold_three();
    let p = recused_subject_with_valid_approval(&mut sc, &clock, vector[C1]);
    execute_as(&mut sc, &clock, C1, p);
    finish(sc, clock);
}
