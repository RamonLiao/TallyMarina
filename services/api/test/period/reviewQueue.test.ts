/**
 * Design 1c §4: what still needs review is what still holds its month.
 * WHY: the close flow moves past Review only when the queue is empty. A duplicate that was dismissed stays NEEDS_REVIEW
 * for good; listed as waiting, it leaves no way to the journal or to anchoring from the screen.
 */
import { it, expect } from 'vitest';
import { buildTestApp, needsReviewClient } from '../helpers/app.js';
import { answer, C, monthsOf } from '../helpers/month.js';

it('a dismissed event leaves the review queue; an undecided and a deferred one stay', async () => {
  const app = await buildTestApp(false, needsReviewClient);
  const c = monthsOf(app, { first: '2026-06' });
  const [duplicate, deferred, waiting] = [
    await c.receipt('2026-06-10T00:00:00Z'), await c.receipt('2026-06-10T00:00:01Z'), await c.receipt('2026-06-10T00:00:02Z'),
  ];
  await c.price('2026-06-10');
  await c.classify();
  const queue = async (query: string) => ((await app.inject({ method: 'GET', url: `/entities/${C}/review-queue${query}` })).json() as
    { events: Array<{ id: string }> }).events.map((e) => e.id).sort();
  const decide = async (id: string, state: string, reasonCode: string) => answer(await app.inject({
    method: 'POST', url: `/exceptions/${encodeURIComponent(`CLASSIFY_REVIEW:${id}`)}/disposition`, payload: { periodId: '2026-06', state, reasonCode },
  }));
  for (const query of ['', '?periodId=2026-06']) expect(await queue(query)).toEqual([duplicate, deferred, waiting].sort());

  expect(await decide(duplicate, 'dismissed', 'DUPLICATE_CONFIRMED')).toEqual([200, undefined]);
  expect(await decide(deferred, 'deferred', 'PENDING_DOC')).toEqual([200, undefined]);
  for (const query of ['', '?periodId=2026-06']) expect(await queue(query)).toEqual([deferred, waiting].sort());
  // Only the queue: the event itself is untouched.
  expect(app._db.prepare('SELECT status FROM events WHERE id = ?').get(duplicate)).toEqual({ status: 'NEEDS_REVIEW' });
});
