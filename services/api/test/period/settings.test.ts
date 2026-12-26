/**
 * Design 1c §6: a company's timezone, first month and fiscal-year start.
 * WHY: they decide which month every transaction is in. A change either moves everything that follows from them, in one
 * piece, or nothing; and once an entry stands in a month, moving the months would change books that are already written.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import type { Db } from '../../src/store/db.js';
import type { GeminiClient } from '../../src/ai/geminiClient.js';
import { buildTestApp, needsReviewClient, TEST_ACCOUNT_EMAIL, type TestApp } from '../helpers/app.js';
import { answer, C, monthsOf, SUI, type Months } from '../helpers/month.js';
import { lockThrough } from '../helpers/periods.js';
import { getEvent } from '../../src/store/eventStore.js';
import { insertRun } from '../../src/store/revaluationStore.js';
import { insertProposal, listProposals } from '../../src/store/proposalStore.js';
import { getReconDisposition } from '../../src/store/reconBreakStore.js';
import { applyReconDisposition } from '../../src/reconciliation/disposition.js';

let app: TestApp;
let db: Db;
let c: Months;

async function company(o: { first: string; timezone?: string }, client?: GeminiClient): Promise<void> {
  app = await buildTestApp(false, client);
  db = app._db;
  c = monthsOf(app, o);
}
const ok = async (r: Promise<LightMyRequestResponse>, status = 200) => {
  const got = await r;
  expect(got.statusCode, got.body).toBe(status);
  return got;
};
const patch = (payload: unknown, id = C) =>
  app.inject({ method: 'PATCH', url: `/entities/${id}/period-settings`, payload: payload as object });
const refusal = (r: LightMyRequestResponse) => {
  const { error } = r.json() as { error: { code: string; field?: string } };
  return [r.statusCode, error.code, error.field];
};
const list = async () => (await ok(app.inject({ method: 'GET', url: `/entities/${C}/periods` }))).json() as Record<string, any>;
const rows = (table: string) => db.prepare(`SELECT * FROM ${table} WHERE entity_id = ? ORDER BY rowid`).all(C);
const settingsLog = () => (rows('period_settings_log') as { before: string; after: string; actor: string; at: string }[])
  .map((r) => ({ before: JSON.parse(r.before), after: JSON.parse(r.after), actor: r.actor, at: r.at }));
/** Every row the company has, in every table. */
const everything = () => {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  return Object.fromEntries(tables.flatMap(({ name }) => {
    if (name === 'entities') return [[name, db.prepare('SELECT * FROM entities WHERE id = ?').all(C)]];
    const cols = (db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[]).map((x) => x.name);
    return cols.includes('entity_id') ? [[name, rows(name)]] : [];
  }));
};
const monthOf = (id: string) => getEvent(db, id)!.periodId;
const refusedUnchanged = async (change: unknown, want: unknown[]) => {
  const before = everything();
  expect(refusal(await patch(change))).toEqual(want);
  expect(everything()).toEqual(before);
};

// The clock stands at 5 December 2026, 12:00 UTC.
describe('while nothing is posted', () => {
  // 16:30 UTC on 30 June is already July in Taipei, and still June in UTC.
  it('the timezone: months get other bounds and the stored events move with them', async () => {
    await company({ first: '2026-06', timezone: 'Asia/Taipei' });
    const late = await c.receipt('2026-06-30T16:30:00Z');
    const early = await c.receipt('2026-06-10T00:00:00Z');
    expect([monthOf(late), monthOf(early)]).toEqual(['2026-07', '2026-06']);
    const body = (await ok(patch({ timezone: 'UTC' }))).json() as Record<string, any>;
    expect(body).toEqual(await list());
    expect(body.settings).toEqual({ timezone: 'UTC', firstPeriod: '2026-06', fiscalYearStartMonth: 1, editable: true });
    expect([monthOf(late), monthOf(early)]).toEqual(['2026-06', '2026-06']);
    expect(rows('accounting_period')[0]).toMatchObject({ period_id: '2026-06', start_at: '2026-06-01T00:00:00.000Z', end_at: '2026-07-01T00:00:00.000Z' });
    expect(settingsLog()).toEqual([{
      before: { timezone: 'Asia/Taipei', firstPeriod: '2026-06', fiscalYearStartMonth: 1 },
      after: { timezone: 'UTC', firstPeriod: '2026-06', fiscalYearStartMonth: 1 },
      actor: TEST_ACCOUNT_EMAIL, at: '2026-12-05T12:00:00.000Z',
    }]);
  });

  it('the first month, earlier and later: exactly the months from it to the current one', async () => {
    await company({ first: '2026-09' });
    const ids = (body: Record<string, any>) => body.periods.map((p: { periodId: string }) => p.periodId);
    expect(ids((await ok(patch({ firstPeriod: '2026-08' }))).json())).toEqual(['2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
    expect(ids((await ok(patch({ firstPeriod: '2026-11' }))).json())).toEqual(['2026-11', '2026-12']);
    expect(settingsLog().map((l) => [l.before.firstPeriod, l.after.firstPeriod, l.actor]))
      .toEqual([['2026-09', '2026-08', TEST_ACCOUNT_EMAIL], ['2026-08', '2026-11', TEST_ACCOUNT_EMAIL]]);
  });

  it('the start of the fiscal year: other quarters and years over the same months', async () => {
    await company({ first: '2026-11' });
    const body = (await ok(patch({ fiscalYearStartMonth: 12 }))).json() as Record<string, any>;
    expect(body.settings.fiscalYearStartMonth).toBe(12);
    expect(body.rollups.map((r: { kind: string; from: string; to: string }) => [r.kind, r.from, r.to])).toEqual([
      ['QUARTER', '2026-11', '2026-11'], ['QUARTER', '2026-12', '2026-12'],
      ['YEAR', '2026-11', '2026-11'], ['YEAR', '2026-12', '2026-12'],
    ]);
    expect(settingsLog().map((l) => [l.before.fiscalYearStartMonth, l.after.fiscalYearStartMonth])).toEqual([[1, 12]]);
  });

  // Either change alone would be refused: the event is in May in New York, and May is no month of the company yet.
  it('two settings at once are judged together', async () => {
    await company({ first: '2026-06' });
    const id = await c.receipt('2026-06-01T01:00:00Z');
    await ok(patch({ timezone: 'America/New_York', firstPeriod: '2026-05' }));
    expect(monthOf(id)).toBe('2026-05');
  });

  it('sending what is already set writes nothing', async () => {
    await company({ first: '2026-09' });
    const before = everything();
    await ok(patch({ timezone: 'UTC', firstPeriod: '2026-09', fiscalYearStartMonth: 1 }));
    expect(everything()).toEqual(before);
  });
});

// The runtime takes a name in any letter case; a select on a screen matches only the one spelling.
describe('a timezone has one spelling', () => {
  it('asia/taipei is stored and returned as Asia/Taipei, on a change and on creation', async () => {
    await company({ first: '2026-06' });
    const stored = (id: string) => (db.prepare('SELECT timezone FROM entities WHERE id = ?').get(id) as { timezone: string }).timezone;
    expect(((await ok(patch({ timezone: 'asia/taipei' }))).json() as Record<string, any>).settings.timezone).toBe('Asia/Taipei');
    expect(stored(C)).toBe('Asia/Taipei');
    expect(settingsLog().map((l) => [l.before.timezone, l.after.timezone])).toEqual([['UTC', 'Asia/Taipei']]);
    const { entity } = (await ok(app.inject({ method: 'POST', url: '/entities', payload: { displayName: 'X', timezone: 'asia/taipei' } }), 201)).json() as { entity: { id: string } };
    expect(stored(entity.id)).toBe('Asia/Taipei');
  });

  it('another spelling of the timezone already set is no change', async () => {
    await company({ first: '2026-06', timezone: 'Asia/Taipei' });
    const body = await list();
    const before = everything();
    expect((await ok(patch({ timezone: 'ASIA/TAIPEI' }))).json()).toEqual(body);
    expect(everything()).toEqual(before);
    expect(settingsLog()).toEqual([]);
  });
});

describe('what else names a month', () => {
  it('a triage proposal goes to the month of the event it is about, and can still be accepted there', async () => {
    await company({ first: '2026-06', timezone: 'Asia/Taipei' }, needsReviewClient);
    const id = await c.receipt('2026-06-30T16:30:00Z');
    await c.classify();
    const proposal = insertProposal(db, {
      exceptionId: `CLASSIFY_REVIEW:${id}`, eventId: id, entityId: C, periodId: '2026-07', action: 'dismissed',
      reasonCode: 'DUPLICATE_CONFIRMED', reasonNote: null, rationale: 'r', confidence: 0.9, model: 'm', createdAt: 1,
    });
    await ok(patch({ timezone: 'UTC' }));
    expect(listProposals(db, C).map((p) => [p.periodId, p.status])).toEqual([['2026-06', 'proposed']]);
    await ok(app.inject({ method: 'POST', url: `/triage/proposals/${proposal.id}/accept` }));
  });

  // The model answers long after the round started. A proposal filed under the old month could never be accepted, and
  // would keep the agent from proposing again for as long as it stood open.
  it('a triage round that is under way does not file a proposal under the month the event has left', async () => {
    let during = async () => {};
    const client: GeminiClient = {
      async generateJson(_m: string, prompt: string) {
        if (!/exceptionId/.test(prompt)) return needsReviewClient.generateJson(_m, prompt, {} as never) as never;
        await during();
        return { action: 'deferred', reasonCode: 'PENDING_DOC', reasonNote: null, rationale: 'why', confidence: 0.8 } as never;
      },
    };
    await company({ first: '2026-07', timezone: 'Asia/Taipei' }, client);
    await c.receipt('2026-06-30T16:30:00Z');
    await c.classify();
    during = async () => { await ok(patch({ timezone: 'UTC', firstPeriod: '2026-06' })); };
    expect((await ok(c.post('triage/run', { periodId: '2026-07' }))).json()).toMatchObject({ run: { proposed: 0, skipped: 1 } });
    expect(listProposals(db, C)).toEqual([]);
    during = async () => {};
    expect((await ok(c.post('triage/run', { periodId: '2026-06' }))).json()).toMatchObject({ run: { proposed: 1 } });
  });

  const decided = (periodId: string) => applyReconDisposition(db, {
    entityId: C, periodId, wallet: '0xw', coinType: SUI, to: 'dismissed', reasonCode: 'timing', reasonNote: null, decidedBy: 'x', now: 1,
  });
  const decision = (periodId: string) => getReconDisposition(db, C, periodId, '0xw', SUI)!.state;

  it('a reconciliation decision is open again when its month no longer covers the same time, and the log keeps it', async () => {
    await company({ first: '2026-06' });
    decided('2026-06');
    await ok(patch({ timezone: 'Asia/Taipei' }));
    expect(decision('2026-06')).toBe('open');
    expect((rows('recon_break_disposition_log') as { prev_state: string | null; state: string; decided_by: string }[]).map((r) => [r.prev_state, r.state, r.decided_by]))
      .toEqual([[null, 'dismissed', 'x'], ['dismissed', 'open', TEST_ACCOUNT_EMAIL]]);
  });

  it('a reconciliation decision stands while its month stays as it was, and not beyond the month', async () => {
    await company({ first: '2026-06' });
    decided('2026-06');
    decided('2026-07');
    await ok(patch({ firstPeriod: '2026-05', fiscalYearStartMonth: 4 }));
    expect([decision('2026-06'), decision('2026-07')]).toEqual(['dismissed', 'dismissed']);
    await ok(patch({ firstPeriod: '2026-07' }));
    expect([decision('2026-06'), decision('2026-07')]).toEqual(['open', 'dismissed']);
  });

  it('prices keep their date, and the event takes the price of its new day', async () => {
    await company({ first: '2026-06', timezone: 'Asia/Taipei' });
    await c.price('2026-06-30', '1.00');
    await c.price('2026-07-01', '2.00');
    await c.receipt('2026-06-30T16:30:00Z');
    const prices = rows('price_points');
    await ok(patch({ timezone: 'UTC' }));
    expect(rows('price_points')).toEqual(prices);
    await c.classify();
    const { journal } = (await ok(c.runRules('2026-06'))).json() as { journal: { je: { lines: { amountMinor: string }[] } }[] };
    expect(journal[0]!.je.lines[0]!.amountMinor).toBe('100');
  });
});

describe('fixed from the first posting on', () => {
  const event = () => c.receipt('2026-06-10T00:00:00Z');
  // Written one table at a time, so that each case is refused for its own reason only.
  const STANDING: Record<string, () => Promise<void>> = {
    'an entry': async () => {
      db.prepare(`INSERT INTO journal_entries (id, entity_id, event_id, je_json, idempotency_key, leaf_hash, period_id)
        VALUES ('je', ?, ?, '{"lines":[]}', 'k', 'h', '2026-06')`).run(C, await event());
    },
    'a lot movement': async () => {
      db.prepare(`INSERT INTO lot_movement (id, entity_id, event_id, lot_id, lot_seq, period_id, coin_type, wallet, delta_qty_minor,
        delta_cost_minor, cost_basis_method, policy_set_version, idempotency_key)
        VALUES ('lm', ?, ?, 'lot', 's', '2026-06', ?, '0xw', '1', '0', 'FIFO', '1', 'k')`).run(C, await event(), SUI);
    },
    'a revaluation run': async () => {
      insertRun(db, { entityId: C, periodId: '2026-06', priceSetHash: 'p', lotSetHash: 'l', policySetVersion: '1', accountingStandard: 'IFRS', reversalOfRunId: null });
    },
    'a lock': async () => { lockThrough(db, C, '2026-06'); },
    // The lock's record, the request and what the month was locked with all name the month; they cannot outlive it.
    'a lock that was reopened': async () => {
      lockThrough(db, C, '2026-06');
      const { request } = (await ok(c.requestReopen('2026-06'), 201)).json() as { request: { id: string } };
      await ok(c.approveReopen(request.id));
    },
  };

  it.each(Object.keys(STANDING))('%s: every setting is refused and nothing changes', async (what) => {
    await company({ first: '2026-06' });
    await ok(patch({ fiscalYearStartMonth: 7 })); // possible until then
    await STANDING[what]!();
    for (const change of [{ timezone: 'Asia/Taipei' }, { firstPeriod: '2026-05' }, { fiscalYearStartMonth: 4 }]) {
      await refusedUnchanged(change, [409, 'PERIOD_SETTINGS_FIXED', undefined]);
    }
    expect((await list()).settings.editable).toBe(false);
  });

  // Design §10, vector 4: the check and the change are one step.
  it('an entry that lands just before the change is written refuses it', async () => {
    await company({ first: '2026-06' });
    const id = await event();
    const real = db.transaction.bind(db);
    let landed = false;
    vi.spyOn(db, 'transaction').mockImplementation(((fn: (...a: unknown[]) => unknown) => {
      const t = real(fn);
      return (...args: unknown[]) => {
        if (!landed && !db.inTransaction) {
          landed = true;
          db.prepare(`INSERT INTO journal_entries (id, entity_id, event_id, je_json, idempotency_key, leaf_hash, period_id)
            VALUES ('je', ?, ?, '{"lines":[]}', 'k', 'h', '2026-06')`).run(C, id);
        }
        return t(...args);
      };
    }) as never);
    const r = await patch({ timezone: 'Asia/Taipei' });
    vi.restoreAllMocks();
    expect([landed, ...refusal(r)]).toEqual([true, 409, 'PERIOD_SETTINGS_FIXED', undefined]);
    expect(rows('period_settings_log')).toEqual([]);
  });
});

describe('a change that would leave something without its month', () => {
  it('a timezone that moves an event before the first month', async () => {
    await company({ first: '2026-06' });
    await c.receipt('2026-06-01T01:00:00Z'); // still 31 May in New York
    await c.receipt('2026-07-01T01:00:00Z'); // this one could move
    await refusedUnchanged({ timezone: 'America/New_York' }, [409, 'PERIOD_NOT_FOUND', undefined]);
  });

  it('a timezone that moves an event after the current month', async () => {
    await company({ first: '2026-11' });
    app._auth.setNow(Date.parse('2026-11-20T00:00:00Z'));
    await c.receipt('2026-11-30T20:00:00Z'); // dated ahead, and in December in Taipei
    await refusedUnchanged({ timezone: 'Asia/Taipei' }, [409, 'PERIOD_NOT_FOUND', undefined]);
  });

  it('a first month after a stored event is wrong as asked', async () => {
    await company({ first: '2026-06' });
    await c.receipt('2026-07-10T00:00:00Z');
    await refusedUnchanged({ firstPeriod: '2026-08' }, [400, 'VALIDATION', 'firstPeriod']);
    await ok(patch({ firstPeriod: '2026-07' }));
  });

  it.each([
    ['that arrived as one', { eventType: 'OPENING_LOT', economicPurpose: 'OPENING_BALANCE' }, null],
    ['that a review made one', {}, 'OPENING_LOT'],
  ])('an opening lot %s would no longer be in the first month', async (_name, over, decided) => {
    await company({ first: '2026-06' }, needsReviewClient);
    const id = await c.arrive('2026-06-10T00:00:00Z', { openingCostMinor: '500', ...over });
    await c.classify();
    if (decided) {
      await ok(app.inject({ method: 'POST', url: `/reviews/${id}/decide`, payload: { finalEventType: decided, finalPurpose: 'OPENING_BALANCE' } }));
    }
    await refusedUnchanged({ firstPeriod: '2026-05' }, [409, 'OPENING_LOT_NOT_IN_FIRST_PERIOD', undefined]);
  });

  it('what arrived as an opening lot and was decided to be something else does not hold the first month', async () => {
    await company({ first: '2026-06' }, needsReviewClient);
    const id = await c.receipt('2026-06-10T00:00:00Z');
    await c.classify();
    db.prepare("UPDATE events SET raw_json = json_set(raw_json, '$.eventType', 'OPENING_LOT') WHERE id = ?").run(id);
    await ok(app.inject({ method: 'POST', url: `/reviews/${id}/decide`, payload: { finalEventType: 'DIGITAL_ASSET_RECEIPT', finalPurpose: 'X' } }));
    await ok(patch({ firstPeriod: '2026-05' }));
  });
});

describe('values that are not settings', () => {
  const BAD: [string, unknown][] = [
    ['firstPeriod', '2027-01'], ['firstPeriod', '2026-13'], ['firstPeriod', '2026-6'], ['firstPeriod', ''], ['firstPeriod', 202606], ['firstPeriod', null],
    ['firstPeriod', '0050-01'], ['firstPeriod', '2008-12'],
    ['timezone', 'Mars/Base'], ['timezone', '+08:00'], ['timezone', ''], ['timezone', null], ['timezone', ['UTC']],
    ['fiscalYearStartMonth', 0], ['fiscalYearStartMonth', 13], ['fiscalYearStartMonth', '4'], ['fiscalYearStartMonth', 1.5], ['fiscalYearStartMonth', null],
  ];
  beforeEach(() => company({ first: '2026-06' }));

  it.each(BAD)('%s %j is refused by name, on a change and on creation', async (field, value) => {
    await refusedUnchanged({ [field]: value }, [400, 'VALIDATION', field]);
    const companies = () => db.prepare('SELECT COUNT(*) AS n FROM entities').get();
    const before = companies();
    expect(refusal(await app.inject({ method: 'POST', url: '/entities', payload: { displayName: 'X', [field]: value } }))).toEqual([400, 'VALIDATION', field]);
    expect(companies()).toEqual(before);
  });

  it.each([[{}], [[]], [{ timeZone: 'UTC' }], [{ timezone: 'UTC', actor: 'x' }]])('a change that names no setting, or something else, is refused: %j', async (body) => {
    await refusedUnchanged(body, [400, 'VALIDATION', undefined]);
  });

  // At 17:00 UTC on 30 November it is already December in Taipei.
  it('the current month is the one of the timezone asked for', async () => {
    app._auth.setNow(Date.parse('2026-11-30T17:00:00Z'));
    await refusedUnchanged({ firstPeriod: '2026-12' }, [400, 'VALIDATION', 'firstPeriod']);
    await ok(patch({ firstPeriod: '2026-12', timezone: 'Asia/Taipei' }));
    await refusedUnchanged({ timezone: 'UTC' }, [400, 'VALIDATION', 'firstPeriod']);
  });
});

describe('POST /entities', () => {
  beforeEach(() => company({ first: '2026-06' }));
  const create = async (body: Record<string, unknown>) => {
    const { entity } = (await ok(app.inject({ method: 'POST', url: '/entities', payload: { displayName: 'New Co', ...body } }), 201)).json() as { entity: { id: string } };
    return (await ok(app.inject({ method: 'GET', url: `/entities/${entity.id}/periods` }))).json() as Record<string, any>;
  };

  it('takes the three settings', async () => {
    const body = await create({ timezone: 'America/New_York', firstPeriod: '2026-10', fiscalYearStartMonth: 4 });
    expect(body.settings).toEqual({ timezone: 'America/New_York', firstPeriod: '2026-10', fiscalYearStartMonth: 4, editable: true });
    expect(body.periods.map((p: { periodId: string }) => p.periodId)).toEqual(['2026-10', '2026-11', '2026-12']);
  });

  it('each may be left out; the first month is then the current one where the company is', async () => {
    app._auth.setNow(Date.parse('2026-11-30T17:00:00Z'));
    expect((await create({})).settings).toMatchObject({ timezone: 'Asia/Taipei', firstPeriod: '2026-12', fiscalYearStartMonth: 1 });
    expect((await create({ timezone: 'UTC' })).settings).toMatchObject({ timezone: 'UTC', firstPeriod: '2026-11', fiscalYearStartMonth: 1 });
  });
});

it('no other refusal names a field', async () => {
  await company({ first: '2026-06' });
  const r = await app.inject({ method: 'GET', url: `/entities/${C}/exceptions?periodId=2026-13` });
  expect(answer(r)).toEqual([404, 'PERIOD_NOT_FOUND']);
  expect(Object.keys((r.json() as { error: object }).error).sort()).toEqual(['code', 'message']);
});
