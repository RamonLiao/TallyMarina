/**
 * Design 1c §7: the list of a company's months, and the lists that can be narrowed to one.
 * WHY: the screens take the active month, what is read-only and the ends of each quarter from this answer and compute
 * none of it themselves, so a wrong status here is a wrong button there.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import type { Db } from '../../src/store/db.js';
import { buildTestApp, needsReviewClient, type TestApp } from '../helpers/app.js';
import { seedSnapshot } from '../helpers.js';
import { loginAs } from '../helpers/auth.js';
import { answer, C, monthsOf, SUI, type Months } from '../helpers/month.js';
import { lockThrough } from '../helpers/periods.js';

let app: TestApp;
let db: Db;
let c: Months;

async function company(o: { first: string; timezone?: string }, client?: Parameters<typeof buildTestApp>[1]): Promise<void> {
  app = await buildTestApp(false, client);
  db = app._db;
  c = monthsOf(app, o);
}
const ok = async (r: Promise<LightMyRequestResponse>, status = 200) => {
  const got = await r;
  expect(got.statusCode, got.body).toBe(status);
  return got;
};
const get = async (path: string) => (await ok(app.inject({ method: 'GET', url: `/entities/${C}/${path}` }))).json() as Record<string, any>;
const anchor = (periodId: string) => seedSnapshot(db, { id: `snap-${periodId}`, entityId: C, periodId, status: 'ANCHORED' });

describe('GET /entities/:id/periods', () => {
  // The clock stands at 5 December 2026.
  it('a locked and anchored month, a locked one, the active one and one after it', async () => {
    await company({ first: '2026-09' });
    lockThrough(db, C, '2026-10');
    anchor('2026-09');
    expect(await get('periods')).toEqual({
      settings: { timezone: 'UTC', firstPeriod: '2026-09', fiscalYearStartMonth: 1, editable: false },
      activePeriodId: '2026-11',
      periods: [
        { periodId: '2026-09', startDate: '2026-09-01', endDate: '2026-09-30', status: 'LOCKED', anchored: true, ended: true },
        { periodId: '2026-10', startDate: '2026-10-01', endDate: '2026-10-31', status: 'LOCKED', anchored: false, ended: true },
        { periodId: '2026-11', startDate: '2026-11-01', endDate: '2026-11-30', status: 'ACTIVE', anchored: false, ended: true },
        { periodId: '2026-12', startDate: '2026-12-01', endDate: '2026-12-31', status: 'FUTURE', anchored: false, ended: false },
      ],
      rollups: [
        { kind: 'QUARTER', label: 'Q3 2026', from: '2026-09', to: '2026-09', hasOpen: false },
        { kind: 'QUARTER', label: 'Q4 2026', from: '2026-10', to: '2026-12', hasOpen: true },
        { kind: 'YEAR', label: '2026', from: '2026-09', to: '2026-12', hasOpen: true },
      ],
    });
  });

  it('a reopened month is the active one again and still says a version of it is on chain', async () => {
    await company({ first: '2026-09' });
    lockThrough(db, C, '2026-09');
    anchor('2026-09');
    const { request } = (await ok(c.requestReopen('2026-09'), 201)).json() as { request: { id: string } };
    await ok(c.approveReopen(request.id));
    const { activePeriodId, periods } = await get('periods');
    expect([activePeriodId, periods[0].status, periods[0].anchored, periods[1].status]).toEqual(['2026-09', 'ACTIVE', true, 'FUTURE']);
  });

  // 30 November ends in Taipei at 16:00 UTC. The last month to lock is offered from then on, not from midnight UTC.
  it('a month has ended when the company’s own calendar has passed its last day', async () => {
    await company({ first: '2026-11', timezone: 'Asia/Taipei' });
    const ended = async () => (await get('periods')).periods[0].ended as boolean;
    app._auth.setNow(Date.parse('2026-11-30T16:00:00Z') - 1);
    expect(await ended()).toBe(false);
    app._auth.setNow(Date.parse('2026-11-30T16:00:00Z'));
    expect(await ended()).toBe(true);
  });

  it('fills in the months up to the current one', async () => {
    await company({ first: '2026-09' });
    db.prepare("DELETE FROM accounting_period WHERE entity_id = ? AND period_id > '2026-10'").run(C);
    expect((await get('periods')).periods.map((p: { periodId: string }) => p.periodId))
      .toEqual(['2026-09', '2026-10', '2026-11', '2026-12']);
  });

  it('a company can change its settings until something is posted', async () => {
    await company({ first: '2026-12' });
    expect((await get('periods')).settings.editable).toBe(true);
    await c.receipt('2026-12-02T00:00:00Z');
    expect((await get('periods')).settings.editable).toBe(true);
    await c.price('2026-12-02');
    await c.classify();
    await ok(c.runRules('2026-12'));
    expect((await get('periods')).settings.editable).toBe(false);
  });
});

describe('a stranger learns nothing', () => {
  const REQUESTS: Record<string, (id: string) => InjectOptions> = {
    'the month list': (id) => ({ method: 'GET', url: `/entities/${id}/periods` }),
    'changing the settings': (id) => ({ method: 'PATCH', url: `/entities/${id}/period-settings`, payload: { timezone: 'UTC' } }),
    'changing the settings to nonsense': (id) => ({ method: 'PATCH', url: `/entities/${id}/period-settings`, payload: { timezone: 'Mars/Base' } }),
    // Each of these would be a 400 or a PERIOD_NOT_FOUND for a member: access is judged first.
    'a trial balance without months': (id) => ({ method: 'GET', url: `/entities/${id}/trial-balance` }),
    'a roll-forward of a month that does not exist': (id) => ({ method: 'GET', url: `/entities/${id}/roll-forward?from=2026-13&to=2026-13` }),
    'holdings without a month': (id) => ({ method: 'GET', url: `/entities/${id}/lots` }),
    'events of a month that does not exist': (id) => ({ method: 'GET', url: `/entities/${id}/events?periodId=2026-13` }),
    'entries of a month that does not exist': (id) => ({ method: 'GET', url: `/entities/${id}/journal?periodId=2026-13` }),
    'the review queue of a month that does not exist': (id) => ({ method: 'GET', url: `/entities/${id}/review-queue?periodId=2026-13` }),
  };

  it.each(Object.keys(REQUESTS))('%s: the answer of a company that does not exist', async (name) => {
    await company({ first: '2026-11' });
    const { cookie } = await loginAs(app, { email: 'stranger@x.test' });
    const ask = async (id: string) => {
      const r = await app.rawInject({ ...REQUESTS[name]!(id), headers: { cookie } });
      return [r.statusCode, r.body.split(`entity ${id}`).join('entity <ID>')];
    };
    const settings = () => db.prepare('SELECT * FROM entities WHERE id = ?').get(C);
    const before = settings();
    const theirs = await ask(C);
    expect(theirs[0]).toBe(404);
    expect(theirs[1]).toContain('ENTITY_NOT_FOUND');
    expect(theirs).toEqual(await ask('nobody'));
    expect(settings()).toEqual(before);
  });
});

describe('the lists can be narrowed to one month', () => {
  /** One receipt in May and one in June. */
  async function twoMonths(client?: Parameters<typeof buildTestApp>[1]): Promise<{ may: string; june: string }> {
    await company({ first: '2026-05' }, client);
    for (const m of ['2026-05', '2026-06']) await c.price(`${m}-10`);
    const may = await c.receipt('2026-05-10T00:00:00Z');
    const june = await c.receipt('2026-06-10T00:00:00Z');
    await c.classify();
    return { may, june };
  }

  it('events', async () => {
    const { may, june } = await twoMonths();
    const ids = async (query: string) => (await get(`events${query}`)).events.map((e: { id: string }) => e.id).sort();
    expect(await ids('?periodId=2026-05')).toEqual([may]);
    expect(await ids('?periodId=2026-06')).toEqual([june]);
    expect(await ids('?periodId=2026-07')).toEqual([]);
    expect(await ids('')).toEqual([may, june].sort());
  });

  it('review queue', async () => {
    const { may, june } = await twoMonths(needsReviewClient);
    const ids = async (query: string) => (await get(`review-queue${query}`)).events.map((e: { id: string }) => e.id).sort();
    expect(await ids('?periodId=2026-05')).toEqual([may]);
    expect(await ids('?periodId=2026-06')).toEqual([june]);
    expect(await ids('')).toEqual([may, june].sort());
  });

  it('journal', async () => {
    const { may, june } = await twoMonths();
    await ok(c.runRules('2026-05'));
    lockThrough(db, C, '2026-05');
    await ok(c.runRules('2026-06'));
    const ids = async (query: string) => (await get(`journal${query}`)).journal.map((e: { eventId: string }) => e.eventId).sort();
    expect(await ids('?periodId=2026-05')).toEqual([may]);
    expect(await ids('?periodId=2026-06')).toEqual([june]);
    expect(await ids('')).toEqual([may, june].sort());
  });
});

describe('holdings as of a month’s end', () => {
  beforeEach(async () => {
    await company({ first: '2026-05' });
    for (const m of ['2026-05', '2026-06']) await c.price(`${m}-10`);
    await c.receipt('2026-05-10T00:00:00Z');
    await c.classify();
    await ok(c.runRules('2026-05'));
    lockThrough(db, C, '2026-05');
  });
  const held = (body: Record<string, any>) => body.groups.flatMap((g: any) => g.lots.map((l: any) => [l.remainingQtyMinor, l.costMinor, l.drift, l.movements.length]));
  const june = async (over: Record<string, unknown>) => {
    await c.arrive('2026-06-10T00:00:00Z', over);
    await c.classify();
    expect((await ok(c.runRules('2026-06'))).json()).toMatchObject({ skipped: 0 });
  };

  it('May’s are unchanged by a sale in June, down to the movements and the recomputed figures', async () => {
    const before = await get('lots?periodId=2026-05');
    expect(held(before)).toEqual([['1000000000', '100', null, 1]]);
    await june({ eventType: 'DIGITAL_ASSET_PAYMENT', economicPurpose: 'VENDOR_PAYMENT', quantityMinor: '400000000' });
    expect(await get('lots?periodId=2026-05')).toEqual(before);
    expect(held(await get('lots?periodId=2026-06'))).toEqual([['600000000', '60', null, 2]]);
  });

  it('a lot sold completely in June is still there at the end of May', async () => {
    await june({ eventType: 'DIGITAL_ASSET_PAYMENT', economicPurpose: 'VENDOR_PAYMENT' });
    expect(held(await get('lots?periodId=2026-05'))).toEqual([['1000000000', '100', null, 1]]);
    expect((await get('lots?periodId=2026-06')).groups).toEqual([]);
  });

  it('a coin bought in June is not held at the end of May', async () => {
    await june({ wallet: '0xw2' });
    expect((await get('lots?periodId=2026-05')).groups.map((g: { wallet: string; coinType: string }) => [g.wallet, g.coinType])).toEqual([['0xw', SUI]]);
    expect((await get('lots?periodId=2026-06')).groups).toHaveLength(2);
  });

  it('has no month to fall back on', async () => {
    const ask = async (q: string) => answer(await app.inject({ method: 'GET', url: `/entities/${C}/lots${q}` }));
    expect(await ask('')).toEqual([400, 'PERIOD_ID_REQUIRED']);
    expect(await ask('?periodId=2026-04')).toEqual([404, 'PERIOD_NOT_FOUND']);
  });
});
