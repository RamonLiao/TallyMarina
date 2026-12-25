/**
 * Design 1c §4, §8, §8.2: checks that looked at the whole company look at one month.
 * WHY: with one period the difference did not show. With two, anchoring May froze every later month's decisions, June's
 * entries turned up in May's reconciliation, and a policy change in June rewrote what May had already reported.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import type { Db } from '../../src/store/db.js';
import type { GeminiClient } from '../../src/ai/geminiClient.js';
import { addTestMember, buildTestApp, stubClassifyClient, type TestApp } from '../helpers/app.js';
import { seedSnapshot } from '../helpers.js';
import { answer, C, monthsOf, SUI, type Months } from '../helpers/month.js';
import { lockThrough, withPeriods } from '../helpers/periods.js';
import { insertEntity } from '../../src/store/entityStore.js';
import { encodeReconBreakId } from '../../src/reconciliation/breakId.js';
import { collectBreaks } from '../../src/reconciliation/collect.js';
import { getReconDisposition } from '../../src/store/reconBreakStore.js';
import { getDisposition } from '../../src/store/dispositionStore.js';
import { getProposal, insertProposal, listProposals } from '../../src/store/proposalStore.js';
import { policyForPeriod } from '../../src/store/policyStore.js';

let app: TestApp;
let db: Db;
let c: Months;

/** Classification leaves every event in review; the triage agent proposes to defer. */
const reviewClient: GeminiClient = {
  async generateJson(_m: string, prompt: string) {
    return (/exceptionId/.test(prompt)
      ? { action: 'deferred', reasonCode: 'PENDING_DOC', reasonNote: null, rationale: 'why', confidence: 0.8 }
      : { eventType: 'DIGITAL_ASSET_RECEIPT', economicPurpose: 'X', counterparty: null, confidence: 0.5, reasoning: 'r' }) as never;
  },
};

async function company(first: string, client: GeminiClient = stubClassifyClient): Promise<void> {
  app = await buildTestApp(false, client);
  db = app._db;
  c = monthsOf(app, { first });
}
const ok = async (r: Promise<LightMyRequestResponse>, status = 200) => {
  const got = await r;
  expect(got.statusCode, got.body).toBe(status);
  return got;
};
const get = async (path: string) => (await ok(app.inject({ method: 'GET', url: `/entities/${C}/${path}` }))).json() as Record<string, any>;
const rows = (table: string) => db.prepare(`SELECT * FROM ${table} WHERE entity_id = ? ORDER BY rowid`).all(C);
const BREAK = encodeReconBreakId('0xw', SUI);

/** An entry written straight into a month, moving `qty` SUI in wallet 0xw. `amount` can be made corrupt. */
let n = 0;
function entry(periodId: string, o: { qty?: string; amount?: string } = {}): void {
  n += 1;
  db.prepare("INSERT INTO events (id, entity_id, raw_json, status, period_id) VALUES (?, ?, '{\"wallet\":\"0xw\"}', 'POSTED', ?)").run(`ev-${n}`, C, periodId);
  const lines = [
    { account: 'DigitalAssets', side: 'DEBIT', amountMinor: o.amount ?? '7', origCoinType: SUI, origQtyMinor: o.qty ?? '5' },
    { account: 'AccountsReceivable', side: 'CREDIT', amountMinor: '7', origCoinType: null, origQtyMinor: null },
  ];
  db.prepare(`INSERT INTO journal_entries (id, entity_id, event_id, je_json, idempotency_key, leaf_hash, period_id)
    VALUES (?, ?, ?, ?, ?, 'h', ?)`).run(`je-${n}`, C, `ev-${n}`, JSON.stringify({ lines }), `k-${n}`, periodId);
}
const anchored = (periodId: string) => seedSnapshot(db, { id: `snap-${periodId}`, entityId: C, periodId, status: 'ANCHORED' });

describe('who may decide what, by month (C2, C4)', () => {
  const M = '2026-05';
  let eventId = '';
  let proposal = 0;

  /** The state May is in when somebody tries to decide something of it. */
  const STATES: Record<string, () => Promise<void>> = {
    active: () => company('2026-05', reviewClient),
    'active, the month before anchored': async () => {
      await company('2026-04', reviewClient);
      lockThrough(db, C, '2026-04');
      anchored('2026-04');
    },
    'after the active month': () => company('2026-04', reviewClient),
    'locked, not anchored': () => company('2026-05', reviewClient),
    'locked and anchored': () => company('2026-05', reviewClient),
    'anchored, then reopened': () => company('2026-05', reviewClient),
  };
  /** May has an event in review, a difference and an open proposal; then it is brought into `state`. */
  async function may(state: string): Promise<void> {
    await STATES[state]!();
    eventId = await c.receipt('2026-05-10T00:00:00Z');
    await c.classify();
    entry(M);
    proposal = insertProposal(db, {
      exceptionId: `CLASSIFY_REVIEW:${eventId}`, eventId, entityId: C, periodId: M, action: 'dismissed',
      reasonCode: 'DUPLICATE_CONFIRMED', reasonNote: null, rationale: 'same receipt', confidence: 0.9, model: 'm', createdAt: 1,
    }).id;
    if (/^locked|^anchored/.test(state)) lockThrough(db, C, M);
    if (/and anchored$|^anchored/.test(state)) anchored(M);
    if (/reopened$/.test(state)) {
      const { request } = (await ok(c.requestReopen(M), 201)).json() as { request: { id: string } };
      await ok(c.approveReopen(request.id));
    }
  }

  const ACTIONS: Record<string, { send: () => Promise<LightMyRequestResponse>; written: () => unknown }> = {
    'deciding an exception': {
      send: () => app.inject({
        method: 'POST', url: `/exceptions/${encodeURIComponent(`CLASSIFY_REVIEW:${eventId}`)}/disposition`,
        payload: { periodId: M, state: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' },
      }),
      written: () => getDisposition(db, 'CLASSIFY_REVIEW', eventId)?.state ?? null,
    },
    'deciding a reconciliation difference': {
      send: () => c.post(`recon-breaks/${encodeURIComponent(BREAK)}/disposition`, { periodId: M, state: 'dismissed', reasonCode: 'timing' }),
      written: () => getReconDisposition(db, C, M, '0xw', SUI)?.state ?? null,
    },
    'accepting a proposal': {
      send: () => app.inject({ method: 'POST', url: `/triage/proposals/${proposal}/accept` }),
      written: () => { const s = getProposal(db, proposal)!.status; return s === 'proposed' ? getDisposition(db, 'CLASSIFY_REVIEW', eventId) : s; },
    },
    'rejecting a proposal': {
      send: () => app.inject({ method: 'POST', url: `/triage/proposals/${proposal}/reject` }),
      written: () => { const s = getProposal(db, proposal)!.status; return s === 'proposed' ? null : s; },
    },
  };
  const OPEN = ['active', 'active, the month before anchored', 'locked, not anchored', 'anchored, then reopened'];
  const names = Object.keys(ACTIONS);

  it.each(names.flatMap((a) => OPEN.map((s) => [a, s])))('%s is possible while its month is %s', async (action, state) => {
    await may(state!);
    const { send, written } = ACTIONS[action!]!;
    await ok(send());
    expect(written()).not.toBeNull();
  });

  // A refusal leaves the proposal open: once the month's turn comes, or it is reopened, it can still be accepted.
  it.each(names)('%s is refused while its month is locked and anchored', async (action) => {
    await may('locked and anchored');
    const { send, written } = ACTIONS[action]!;
    const signed = rows('action_signature').length;
    expect(answer(await send())).toEqual([409, 'ANCHORED_READ_ONLY']);
    expect([written(), rows('action_signature').length]).toEqual([null, signed]);
  });

  it.each(names.slice(0, 3))('%s is refused while its month is after the active one', async (action) => {
    await may('after the active month');
    const { send, written } = ACTIONS[action]!;
    expect(answer(await send())).toEqual([409, 'PERIOD_NOT_ACTIVE']);
    expect([written(), rows('action_signature').length]).toEqual([null, 0]);
    lockThrough(db, C, '2026-04');
    await ok(send());
  });

  // Approving a type would change what was posted, anchored or not.
  it('an event type is not decided in a locked month, anchored or not', async () => {
    for (const state of ['locked, not anchored', 'locked and anchored']) {
      await may(state);
      expect(answer(await app.inject({
        method: 'POST', url: `/reviews/${eventId}/decide`, payload: { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'X' },
      }))).toEqual([409, 'PERIOD_LOCKED']);
    }
  });

  /** Lets another writer in just before the n-th transaction: only a rule read inside the write's transaction sees it. */
  function letInBefore(nth: number, write: () => void): { landed: boolean } {
    const real = db.transaction.bind(db);
    const state = { landed: false };
    let started = 0;
    vi.spyOn(db, 'transaction').mockImplementation(((fn: (...a: unknown[]) => unknown) => {
      const t = real(fn);
      return (...args: unknown[]) => {
        if (!db.inTransaction && ++started === nth) { state.landed = true; write(); }
        return t(...args);
      };
    }) as never);
    return state;
  }
  const PRICE = {
    send: () => c.post('prices', { coinType: SUI, asOf: '2026-05-31', price: '1.00' }),
    written: () => (rows('price_points').length > 0 ? 'price' : null),
  };
  const RACES: Record<string, { send: () => Promise<LightMyRequestResponse>; written: () => unknown; refusal: string }> = {
    ...Object.fromEntries(names.map((a) => [a, { ...ACTIONS[a]!, refusal: 'ANCHORED_READ_ONLY' }])),
    'entering a price': { ...PRICE, refusal: 'PERIOD_LOCKED' },
  };
  it.each(Object.keys(RACES))('%s writes nothing once another writer locked and anchored its month, wherever that lands', async (name) => {
    const { send, written, refusal } = RACES[name]!;
    let landings = 0;
    for (let nth = 1; ; nth++) {
      await may('active');
      const race = letInBefore(nth, () => {
        db.prepare("INSERT INTO period_lock (entity_id, period_id, status) VALUES (?, ?, 'LOCKED')").run(C, M);
        anchored(M);
      });
      const r = await send();
      vi.restoreAllMocks();
      if (!race.landed) { expect(r.statusCode, r.body).toBeLessThan(300); break; }
      landings += 1;
      expect(answer(r), `other writer before transaction ${nth}`).toEqual([409, refusal]);
      expect(written()).toBeNull();
    }
    expect(landings).toBeGreaterThan(0);
  });
});

describe('triage works on the active month (C4)', () => {
  beforeEach(async () => {
    await company('2026-05', reviewClient);
    await c.receipt('2026-06-10T00:00:00Z');
    await c.classify();
  });
  const proposals = async () => (await get('triage/proposals')).proposals as { periodId: string; status: string }[];

  it('with May anchored, June is still proposed for and its proposals do not expire', async () => {
    lockThrough(db, C, '2026-05');
    anchored('2026-05');
    expect((await ok(c.post('triage/run'))).json()).toMatchObject({ run: { proposed: 1, roundSkipped: null } });
    expect((await proposals()).map((p) => [p.periodId, p.status])).toEqual([['2026-06', 'proposed']]);
  });

  it('only the proposals of a locked and anchored month expire', async () => {
    const may = await c.receipt('2026-05-10T00:00:00Z');
    await c.classify();
    await ok(c.post('triage/run'));
    lockThrough(db, C, '2026-05');
    expect(await proposals()).toHaveLength(1); // locked, not anchored: still open
    await ok(c.post('triage/run'));
    anchored('2026-05');
    expect((await proposals()).map((p) => p.periodId)).toEqual(['2026-06']);
    expect(listProposals(db, C, 'stale').map((p) => p.eventId)).toEqual([may]);
  });

  it('a reopened month is triaged again although an earlier version of it is anchored', async () => {
    await c.receipt('2026-05-10T00:00:00Z');
    await c.classify();
    lockThrough(db, C, '2026-05');
    anchored('2026-05');
    const { request } = (await ok(c.requestReopen('2026-05'), 201)).json() as { request: { id: string } };
    await ok(c.approveReopen(request.id));
    expect((await ok(c.post('triage/run'))).json()).toMatchObject({ run: { proposed: 1, roundSkipped: null } });
  });

  it('a month the company does not have is not found, and one after the active month has to wait', async () => {
    expect(answer(await c.post('triage/run', { periodId: '2026-04' }))).toEqual([404, 'PERIOD_NOT_FOUND']);
    expect(answer(await c.post('triage/run', { periodId: '2026-06' }))).toEqual([409, 'PERIOD_NOT_ACTIVE']);
    expect(rows('triage_proposal')).toEqual([]);
  });
});

describe('reconciliation counts the month it is asked about', () => {
  beforeEach(() => company('2026-05'));

  it("a receipt in May is a difference in May and none in June", async () => {
    await c.receipt('2026-05-10T00:00:00Z');
    await c.price('2026-05-10');
    await c.classify();
    await ok(c.runRules('2026-05'));
    const may = await get('reconciliation?periodId=2026-05');
    expect(may.rows).toEqual([expect.objectContaining({ wallet: '0xw', coinType: SUI, breakMinor: '1000000000', material: true, statement: 'NONE' })]);
    expect((await get('reconciliation?periodId=2026-06')).rows).toEqual([]);
  });

  const lockAnswer = async () => answer(await c.lock('2026-05'));
  const decideBreak = () => c.post(`recon-breaks/${encodeURIComponent(BREAK)}/disposition`, { periodId: '2026-05', state: 'dismissed', reasonCode: 'timing' });

  // WHY: with no statement the zero is compared with nothing. "It nets out" is the reason a person has to give, not the program.
  it('without a statement, a coin received and paid out again must be explained before the lock', async () => {
    await c.receipt('2026-05-10T00:00:00Z');
    await c.arrive('2026-05-11T00:00:00Z', { eventType: 'DIGITAL_ASSET_PAYMENT', economicPurpose: 'VENDOR_PAYMENT' });
    for (const day of ['2026-05-10', '2026-05-11']) await c.price(day);
    await c.classify();
    expect((await ok(c.runRules('2026-05'))).json()).toMatchObject({ skipped: 0 });

    const may = await get('reconciliation?periodId=2026-05');
    expect(may.rows).toEqual([expect.objectContaining({ breakMinor: '0', material: true, statement: 'NONE' })]);
    expect(may.summary).toMatchObject({ balanced: 0, material: 1, blockingMaterial: 1 });
    expect((await c.cockpit('2026-05')).lights.filter((l) => l.status === 'red').map((l) => l.key)).toEqual(['recon']);
    expect(await lockAnswer()).toEqual([409, 'LIGHTS_NOT_GREEN']);
    // The freeze asks again, for a month that got locked some other way.
    lockThrough(db, C, '2026-05');
    expect(answer(await c.post('snapshot', { periodId: '2026-05' }))).toEqual([409, 'RECON_BREAKS_BLOCKING']);
    db.prepare('DELETE FROM period_lock WHERE entity_id = ?').run(C);

    await ok(decideBreak());
    expect((await get('reconciliation?periodId=2026-05')).summary).toMatchObject({ balanced: 0, blockingMaterial: 0 });
    expect(await lockAnswer()).toEqual([200, undefined]);
  });

  it('without a statement, the smallest net amount must be explained too', async () => {
    entry('2026-05', { qty: '1' });
    expect((await get('reconciliation?periodId=2026-05')).rows).toEqual([expect.objectContaining({ breakMinor: '1', material: true })]);
    expect(await lockAnswer()).toEqual([409, 'LIGHTS_NOT_GREEN']);
    await ok(decideBreak());
    expect(await lockAnswer()).toEqual([200, undefined]);
  });

  it('with a statement, a coin that nets to the stated balance is balanced and needs no decision', async () => {
    const id = 'opening-lot-recon-test:entity'; // its June statement: opening 300000000, closing 300000000, tolerance 0
    insertEntity(db, { id, displayName: 'x', chainObjectId: null, originalPackageId: null });
    withPeriods(db, id);
    addTestMember(db, id);
    const line = (side: string) => ({ account: 'DigitalAssets', side, amountMinor: '7', origCoinType: '0xface::tok::TOK', origQtyMinor: '5' });
    db.prepare("INSERT INTO events (id, entity_id, raw_json, status, period_id) VALUES ('ev-s', ?, '{\"wallet\":\"0xopenwallet\"}', 'POSTED', '2026-06')").run(id);
    db.prepare(`INSERT INTO journal_entries (id, entity_id, event_id, je_json, idempotency_key, leaf_hash, period_id)
      VALUES ('je-s', ?, 'ev-s', ?, 'k-s', 'h', '2026-06')`).run(id, JSON.stringify({ lines: [line('DEBIT'), line('CREDIT')] }));
    const r = (await ok(app.inject({ method: 'GET', url: `/entities/${id}/reconciliation?periodId=2026-06` }))).json() as Record<string, any>;
    expect(r.rows).toEqual([expect.objectContaining({ breakMinor: '0', material: false, statement: 'MOCK', control: { debitMinor: '5', creditMinor: '5', legs: 2 } })]);
    expect(r.summary).toMatchObject({ balanced: 1, material: 0, blockingMaterial: 0 });
  });

  it('a month with a statement does not say it has none', () => {
    const id = 'acme:pilot-001'; // the company the statement fixture is about; June is its only month
    db.prepare("INSERT INTO entities (id, display_name, first_period) VALUES (?, 'a', '2026-05')").run(id);
    expect(new Set(collectBreaks(db, id, '2026-06').map((b) => b.statement))).toEqual(new Set(['MOCK']));
    expect(collectBreaks(db, id, '2026-05')).toEqual([]);
  });
});

describe('a locked month keeps the lights it was locked with', () => {
  const US_GAAP_FV = { accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: true } };
  const policy = (changes: Record<string, unknown>) =>
    ok(app.inject({ method: 'PATCH', url: '/policy/policy-set', payload: { entity: C, reason: 'r', changes } }));

  /** May holds one opening lot, revalued and locked. */
  async function mayLocked(): Promise<void> {
    await c.openingLot('2026-05-01T00:00:00Z', '50');
    await c.classify();
    await ok(c.runRules('2026-05'));
    await c.price('2026-05-31');
    await ok(c.revalue('2026-05'), 201);
    await ok(c.lock('2026-05'));
  }
  beforeEach(() => company('2026-05'));

  it('after June posts, May shows the lights of its lock and not a stale revaluation', async () => {
    await mayLocked();
    const before = await c.cockpit('2026-05');
    expect(before.lights.filter((l) => l.real).every((l) => l.status === 'green')).toBe(true);
    await c.receipt('2026-06-10T00:00:00Z');
    await c.price('2026-06-10');
    await c.classify();
    await ok(c.runRules('2026-06'));
    expect(await c.cockpit('2026-05')).toEqual(before);
  });

  it('after June sells everything, May does not say it held nothing', async () => {
    await mayLocked();
    await c.arrive('2026-06-10T00:00:00Z', { eventType: 'DIGITAL_ASSET_PAYMENT', economicPurpose: 'VENDOR_PAYMENT' });
    await c.price('2026-06-10');
    await c.classify();
    expect((await ok(c.runRules('2026-06'))).json()).toMatchObject({ skipped: 0 });
    expect(await c.light('2026-06', 'revaluation')).toMatchObject({ note: 'No holdings' });
    expect((await c.light('2026-05', 'revaluation')).note).toBeUndefined();
  });

  it('a corrupt entry or lot movement in June does not flag May', async () => {
    await policy(US_GAAP_FV); // so that May has a roll-forward to check
    await mayLocked();
    entry('2026-06', { amount: 'garbage' });
    db.prepare(`INSERT INTO lot_movement (id, entity_id, event_id, lot_id, lot_seq, period_id, coin_type, wallet, delta_qty_minor,
      delta_cost_minor, cost_basis_method, policy_set_version, idempotency_key)
      VALUES ('lm', ?, ?, 'lot', 's', '2026-06', ?, '0xw', '1', 'garbage', 'FIFO', '1', 'k')`).run(C, `ev-${n}`, SUI);
    expect((await c.light('2026-06', 'je')).status).toBe('red');
    expect((await c.cockpit('2026-05')).lights.filter((l) => l.status === 'red')).toEqual([]);
    expect((await get('trial-balance?from=2026-05&to=2026-05')).drift).toBeNull();
  });

  // The one thing still checked after the lock: the month's own books must be the ones that were signed off.
  it('a change to May itself after the lock turns that light red', async () => {
    await mayLocked();
    entry('2026-05', { amount: '8' });
    const view = await c.cockpit('2026-05');
    expect(view.lights.filter((l) => l.status === 'red')).toEqual([expect.objectContaining({ key: 'je', note: 'Changed since the lock' })]);
    expect(view.closeable).toBe(false);
  });

  it('C5d: a policy change in June leaves May’s trial balance, roll-forward and report header as they were', async () => {
    await mayLocked();
    const reports = async () => {
      const [tb, rf] = [await get('trial-balance?from=2026-05&to=2026-05'), await get('roll-forward?from=2026-05&to=2026-05')];
      delete tb.meta.generatedAt; delete rf.meta.generatedAt;
      return { tb, rf };
    };
    const before = await reports();
    expect(before.tb.meta.accountingStandard).toBe('IFRS');
    await policy(US_GAAP_FV);
    expect(await reports()).toEqual(before);
    expect((await get('trial-balance?from=2026-06&to=2026-06')).meta.accountingStandard).toBe('US_GAAP');
    expect((await get('roll-forward?from=2026-06&to=2026-06')).notApplicable).toBe(false);
  });

  it('a reopened month follows the active policy again, and the next lock records that one', async () => {
    await ok(c.lock('2026-05'));
    await policy(US_GAAP_FV);
    expect(policyForPeriod(db, C, '2026-05').version).toBe(1);
    const { request } = (await ok(c.requestReopen('2026-05'), 201)).json() as { request: { id: string } };
    await ok(c.approveReopen(request.id));
    expect(policyForPeriod(db, C, '2026-05').version).toBe(2);
    await ok(c.lock('2026-05'));
    await policy({ stakingIncomePolicy: 'OPERATING_REVENUE' });
    expect([policyForPeriod(db, C, '2026-05').version, policyForPeriod(db, C, '2026-06').version]).toEqual([2, 3]);
  });
});

it('a price dated in a locked month is refused; the next month still takes one', async () => {
  await company('2026-05');
  await ok(c.lock('2026-05'));
  const price = (asOf: string) => c.post('prices', { coinType: SUI, asOf, price: '1.00' });
  expect(answer(await price('2026-05-31'))).toEqual([409, 'PERIOD_LOCKED']);
  expect(rows('price_points')).toEqual([]);
  await ok(price('2026-06-01'), 201);
});

// Found in the review of the previous step: July's duplicate could not be dismissed, so July could never close.
it('with June locked and anchored, a duplicate in review in July is dismissed and July locks', async () => {
  await company('2026-06', reviewClient);
  await ok(c.lock('2026-06'));
  anchored('2026-06');
  const id = await c.receipt('2026-07-10T00:00:00Z');
  await c.classify();
  expect(answer(await c.lock('2026-07'))).toEqual([409, 'LIGHTS_NOT_GREEN']);
  await ok(app.inject({
    method: 'POST', url: `/exceptions/${encodeURIComponent(`CLASSIFY_REVIEW:${id}`)}/disposition`,
    payload: { periodId: '2026-07', state: 'dismissed', reasonCode: 'DUPLICATE_CONFIRMED' },
  }));
  await ok(c.lock('2026-07'));
});
