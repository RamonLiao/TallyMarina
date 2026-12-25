/**
 * Design 1c §4: one month is worked on at a time.
 * WHY: posting June's sale before May's makes first-in-first-out take the wrong lot, and revaluing May after June has sold
 * part of the holding values units that are gone. So only the earliest unlocked month takes postings, revaluations and a
 * lock, and a locked month opens again only while nothing has been built on top of it.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import type { Db } from '../../src/store/db.js';
import { buildTestApp, needsReviewClient, type TestApp } from '../helpers/app.js';
import { answer, C, monthsOf, SUI, type Months } from '../helpers/month.js';
import { assertActivePeriod, hasPostings } from '../../src/period/active.js';
import { lockPeriod } from '../../src/periodLock/store.js';
import { activePeriodId, listPeriodRows } from '../../src/period/store.js';
import { insertRun } from '../../src/store/revaluationStore.js';
import { encodeReconBreakId } from '../../src/reconciliation/breakId.js';

let app: TestApp;
let db: Db;
let c: Months;

async function company(o: { first?: string; timezone?: string } = {}, client?: Parameters<typeof buildTestApp>[1]): Promise<void> {
  app = await buildTestApp(false, client);
  db = app._db;
  c = monthsOf(app, { first: '2026-05', ...o });
}
beforeEach(() => company());

const rows = (table: string) => db.prepare(`SELECT * FROM ${table} WHERE entity_id = ? ORDER BY rowid`).all(C);
/** Everything a posting, a revaluation or a lock writes. */
const BOOKS = ['events', 'journal_entries', 'lot_movement', 'lot_valuation', 'revaluation_run', 'period_lock', 'action_signature'];
const books = () => Object.fromEntries(BOOKS.map((t) => [t, rows(t)]));
const lockStatus = (periodId: string) =>
  (db.prepare('SELECT status FROM period_lock WHERE entity_id = ? AND period_id = ?').get(C, periodId) as { status: string } | undefined)?.status;
const signatures = (action: string) =>
  db.prepare('SELECT 1 FROM action_signature WHERE entity_id = ? AND action = ?').all(C, action).length;
const ok = async (r: Promise<LightMyRequestResponse>, status = 200) => {
  const got = await r;
  expect(got.statusCode, got.body).toBe(status);
  return got;
};

/** May holds one opening lot, posted and revalued: every light is green and only the lock is left. */
async function mayReadyToLock(): Promise<void> {
  await c.openingLot('2026-05-01T00:00:00Z', '50');
  await c.classify();
  await ok(c.runRules('2026-05'));
  await c.price('2026-05-31');
  await ok(c.revalue('2026-05'), 201);
}
/** June has two receipts that could post and a price to revalue at. */
async function juneWaiting(): Promise<void> {
  for (const day of ['2026-06-10', '2026-06-20']) {
    await c.receipt(`${day}T00:00:00Z`);
    await c.price(day);
  }
  await c.classify();
  await c.price('2026-06-30');
}

describe('C2: only the active month takes postings, a revaluation and a lock', () => {
  const REFUSED = [409, 'PERIOD_NOT_ACTIVE'];

  it('posting June waits for May', async () => {
    await mayReadyToLock();
    await juneWaiting();
    const before = books();
    const r = await c.runRules('2026-06');
    expect(answer(r)).toEqual(REFUSED);
    expect((r.json() as { error: { message: string } }).error.message).toContain('2026-05');
    expect(books()).toEqual(before);

    await ok(c.lock('2026-05'));
    expect((await ok(c.runRules('2026-06'))).json()).toMatchObject({ posted: 2, skipped: 0 });
  });

  // With nothing to post there is no event whose own check could refuse, so the request itself has to.
  it('posting June is refused even when June has nothing to post', async () => {
    expect(answer(await c.runRules('2026-06'))).toEqual(REFUSED);
  });

  it('revaluing June waits for May', async () => {
    await mayReadyToLock();
    await c.price('2026-06-30', '0.20');
    const before = books();
    expect(answer(await c.revalue('2026-06'))).toEqual(REFUSED);
    expect(books()).toEqual(before);

    await ok(c.lock('2026-05'));
    await ok(c.revalue('2026-06'), 201);
  });

  it('locking June waits for May', async () => {
    expect((await c.cockpit('2026-06')).closeable).toBe(true); // nothing but the order stands in the way
    const before = books();
    expect(answer(await c.lock('2026-06'))).toEqual(REFUSED);
    expect(books()).toEqual(before);

    await ok(c.lock('2026-05'));
    await ok(c.lock('2026-06'));
  });

  it('a locked month still answers PERIOD_LOCKED', async () => {
    await ok(c.lock('2026-05'));
    expect(answer(await c.runRules('2026-05'))).toEqual([409, 'PERIOD_LOCKED']);
    expect(answer(await c.revalue('2026-05'))).toEqual([409, 'PERIOD_LOCKED']);
    expect(() => assertActivePeriod(db, C, '2026-05', app._auth.now())).toThrow(/2026-05 is locked/);
  });

  // §4: what a later month may do while an earlier one is open.
  it('a later month still takes events, classification and prices', async () => {
    await juneWaiting();
    expect(rows('events').map((e) => (e as { status: string }).status)).toEqual(['AUTO', 'AUTO']);
  });
});

describe('the order holds when requests overlap', () => {
  it('June is refused when both months were asked to lock before either had', async () => {
    const send = (periodId: string, headers: Record<string, string>) => app.rawInject({
      method: 'POST', url: `/entities/${C}/period/lock`, payload: { periodId }, headers: { cookie: app.session.cookie, ...headers },
    });
    const signed: Record<string, Record<string, string>> = {};
    for (const periodId of ['2026-05', '2026-06']) {
      const { nonce, statement } = (await ok(send(periodId, { 'x-action-prepare': '1' }))).json() as { nonce: string; statement: string };
      signed[periodId] = {
        'x-action-nonce': nonce, 'x-action-signature': await app.session.signer.sign(statement),
        'x-action-address': app.session.signer.address,
      };
    }
    expect(answer(await send('2026-06', signed['2026-06']!))).toEqual([409, 'PERIOD_NOT_ACTIVE']);
    expect(answer(await send('2026-05', signed['2026-05']!))).toEqual([200, undefined]);
    expect([lockStatus('2026-05'), lockStatus('2026-06')]).toEqual(['LOCKED', undefined]);
  });

  /**
   * Lets another writer in just before the n-th transaction starts. A rule read before its transaction was true when it
   * was read and false when the write lands; only a rule read inside the transaction sees the other writer.
   */
  function letInBefore(nth: number, write: () => void): { landed: boolean } {
    const real = db.transaction.bind(db);
    const state = { landed: false };
    let started = 0;
    vi.spyOn(db, 'transaction').mockImplementation(((fn: (...a: unknown[]) => unknown) => {
      const t = real(fn);
      return (...args: unknown[]) => {
        if (!db.inTransaction && ++started === nth) { write(); state.landed = true; }
        return t(...args);
      };
    }) as never);
    return state;
  }

  const reopenMay = () => { db.prepare("UPDATE period_lock SET status = 'OPEN' WHERE entity_id = ? AND period_id = '2026-05'").run(C); };
  const postInJune = () => insertRun(db, { entityId: C, periodId: '2026-06', priceSetHash: 'p', lotSetHash: 'l', policySetVersion: '1', accountingStandard: 'IFRS', reversalOfRunId: null });
  let reopenId = '';
  const REQUESTS: Record<string, { setUp: () => Promise<void>; send: () => Promise<LightMyRequestResponse>; other: () => unknown; written: string[]; refusal: string }> = {
    'posting June': {
      setUp: async () => { await juneWaiting(); await ok(c.lock('2026-05')); },
      send: () => c.runRules('2026-06'), other: reopenMay, written: ['journal_entries', 'lot_movement'], refusal: 'PERIOD_NOT_ACTIVE',
    },
    'revaluing June': {
      setUp: async () => { await mayReadyToLock(); await ok(c.lock('2026-05')); await c.price('2026-06-30', '0.20'); },
      send: () => c.revalue('2026-06'), other: reopenMay, written: ['revaluation_run', 'lot_valuation', 'journal_entries'], refusal: 'PERIOD_NOT_ACTIVE',
    },
    'locking June': {
      setUp: async () => { await ok(c.lock('2026-05')); },
      send: () => c.lock('2026-06'), other: reopenMay, written: ['period_lock'], refusal: 'PERIOD_NOT_ACTIVE',
    },
    'asking to reopen May': {
      setUp: async () => { await ok(c.lock('2026-05')); },
      send: () => c.requestReopen('2026-05'), other: () => postInJune(), written: ['reopen_request'], refusal: 'LATER_PERIOD_POSTED',
    },
    'approving the reopening of May': {
      setUp: async () => {
        await ok(c.lock('2026-05'));
        reopenId = ((await ok(c.requestReopen('2026-05'), 201)).json() as { request: { id: string } }).request.id;
      },
      send: () => c.approveReopen(reopenId), other: () => postInJune(), written: ['reopen_request', 'period_lock'], refusal: 'LATER_PERIOD_POSTED',
    },
  };

  it.each(Object.keys(REQUESTS))('%s writes nothing once another writer took away its ground, wherever that lands', async (name) => {
    const { setUp, send, other, written, refusal } = REQUESTS[name]!;
    let landings = 0;
    for (let nth = 1; ; nth++) {
      await company();
      await setUp();
      let atLanding: unknown;
      const contents = () => written.map(rows);
      const race = letInBefore(nth, () => { other(); atLanding = contents(); });
      const r = await send();
      vi.restoreAllMocks();
      if (!race.landed) { expect(r.statusCode, r.body).toBeLessThan(300); break; } // past the last one: nothing was in the way
      landings += 1;
      expect(answer(r), `other writer before transaction ${nth}`).toEqual([409, refusal]);
      expect(contents(), `other writer before transaction ${nth}`).toEqual(atLanding);
    }
    expect(landings).toBeGreaterThan(0);
  });

  it('a lock that lands between two postings stops the second', async () => {
    await juneWaiting();
    await ok(c.lock('2026-05'));
    const real = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation(((fn: (...a: unknown[]) => unknown) => {
      const t = real(fn);
      return (...args: unknown[]) => {
        if (!db.inTransaction && rows('journal_entries').length === 1) {
          db.prepare("INSERT OR IGNORE INTO period_lock (entity_id, period_id, status) VALUES (?, '2026-06', 'LOCKED')").run(C);
        }
        return t(...args);
      };
    }) as never);
    const r = await c.runRules('2026-06');
    vi.restoreAllMocks();
    expect(answer(r)).toEqual([409, 'PERIOD_LOCKED']);
    expect(rows('journal_entries')).toHaveLength(1);
    expect(rows('events').map((e) => (e as { status: string }).status)).toEqual(['POSTED', 'AUTO']);
  });
});

describe('C5b: a month is locked only after it has ended', () => {
  // In Taipei, July ends at 16:00 UTC on the 31st.
  const JULY_END = Date.parse('2026-07-31T16:00:00.000Z');

  it('is refused up to its last millisecond and locks from the next one on', async () => {
    await company({ first: '2026-07', timezone: 'Asia/Taipei' });
    app._auth.setNow(JULY_END - 1);
    const before = books();
    expect(answer(await c.lock('2026-07'))).toEqual([409, 'PERIOD_NOT_ENDED']);
    expect(books()).toEqual(before);
    app._auth.setNow(JULY_END + 1);
    await ok(c.lock('2026-07'));
    expect(lockStatus('2026-07')).toBe('LOCKED');
  });

  it('at the very instant it ends the month locks, and the next one exists and is active', async () => {
    await company({ first: '2026-07', timezone: 'Asia/Taipei' });
    db.prepare("DELETE FROM accounting_period WHERE entity_id = ? AND period_id > '2026-07'").run(C);
    const lock = (now: number) => lockPeriod(db, { entityId: C, periodId: '2026-07', lightsSnapshot: '[]', lockedBy: 'x', now });
    expect(() => lock(JULY_END - 1)).toThrow(/2026-07/);
    expect(lock(JULY_END).status).toBe('LOCKED');
    expect(activePeriodId(db, C, JULY_END)).toBe('2026-08');
  });

  // Before this rule the current month could be locked too, and then no month was active: both routes answered 500.
  it('with every month that can be locked locked, the current one is active and the routes that need it answer', async () => {
    const months = listPeriodRows(db, C).map((p) => p.periodId).filter((id) => id <= '2026-12'); // the clock is 5 December
    const answers = [];
    for (const id of months) answers.push(answer(await c.lock(id)));
    expect(answers).toEqual([...months.slice(0, -1).map(() => [200, undefined]), [409, 'PERIOD_NOT_ENDED']]);
    const policy = await ok(app.inject({ method: 'GET', url: `/policy/active?entity=${C}` }));
    expect((policy.json() as { periodId: string }).periodId).toBe('2026-12');
    const run = await ok(c.post('triage/run'));
    expect(run.json()).toMatchObject({ run: { roundSkipped: null } });
  });
});

describe('C3: a locked month opens again only while nothing is built on it', () => {
  const REFUSED = [409, 'LATER_PERIOD_POSTED'];
  // Each writes one kind of row and nothing else, so each case is stopped by its own part of the rule.
  const event = () => db.prepare("INSERT OR IGNORE INTO events (id, entity_id, raw_json, status, period_id) VALUES ('ev', ?, '{}', 'POSTED', '2026-06')").run(C);
  const POSTINGS: Record<string, (periodId?: string) => void> = {
    'a journal entry': (p = '2026-06') => {
      event();
      db.prepare(`INSERT INTO journal_entries (id, entity_id, event_id, je_json, idempotency_key, leaf_hash, period_id)
        VALUES ('je', ?, 'ev', '{"lines":[]}', 'k', 'h', ?)`).run(C, p);
    },
    'a lot movement': (p = '2026-06') => {
      event();
      db.prepare(`INSERT INTO lot_movement (id, entity_id, event_id, lot_id, lot_seq, period_id, coin_type, wallet, delta_qty_minor,
        delta_cost_minor, cost_basis_method, policy_set_version, idempotency_key)
        VALUES ('lm', ?, 'ev', 'lot', 's', ?, ?, '0xw', '1', '0', 'FIFO', '1', 'k')`).run(C, p, SUI);
    },
    'a revaluation run': (p = '2026-06') => {
      insertRun(db, { entityId: C, periodId: p, priceSetHash: 'p', lotSetHash: 'l', policySetVersion: '1', accountingStandard: 'IFRS', reversalOfRunId: null });
    },
  };
  const idOf = (r: LightMyRequestResponse) => (r.json() as { request: { id: string } }).request.id;

  beforeEach(async () => {
    await company({ first: '2026-04' });
    for (const id of ['2026-04', '2026-05']) await ok(c.lock(id));
  });

  it.each(Object.keys(POSTINGS))('%s in June keeps May locked', async (kind) => {
    expect([hasPostings(db, C), hasPostings(db, C, '2026-06')]).toEqual([false, false]);
    POSTINGS[kind]!();
    expect([hasPostings(db, C), hasPostings(db, C, '2026-06'), hasPostings(db, C, '2026-05')]).toEqual([true, true, false]);
    expect(answer(await c.requestReopen('2026-05'))).toEqual(REFUSED);
    expect(rows('reopen_request')).toEqual([]);
    expect(signatures('period.reopen.request')).toBe(0);
  });

  it('with June empty May is asked for, approved, and active again', async () => {
    const id = idOf(await ok(c.requestReopen('2026-05'), 201));
    await ok(c.approveReopen(id));
    expect(lockStatus('2026-05')).toBe('OPEN');
    expect(activePeriodId(db, C, app._auth.now())).toBe('2026-05');
    expect(answer(await c.runRules('2026-06'))).toEqual([409, 'PERIOD_NOT_ACTIVE']);
  });

  it.each(Object.keys(POSTINGS))('%s in June between the request and the approval refuses the approval', async (kind) => {
    const id = idOf(await ok(c.requestReopen('2026-05'), 201));
    POSTINGS[kind]!();
    expect(answer(await c.approveReopen(id))).toEqual(REFUSED);
    expect(lockStatus('2026-05')).toBe('LOCKED');
    expect(signatures('period.reopen.approve')).toBe(0);
    expect(rows('reopen_request')).toEqual([expect.objectContaining({ status: 'OPEN', decided_by: null })]);
  });

  it('the approval is refused when June locked after the request, even with nothing posted', async () => {
    const id = idOf(await ok(c.requestReopen('2026-05'), 201));
    await ok(c.lock('2026-06'));
    expect(answer(await c.approveReopen(id))).toEqual(REFUSED);
    expect(lockStatus('2026-05')).toBe('LOCKED');
  });

  it('April cannot open while May is locked', async () => {
    expect(answer(await c.requestReopen('2026-04'))).toEqual(REFUSED);
    expect(rows('reopen_request')).toEqual([]);
  });

  it('a month that is not locked keeps its own refusal', async () => {
    expect(answer(await c.requestReopen('2026-06'))).toEqual([409, 'ILLEGAL_TRANSITION']);
  });
});

describe('the lights look at their own month', () => {
  // Once May is locked nothing can classify or post such an event any more.
  it('C4: an event nobody classified keeps May open, and the light says so', async () => {
    await c.receipt('2026-05-10T00:00:00Z');
    const light = await c.light('2026-05', 'classification');
    expect(light).toMatchObject({ status: 'red', note: '1 event is not classified yet' });
    const r = await c.lock('2026-05');
    expect(answer(r)).toEqual([409, 'LIGHTS_NOT_GREEN']);
    expect((r.json() as { error: { message: string } }).error.message).toContain('classification');
  });

  it('C4: an event waiting for review in June does not hold May', async () => {
    await company({}, needsReviewClient);
    await c.receipt('2026-06-10T00:00:00Z');
    await c.classify();
    expect(rows('events')).toEqual([expect.objectContaining({ status: 'NEEDS_REVIEW' })]);
    expect((await c.light('2026-05', 'classification')).status).toBe('green');
    expect((await c.light('2026-06', 'classification')).status).toBe('red');
    await ok(c.lock('2026-05'));
  });

  it('the journal light is red while an event of the month is not posted, green once it is', async () => {
    await c.receipt('2026-05-10T00:00:00Z');
    await c.price('2026-05-10');
    await c.classify();
    expect((await c.light('2026-05', 'je')).status).toBe('red');
    expect((await c.light('2026-06', 'je')).status).toBe('green');
    await ok(c.runRules('2026-05'));
    expect((await c.light('2026-05', 'je')).status).toBe('green');
  });

  it.each([['2026-05', '2026-06'], ['2026-06', '2026-05']])('an unbalanced entry in %s turns that month red, not %s', async (bad, other) => {
    db.prepare("INSERT INTO events (id, entity_id, raw_json, status, period_id) VALUES ('ev', ?, '{\"wallet\":\"0xw\"}', 'POSTED', ?)").run(C, bad);
    db.prepare(`INSERT INTO journal_entries (id, entity_id, event_id, je_json, idempotency_key, leaf_hash, period_id)
      VALUES ('je', ?, 'ev', '{"lines":[{"account":"DigitalAssets","side":"DEBIT","amountMinor":"7"}]}', 'k', 'h', ?)`).run(C, bad);
    expect([(await c.light(bad, 'je')).status, (await c.light(other, 'je')).status]).toEqual(['red', 'green']);
  });
});

// The whole month-end once, with activity in both months.
it('May closes, then June posts, revalues, settles its breaks and closes', async () => {
  await mayReadyToLock();
  await juneWaiting();
  await ok(c.lock('2026-05'));
  await ok(c.runRules('2026-06'));
  await ok(c.revalue('2026-06'), 201);
  await ok(c.post(`recon-breaks/${encodeURIComponent(encodeReconBreakId('0xw', SUI))}/disposition`,
    { periodId: '2026-06', state: 'dismissed', reasonCode: 'unidentified' }));
  await ok(c.lock('2026-06'));
  expect(activePeriodId(db, C, app._auth.now())).toBe('2026-07');
});
