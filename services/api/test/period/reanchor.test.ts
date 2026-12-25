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
