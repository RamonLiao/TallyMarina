/**
 * Design 1c §4: an event the rules cannot post is refused on its own.
 * WHY: ingest takes events without a coin. "No coin" was once read as "every coin", so one such event looked as if it drew
 * on fair-value lots under another standard: the whole run was refused, running the revaluation again was refused as well,
 * and the month could never be posted or locked.
 */
import { describe, it, expect } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import { buildTestApp } from '../helpers/app.js';
import { answer, C, monthsOf, SUI } from '../helpers/month.js';
import { encodeReconBreakId } from '../../src/reconciliation/breakId.js';

const ok = async (r: Promise<LightMyRequestResponse>, status = 200) => {
  const got = await r;
  expect(got.statusCode, got.body).toBe(status);
  return got;
};

const STANDARDS = {
  'US GAAP, SUI at fair value': { accountingStandard: 'US_GAAP', asu202308Applies: { [SUI]: true } },
  'IFRS, at cost': null,
};

describe('an event without a coin', () => {
  it.each(Object.entries(STANDARDS))('%s: it alone is refused; the rest of the month posts and closes', async (_name, changes) => {
    const app = await buildTestApp(false);
    const c = monthsOf(app, { first: '2026-05' });
    if (changes) await ok(app.inject({ method: 'PATCH', url: '/policy/policy-set', payload: { entity: C, reason: 'r', changes } }));
    const status = (id: string) => (app._db.prepare('SELECT status FROM events WHERE id = ?').get(id) as { status: string }).status;
    const receive = async (month: string, day: string) => {
      const id = await c.receipt(`${month}-${day}T00:00:00Z`); // one SUI
      await c.price(`${month}-${day}`, '1.00');
      await c.classify();
      return id;
    };
    const decide = (month: string) => ok(c.post(`recon-breaks/${encodeURIComponent(encodeReconBreakId('0xw', SUI))}/disposition`,
      { periodId: month, state: 'resolved', reasonCode: 'timing' }));

    await receive('2026-05', '10');
    await ok(c.runRules('2026-05'));
    await c.price('2026-05-31', '0.80'); // off cost, so that every basis has something to book
    await ok(c.revalue('2026-05'), 201);
    await decide('2026-05');
    await ok(c.lock('2026-05'));

    await receive('2026-06', '10');
    await ok(c.runRules('2026-06'));
    await c.price('2026-06-30', '0.70');
    await ok(c.revalue('2026-06'), 201);

    const coinless = await c.arrive('2026-06-11T00:00:00Z', { coinType: null, assetDecimals: null });
    const normal = await receive('2026-06', '12');
    expect((await ok(c.runRules('2026-06'))).json()).toMatchObject({ posted: 1, skipped: 1 });
    expect([status(normal), status(coinless)]).toEqual(['POSTED', 'AUTO']);

    // Refused with the engine's own reason, and in the way of the close until somebody decides on it.
    const { exceptions, summary } = (await ok(app.inject({ method: 'GET', url: `/entities/${C}/exceptions?periodId=2026-06` }))).json() as
      { exceptions: Array<{ exceptionId: string; eventId: string; reason: string }>; summary: { blocking: number } };
    expect(exceptions.map((e) => [e.eventId, e.reason])).toEqual([[coinless, 'SCHEMA_INVALID']]);
    expect(summary.blocking).toBe(1);

    await ok(c.revalue('2026-06'), 201); // a third SUI came in
    await decide('2026-06');
    expect(answer(await c.lock('2026-06'))).toEqual([409, 'LIGHTS_NOT_GREEN']);
    await ok(app.inject({
      method: 'POST', url: `/exceptions/${encodeURIComponent(exceptions[0]!.exceptionId)}/disposition`,
      payload: { periodId: '2026-06', state: 'dismissed', reasonCode: 'RECLASSIFIED' },
    }));
    await ok(c.lock('2026-06'));
  });
});
