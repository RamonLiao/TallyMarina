/**
 * Design 1c C5a, C5b: a month that is anchored, reopened and corrected closes and is anchored again; an anchor proposal
 * from before the reopening cannot put the old books on chain.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { loginAs } from '../helpers/auth.js';
import { signedInject, type TestApp } from '../helpers/app.js';
import { answer, C, monthsOf, SUI, type Months } from '../helpers/month.js';
import { buildChainApp } from '../support/chainApp.js';
import type { FakeChain } from '../support/fakeChain.js';
import { encodeReconBreakId } from '../../src/reconciliation/breakId.js';
import { addMember } from '../../src/store/tenancyStore.js';
import { getEntity } from '../../src/store/entityStore.js';
import { getSnapshot } from '../../src/store/snapshotStore.js';

const MAY = '2026-05';
let app: TestApp;
let fake: FakeChain;
let c: Months;
beforeEach(async () => {
  ({ app, fake } = await buildChainApp());
  c = monthsOf(app, { first: MAY });
});
afterEach(async () => { await app.close(); });

const ok = async (r: Promise<LightMyRequestResponse>, status = 200) => {
  const got = await r;
  expect(got.statusCode, got.body).toBe(status);
  return got;
};
type Who = { cookie: string; signer: TestApp['session']['signer'] };
const send = (who: Who, path: string, payload: Record<string, unknown> = {}) =>
  signedInject(app, who, { method: 'POST', url: `/entities/${C}/${path}`, payload } as InjectOptions);
const prepare = (who: Who, intent: Record<string, unknown>) => send(who, 'chain/tx', { sender: who.signer.address, intent });
const execute = (who: Who, digest: string) => send(who, 'chain/tx/execute', { digest, signature: 'sig' });
const digestOf = (r: LightMyRequestResponse) => (r.json() as { digest: string }).digest;
const chainTx = async (who: Who, intent: Record<string, unknown>) =>
  (await ok(execute(who, digestOf(await ok(prepare(who, intent)))))).json() as { anchor: { seq: number } | null; chain: { proposals: { id: string; iCanApprove: boolean }[] } };

const decideBreak = (state = 'dismissed') =>
  c.post(`recon-breaks/${encodeURIComponent(encodeReconBreakId('0xw', SUI))}/disposition`, { periodId: MAY, state, reasonCode: 'timing' });
const breakLog = () => app._db.prepare('SELECT prev_state, state, decided_by FROM recon_break_disposition_log WHERE entity_id = ? ORDER BY seq').all(C);

/** One receipt in May, posted and revalued: only the reconciliation difference is left to decide. */
async function receiptPosted(day: string): Promise<void> {
  await c.receipt(`${day}T00:00:00Z`);
  await c.price(day);
  await c.classify();
  await ok(c.runRules(MAY));
  await ok(c.revalue(MAY), 201);
}
type Snapshot = { id: string; seq: number; supersedesSeq: number; status: string };
const freeze = async () => ((await ok(c.post('snapshot', { periodId: MAY }))).json() as { snapshot: Snapshot }).snapshot;
async function mayFrozen(): Promise<Snapshot> {
  await c.price('2026-05-31');
  await receiptPosted('2026-05-10');
  await ok(decideBreak());
  await ok(c.lock(MAY));
  return freeze();
}
async function reopenMay(approver: Who = app.session): Promise<void> {
  const { request } = (await ok(c.requestReopen(MAY), 201)).json() as { request: { id: string } };
  await ok(send(approver, `period/reopen-requests/${request.id}/approve`));
}

it('C5a: May is anchored, reopened, gets a late receipt, and closes and is anchored again', async () => {
  const first = await mayFrozen();
  await chainTx(app.session, { kind: 'createChain' });
  expect((await chainTx(app.session, { kind: 'proposeAnchor', snapshotId: first.id })).anchor).toMatchObject({ seq: 1 });
  expect(await c.cockpit(MAY)).toMatchObject({ status: 'LOCKED', anchored: true });
  expect(answer(await decideBreak())).toEqual([409, 'ANCHORED_READ_ONLY']);

  await reopenMay();
  // What was decided about the old amounts is open again; who decided what, and when it was undone, stays on record.
  expect((await c.light(MAY, 'recon')).status).toBe('red');
  expect(breakLog()).toEqual([
    { prev_state: null, state: 'dismissed', decided_by: app.session.email },
    { prev_state: 'dismissed', state: 'open', decided_by: app.session.email },
  ]);

  await receiptPosted('2026-05-20');
  expect(answer(await c.lock(MAY))).toEqual([409, 'LIGHTS_NOT_GREEN']);
  await ok(decideBreak());
  await ok(c.lock(MAY));
  const second = await freeze();
  expect(second).toMatchObject({ seq: 2, supersedesSeq: 1, status: 'FROZEN' });
  expect((await chainTx(app.session, { kind: 'proposeAnchor', snapshotId: second.id })).anchor).toMatchObject({ seq: 2 });
  const { anchors } = (await ok(app.inject({ method: 'GET', url: `/entities/${C}/anchors` }))).json() as { anchors: { superseded: boolean }[] };
  expect(anchors.map((a) => a.superseded)).toEqual([true, false]);
  expect(await c.cockpit(MAY)).toMatchObject({ anchored: true, staleAnchor: false });
});

it('reopening opens the decisions of that month only', async () => {
  await mayFrozen();
  const other = (periodId: string) => app._db.prepare(
    `INSERT INTO recon_break_disposition (entity_id, period_id, wallet, coin_type, state, reason_code, decided_by, decided_at)
     VALUES (?, ?, '0xw', ?, 'dismissed', 'timing', 'x', 1)`).run(C, periodId, SUI);
  other('2026-06');
  await reopenMay();
  expect(app._db.prepare('SELECT period_id, state FROM recon_break_disposition WHERE entity_id = ? ORDER BY period_id').all(C))
    .toEqual([{ period_id: MAY, state: 'open' }, { period_id: '2026-06', state: 'dismissed' }]);
});

it('a snapshot from before the reopening is not proposed for anchoring', async () => {
  const { id } = await mayFrozen(); // alone in the company, so proposing would anchor at once
  await chainTx(app.session, { kind: 'createChain' });
  await reopenMay();
  const calls = fake.sponsorCalls;
  expect(answer(await prepare(app.session, { kind: 'proposeAnchor', snapshotId: id }))).toEqual([409, 'PERIOD_NOT_LOCKED']);
  await receiptPosted('2026-05-20');
  await ok(decideBreak());
  await ok(c.lock(MAY));
  expect(answer(await prepare(app.session, { kind: 'proposeAnchor', snapshotId: id }))).toEqual([409, 'ANCHOR_SUPERSEDED']);
  expect(fake.sponsorCalls).toBe(calls);
});

/** Two signers; the test session proposed anchoring May and Bob's approval would execute it. */
async function anchorWaits(): Promise<{ bob: Who; proposalId: string }> {
  await chainTx(app.session, { kind: 'createChain' });
  const bob = await loginAs(app, { email: 'bob@corp.test' });
  addMember(app._db, C, bob.accountId, 1);
  await chainTx(app.session, { kind: 'proposeAddSigner', credentialAddress: bob.signer.address });
  const { id } = await mayFrozen();
  const { chain, anchor } = await chainTx(app.session, { kind: 'proposeAnchor', snapshotId: id });
  expect(anchor).toBeNull();
  return { bob, proposalId: chain.proposals[0]!.id };
}
const bobMayApprove = async (bob: Who) =>
  ((await ok(app.rawInject({ method: 'GET', url: `/entities/${C}/chain`, headers: { cookie: bob.cookie } }))).json() as
    { proposals: { iCanApprove: boolean }[] }).proposals.map((p) => p.iCanApprove);

it('C5b: once May is reopened its waiting proposal is neither approved nor executed, and relocking other books does not revive it', async () => {
  const { bob, proposalId } = await anchorWaits();
  expect(await bobMayApprove(bob)).toEqual([true]);
  const prepared = digestOf(await ok(prepare(bob, { kind: 'approve', proposalId }))); // before the reopening, handed in after it
  await reopenMay(bob);

  const calls = fake.sponsorCalls;
  for (const kind of ['approve', 'executeMatured']) {
    expect(answer(await prepare(bob, { kind, proposalId })), kind).toEqual([409, 'PERIOD_NOT_LOCKED']);
  }
  expect(await bobMayApprove(bob)).toEqual([false]);
  expect(answer(await execute(bob, prepared))).toEqual([409, 'PERIOD_NOT_LOCKED']);

  await receiptPosted('2026-05-20');
  await ok(decideBreak());
  await ok(c.lock(MAY));
  // No new snapshot yet, so the old one is still the latest: its content is the only thing wrong with it.
  for (const kind of ['approve', 'executeMatured']) {
    expect(answer(await prepare(bob, { kind, proposalId })), kind).toEqual([409, 'ANCHOR_SUPERSEDED']);
  }
  expect(await bobMayApprove(bob)).toEqual([false]);
  expect(answer(await execute(bob, prepared))).toEqual([409, 'INTENT_STATE_MISMATCH']); // written off, for good
  expect(fake.sponsorCalls).toBe(calls);
  expect(app._db.prepare('SELECT 1 FROM anchors WHERE entity_id = ?').all(C)).toEqual([]);
});

it('a month locked again with the same books can still be anchored by the waiting proposal', async () => {
  const { bob, proposalId } = await anchorWaits();
  await reopenMay(bob);
  await ok(decideBreak());
  await ok(c.lock(MAY));
  expect((await chainTx(bob, { kind: 'approve', proposalId })).anchor).toMatchObject({ seq: 1 });
});

const count = (table: string) => (app._db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE entity_id = ?`).get(C) as { n: number }).n;
/** Bob hands in what he prepared while May was locked. It must not reach the sponsor, nor be recorded. */
async function refusedAtHandOver(bob: Who, digest: string, code: string): Promise<void> {
  const executed = fake.executeCalls;
  expect(answer(await execute(bob, digest))).toEqual([409, code]);
  expect([fake.executeCalls, count('anchors')]).toEqual([executed, 0]);
  expect(app._db.prepare('SELECT status FROM chain_tx WHERE digest = ?').get(digest)).toEqual({ status: 'NOT_LANDED' });
}

// The chain compares ids as numbers, the database as text: "07" and "7" are one proposal there and two here.
it('C5b: writing the proposal id with leading zeros does not get an approval past the reopening', async () => {
  const { bob, proposalId } = await anchorWaits();
  const digest = digestOf(await ok(prepare(bob, { kind: 'approve', proposalId: `0${proposalId}` })));
  await reopenMay(bob);
  await refusedAtHandOver(bob, digest, 'PERIOD_NOT_LOCKED');
});

it('a padded id is stored as the canonical one, so asking again replaces the first request', async () => {
  const { bob, proposalId } = await anchorWaits();
  const first = digestOf(await ok(prepare(bob, { kind: 'approve', proposalId: `00${proposalId}` })));
  const second = digestOf(await ok(prepare(bob, { kind: 'approve', proposalId })));
  const row = (digest: string) => app._db.prepare('SELECT status, intent_json FROM chain_tx WHERE digest = ?').get(digest);
  const intent_json = JSON.stringify({ kind: 'approve', proposalId });
  expect([row(first), row(second)]).toEqual([{ status: 'NOT_LANDED', intent_json }, { status: 'AWAITING_SIGNATURE', intent_json }]);
});

/** Bob can approve either of two live proposals with May's content, both made straight on chain: neither is linked to the snapshot. */
async function twoUnlinkedProposals(): Promise<{ bob: Who; proposalId: string; snapshotId: string }> {
  await chainTx(app.session, { kind: 'createChain' });
  const bob = await loginAs(app, { email: 'bob@corp.test' });
  addMember(app._db, C, bob.accountId, 1);
  await chainTx(app.session, { kind: 'proposeAddSigner', credentialAddress: bob.signer.address });
  const { id } = await mayFrozen();
  const snap = getSnapshot(app._db, id)!;
  const chainObjectId = getEntity(app._db, C)!.chainObjectId!;
  for (let i = 0; i < 2; i++) {
    const { outcome } = await fake.direct(app.session.signer.address, {
      kind: 'proposeAnchor', chainObjectId, baseSeq: 0n, args: {
        manifestHash: Buffer.from(snap.manifestHash.replace(/^0x/, ''), 'hex'), merkleRoot: Buffer.from(snap.merkleRoot.replace(/^0x/, ''), 'hex'),
        periodId: new TextEncoder().encode(MAY), supersedesSeq: 0n,
      },
    });
    expect(outcome.status).toBe('success');
  }
  expect(await bobMayApprove(bob)).toEqual([true, true]); // the read reconciles
  expect(getSnapshot(app._db, id)).toMatchObject({ status: 'FROZEN', proposalId: null });
  return { bob, snapshotId: id, proposalId: fake.stateOf(chainObjectId).proposals[0]!.id.toString() };
}

it('C5b: an approval of a proposal no snapshot is linked to is refused after the reopening too', async () => {
  const { bob, proposalId } = await twoUnlinkedProposals();
  const digest = digestOf(await ok(prepare(bob, { kind: 'approve', proposalId })));
  await reopenMay(bob);
  await refusedAtHandOver(bob, digest, 'PERIOD_NOT_LOCKED');
});

// Fail closed. Neither row can be written by this version; both say "this may anchor, and I cannot tell what".
it.each([
  ['its snapshot is not known', 'UPDATE chain_tx SET snapshot_id = NULL WHERE digest = ?'],
  ['it was prepared before the record said what it is about', 'UPDATE chain_tx SET can_anchor = NULL, snapshot_id = NULL WHERE digest = ?'],
])('an approval is not handed over when %s, even with May still locked', async (_name, sql) => {
  const { bob, proposalId } = await anchorWaits();
  const digest = digestOf(await ok(prepare(bob, { kind: 'approve', proposalId })));
  app._db.prepare(sql).run(digest);
  await refusedAtHandOver(bob, digest, 'INTENT_STATE_MISMATCH');
});

it('an anchor approval prepared and handed in while May stays locked goes through, padded id or not', async () => {
  const { bob, proposalId } = await anchorWaits();
  const digest = digestOf(await ok(prepare(bob, { kind: 'approve', proposalId: `0${proposalId}` })));
  expect((await ok(execute(bob, digest))).json()).toMatchObject({ status: 'SUCCEEDED', anchor: { seq: 1 } });
  expect(count('anchors')).toBe(1);
});

it('after a reopening signers can still be changed and the stale proposal withdrawn', async () => {
  const { bob, proposalId } = await anchorWaits();
  const carol = await loginAs(app, { email: 'carol@corp.test' });
  addMember(app._db, C, carol.accountId, 1);
  const { chain } = await chainTx(app.session, { kind: 'proposeAddSigner', credentialAddress: carol.signer.address });
  const addCarol = chain.proposals.find((p) => p.id !== proposalId)!.id;
  const approval = digestOf(await ok(prepare(bob, { kind: 'approve', proposalId: addCarol })));
  const withdrawal = digestOf(await ok(prepare(app.session, { kind: 'withdraw', proposalId })));
  await reopenMay(bob);
  expect((await ok(execute(bob, approval))).json()).toMatchObject({ status: 'SUCCEEDED' });
  expect((await ok(execute(app.session, withdrawal))).json()).toMatchObject({ status: 'SUCCEEDED' });
  const state = fake.stateOf(getEntity(app._db, C)!.chainObjectId!);
  expect([state.signers.length, state.proposals.length]).toEqual([3, 0]);
});
