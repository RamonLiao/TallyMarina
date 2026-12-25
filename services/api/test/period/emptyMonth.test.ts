/**
 * Design 1c §4 / C5: a month with little or nothing in it can still be closed.
 * WHY: months lock in order, so one month that can never turn green would stop every later one for good.
 */
import { it, expect, beforeEach } from 'vitest';
import { buildTestApp, needsReviewClient, type TestApp } from '../helpers/app.js';
import { answer, C, monthsOf, type Months } from '../helpers/month.js';

let app: TestApp;
let c: Months;
beforeEach(async () => { app = await buildTestApp(false); c = monthsOf(app, { first: '2026-06' }); });

const count = (table: string) =>
  (app._db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE entity_id = ?`).get(C) as { n: number }).n;
const OK = [200, undefined];
const redLights = async (periodId: string) =>
  (await c.cockpit(periodId)).lights.filter((l) => l.status !== 'mock' && l.status !== 'green').map((l) => [l.key, l.status]);

/** A person's decision on one of June's exceptions. */
const decide = (exceptionId: string, state: string, reasonCode: string) => app.inject({
  method: 'POST', url: `/exceptions/${encodeURIComponent(exceptionId)}/disposition`, payload: { periodId: '2026-06', state, reasonCode },
});

/** A month with holdings and nothing else to do: it is red for the revaluation alone, and closes after one. */
async function revalueAndLock(periodId: string, asOf: string): Promise<void> {
  expect(await redLights(periodId)).toEqual([['revaluation', 'red']]);
  expect(answer(await c.lock(periodId))).toEqual([409, 'LIGHTS_NOT_GREEN']);
  await c.price(asOf);
  expect((await c.revalue(periodId)).statusCode).toBe(201);
  expect(answer(await c.lock(periodId))).toEqual(OK);
}

it('a first month with nothing at all locks, and so does the next', async () => {
  expect(await redLights('2026-06')).toEqual([]);
  expect(await c.light('2026-06', 'revaluation')).toMatchObject({ status: 'green', note: 'No holdings' });
  expect(answer(await c.lock('2026-06'))).toEqual(OK);
  expect(answer(await c.lock('2026-07'))).toEqual(OK);
});

it('a month whose only event is a dismissed duplicate locks, and so does the next', async () => {
  const id = await c.receipt('2026-06-10T00:00:00Z');
  await c.classify(); // no price for the day, so the rules refuse it
  expect(answer(await c.lock('2026-06'))).toEqual([409, 'LIGHTS_NOT_GREEN']);
  expect(answer(await decide(`RULES_FAILED:${id}`, 'dismissed', 'DUPLICATE_CONFIRMED'))).toEqual(OK);
  expect(answer(await c.lock('2026-06'))).toEqual(OK);
  expect([count('journal_entries'), count('lot_movement')]).toEqual([0, 0]);
  expect(answer(await c.lock('2026-07'))).toEqual(OK);
});

/** June's only event waits for review. Its day has a price, so nothing but the review keeps it from being posted. */
async function receiptInReview(): Promise<string> {
  app = await buildTestApp(false, needsReviewClient);
  c = monthsOf(app, { first: '2026-06' });
  const id = await c.receipt('2026-06-10T00:00:00Z');
  await c.price('2026-06-10');
  await c.classify();
  expect(app._db.prepare('SELECT status FROM events WHERE id = ?').get(id)).toEqual({ status: 'NEEDS_REVIEW' });
  return id;
}

// WHY: approving a known duplicate only to get rid of it would book it.
it('a duplicate dismissed from the review queue does not hold its month, nor the next', async () => {
  const id = await receiptInReview();
  expect(answer(await decide(`CLASSIFY_REVIEW:${id}`, 'dismissed', 'DUPLICATE_CONFIRMED'))).toEqual(OK);
  expect(await redLights('2026-06')).toEqual([]);
  expect(answer(await c.lock('2026-06'))).toEqual(OK);
  expect([count('journal_entries'), count('lot_movement')]).toEqual([0, 0]);
  expect(answer(await c.lock('2026-07'))).toEqual(OK);
});

it.each(['no decision', 'deferred'])('an event in review with %s still holds its month', async (decision) => {
  const id = await receiptInReview();
  if (decision === 'deferred') expect(answer(await decide(`CLASSIFY_REVIEW:${id}`, 'deferred', 'PENDING_DOC'))).toEqual(OK);
  expect(await redLights('2026-06')).toEqual([['classification', 'red'], ['je', 'red']]);
  expect(answer(await c.lock('2026-06'))).toEqual([409, 'LIGHTS_NOT_GREEN']);
});

it('a month with only a zero-cost opening lot (IFRS) locks after its revaluation, and so does the next', async () => {
  await c.openingLot('2026-06-01T00:00:00Z', '0');
  await c.classify();
  expect((await c.runRules('2026-06')).statusCode).toBe(200);
  await revalueAndLock('2026-06', '2026-06-30');
  expect([count('journal_entries'), count('lot_movement')]).toEqual([0, 1]);
  await revalueAndLock('2026-07', '2026-07-31');
});

it('a middle month with holdings but no events still needs its revaluation, then locks, and so does the next', async () => {
  await c.openingLot('2026-06-01T00:00:00Z', '50');
  await c.classify();
  expect((await c.runRules('2026-06')).statusCode).toBe(200);
  await revalueAndLock('2026-06', '2026-06-30');
  await revalueAndLock('2026-07', '2026-07-31');
  await revalueAndLock('2026-08', '2026-08-31');
});
