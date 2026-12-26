import { buildApp, inject, assert, stubClassify } from './harness.js';
import { runPipeline } from './pipeline.js';
import { listJournal } from '../../src/store/journalStore.js';
import type { JournalEntry } from '../../src/deps/rulesEngine.js';

export async function run(): Promise<void> {
  const { app, db, cfg } = await buildApp();
  const entity = encodeURIComponent(cfg.entityId);
  const periodId = '2026-06'; // the seeded company's first month

  // ── Pipeline: classify → journal → snapshot ──
  await runPipeline(db, cfg, stubClassify, { periodId });

  // ── Accounting invariants ──
  const jeRows = listJournal(db, cfg.entityId);
  assert(jeRows.length > 0, 'no journal entries posted');

  const jes = jeRows.map((r) => JSON.parse(r.jeJson) as JournalEntry);

  // Every JE must balance: Σ DEBIT == Σ CREDIT
  for (const je of jes) {
    const dr = je.lines.filter((l) => l.side === 'DEBIT').reduce((s, l) => s + BigInt(l.amountMinor), 0n);
    const cr = je.lines.filter((l) => l.side === 'CREDIT').reduce((s, l) => s + BigInt(l.amountMinor), 0n);
    assert(dr === cr, `JE ${je.idempotencyKey} unbalanced: DEBIT ${dr} ≠ CREDIT ${cr}`);
  }

  // Trial balance nets to zero across all legs
  const tb = jes.flatMap((j) => j.lines)
    .reduce((s, l) => s + (l.side === 'DEBIT' ? BigInt(l.amountMinor) : -BigInt(l.amountMinor)), 0n);
  assert(tb === 0n, `trial balance does not net to zero: ${tb}`);

  // Review-queue must be drained: { events: [] }
  const rq = await inject(app, 'GET', `/entities/${entity}/review-queue`);
  assert(rq.status === 200, `review-queue failed: ${rq.status}`);
  const rqItems: unknown[] = Array.isArray(rq.body) ? rq.body : (rq.body.events ?? []);
  assert(rqItems.length === 0, `review-queue not drained: ${rqItems.length} item(s)`);

  // No orphan NEEDS_REVIEW events at freeze
  const evRes = await inject(app, 'GET', `/entities/${entity}/events`);
  assert(evRes.status === 200, `events fetch failed: ${evRes.status}`);
  const allEvents: Array<{ status: string }> = Array.isArray(evRes.body) ? evRes.body : (evRes.body.events ?? []);
  const needsReview = allEvents.filter((e) => e.status === 'NEEDS_REVIEW');
  assert(needsReview.length === 0, `orphan NEEDS_REVIEW events at freeze: ${needsReview.length}`);

  // ── Dismiss open material recon breaks (required for reconLight green) ──
  const reconRes = await inject(app, 'GET', `/entities/${entity}/reconciliation?periodId=${periodId}`);
  assert(reconRes.status === 200, `reconciliation fetch failed: ${reconRes.status}`);
  const reconRows: Array<{ wallet: string; coinType: string; material: boolean; disposition: unknown }> =
    reconRes.body.rows ?? [];

  for (const b of reconRows) {
    if (!b.material || b.disposition !== null) continue;
    const breakId = encodeURIComponent(`${b.wallet}|${b.coinType}`);
    const dispRes = await inject(app, 'POST', `/entities/${entity}/recon-breaks/${breakId}/disposition`, {
      state: 'dismissed',
      reasonCode: 'timing',
      periodId,
    });
    assert(dispRes.status === 200, `dismiss recon break ${b.wallet}|${b.coinType} failed: ${JSON.stringify(dispRes.body)}`);
  }

  // ── Lock period ──
  const lockRes = await inject(app, 'POST', `/entities/${entity}/period/lock`, { periodId });
  assert(lockRes.status === 200, `period lock failed: ${JSON.stringify(lockRes.body)}`);
  assert(lockRes.body.lock?.status === 'LOCKED', `expected LOCKED, got ${lockRes.body.lock?.status}`);

  // 1b: anchoring is an on-chain proposal signed by a company signer with their own credential and sponsored by the
  // server (POST /entities/:id/chain/tx → sign → /chain/tx/execute). The server holds no signing key, so this scenario
  // stops at the lock; the anchoring flow is covered by the API chain tests and the browser E2E.
  console.log('(S1) verified pipeline through journal+snapshot+lock; anchoring is a signer action (not driven here).');
}
