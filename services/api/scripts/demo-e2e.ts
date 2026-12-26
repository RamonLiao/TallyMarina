/**
 * demo-e2e.ts — drives the close-the-period pipeline in-process:
 * classify → decide → run-rules → snapshot.
 *
 * Anchoring is NOT part of this script any more (1b): a snapshot is anchored through an on-chain
 * proposal that a company signer signs with their own credential and the server sponsors
 * (POST /entities/:id/chain/tx → sign → /chain/tx/execute). The server never holds a signing key,
 * so there is no server-side anchoring step to drive from here.
 *
 * Run:
 *   npx tsx services/api/scripts/demo-e2e.ts
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/store/db.js';
import { seed } from '../src/store/seed.js';
import {
  listEvents, setAiSuggestion, setDecision, markPosted, listByStatus,
} from '../src/store/eventStore.js';
import { insertJournalEntry, listJournal } from '../src/store/journalStore.js';
import { insertLotMovement, acquireLotSeq } from '../src/store/lotMovementStore.js';
import { insertSnapshot } from '../src/store/snapshotStore.js';
import { buildRuleInput } from '../src/http/buildRuleInput.js';
import { lotsForEvent } from '../src/http/lotsForEvent.js';
import { eventDateOf, pricesForEvent } from '../src/http/pricesForEvent.js';
import { insertPricePoint } from '../src/store/pricePointStore.js';
import { getActivePolicy, getActiveCoaMapping, toResolvedPolicySet, buildCoaMappingFromRules } from '../src/store/policyStore.js';
import { evaluate, leafHash, type JournalEntry } from '../src/deps/rulesEngine.js';
import { buildSnapshot, InMemorySnapshotRepo } from '../src/deps/snapshotSvc.js';
import { makeGeminiClient } from '../src/ai/geminiClient.js';
import { classifyEvent } from '../src/ai/classify.js';
import type { FixtureBundle } from '../src/deps/ingestion.js';

async function main(): Promise<void> {
  const cfg = loadConfig();

  const db = openDb(':memory:');
  const fixturePath = join(
    dirname(fileURLToPath(import.meta.url)), '..', 'src', 'fixtures', 'acme-pilot-001.events.json',
  );
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as FixtureBundle;
  seed(db, {
    entityId: cfg.entityId,
    originalPackageId: cfg.anchorOriginalPackageId,
  }, fixture);
  // Valuation needs a price on the day of the receipt and of the payment.
  for (const asOf of ['2026-06-01', '2026-06-02']) {
    insertPricePoint(db, {
      entityId: cfg.entityId, coinType: '0x2::sui::SUI', asOf, priceMinor: '100', quoteCurrency: 'USD',
      principalMarket: 'manual', source: 'manual', level: 'LEVEL_2',
    });
  }
  console.log('[demo-e2e] DB seeded');

  // ── 1. Classify every event ──
  const ai = makeGeminiClient(cfg.geminiApiKey);
  const periodId = '2026-06'; // the seeded company's first month

  for (const ev of listEvents(db, cfg.entityId)) {
    const r = await classifyEvent(
      { rawJson: ev.rawJson },
      { client: ai, model: cfg.aiModelClassify, threshold: cfg.aiConfidenceThreshold },
    );
    setAiSuggestion(db, ev.id, {
      aiEventType: r.suggestion.eventType,
      aiPurpose: r.suggestion.economicPurpose,
      aiCounterparty: r.suggestion.counterparty,
      aiConfidence: r.suggestion.confidence,
      aiReasoning: r.suggestion.reasoning,
      nextStatus: r.routing,
    });
    console.log(`  classify ${ev.id}: conf=${r.suggestion.confidence.toFixed(2)} → ${r.routing}${r.degraded ? ' (degraded)' : ''}`);
  }

  // ── 2. Auto-approve NEEDS_REVIEW via direct-parse (demo only) ──
  for (const ev of listByStatus(db, cfg.entityId, 'NEEDS_REVIEW')) {
    const ne = JSON.parse(ev.rawJson) as { eventType?: string; economicPurpose?: string };
    setDecision(db, ev.id, {
      finalEventType: ne.eventType ?? 'DIGITAL_ASSET_RECEIPT',
      finalPurpose: ne.economicPurpose ?? 'TRADING',
    });
  }

  // ── 3. Run rules → journal entries + lot movements ──
  // Mirror the run-rules route: sort chronologically so originating lots (OPENING_LOT, receipts)
  // persist before consumers fold them, and persist lot movements atomically alongside JEs so a
  // payment leg folds a REAL, non-empty pool instead of INSUFFICIENT_LOT-skipping.
  const eventTimeOf = (ev: { rawJson: string }) => (JSON.parse(ev.rawJson) as { eventTime: string }).eventTime;
  const approved = [
    ...listByStatus(db, cfg.entityId, 'APPROVED'),
    ...listByStatus(db, cfg.entityId, 'AUTO'),
  ].sort((a, b) => eventTimeOf(a).localeCompare(eventTimeOf(b)) || a.id.localeCompare(b.id));
  // Loaded ONCE for the demo run (Task 3 read-path switchover) — db is already seeded.
  const activePolicy = getActivePolicy(db, cfg.entityId);
  const activeCoa = getActiveCoaMapping(db, cfg.entityId);
  const enginePolicy = toResolvedPolicySet(activePolicy.doc, true);
  const engineCoa = buildCoaMappingFromRules(activeCoa.rules);
  for (const ev of approved) {
    // Fresh in-memory DB — the demo period is never locked here.
    const out = evaluate(buildRuleInput(ev, {
      periodId, periodOpen: true, lots: lotsForEvent(db, ev), policySet: enginePolicy, coaMapping: engineCoa,
      eventDate: eventDateOf(db, ev), prices: pricesForEvent(db, ev),
    }));
    if (out.decision !== 'POSTABLE') {
      // Fail loud: the curated fixture is all happy-path, a skip here means a real regression.
      throw new Error(`demo-e2e: expected POSTABLE for ${ev.id} but got ${out.decision} ${JSON.stringify(out.exceptions)}`);
    }
    const acquireStamp = `${eventTimeOf(ev)}|${ev.id}`;
    // JE + movements + status flip are one atomic unit — a movement failure rolls the JE back too.
    const persist = db.transaction(() => {
      let anchorJeId: string | null = null;
      for (const je of out.journalEntries) {
        const jeId = `je-${ev.id}-${je.idempotencyKey}`;
        insertJournalEntry(db, {
          id: jeId,
          entityId: cfg.entityId,
          eventId: ev.id,
          jeJson: JSON.stringify(je),
          idempotencyKey: je.idempotencyKey,
          leafHash: leafHash(je),
          periodId: ev.periodId ?? periodId,
        });
        if (anchorJeId === null) anchorJeId = jeId;
      }
      const anchorKey = out.journalEntries[0]?.idempotencyKey ?? ev.id;
      for (const m of out.lotMovements) {
        const isAcquire = !m.deltaQtyMinor.startsWith('-');
        insertLotMovement(db, {
          id: `lm-${anchorKey}-${m.lotId}`,
          entityId: ev.entityId, eventId: ev.id, jeId: anchorJeId,
          lotId: m.lotId, lotSeq: isAcquire ? acquireStamp : acquireLotSeq(db, ev.entityId, m.lotId),
          periodId: ev.periodId ?? periodId, coinType: m.coinType, wallet: m.wallet,
          deltaQtyMinor: m.deltaQtyMinor, deltaCostMinor: m.deltaCostMinor,
          costBasisMethod: 'FIFO', policySetVersion: activePolicy.doc.policySetVersion,
          idempotencyKey: `${anchorKey}|${m.lotId}`,
        });
      }
      markPosted(db, ev.id);
    });
    persist();
    console.log(`  posted ${ev.id}: ${out.journalEntries.length} JE(s), ${out.lotMovements.length} movement(s)`);
  }

  const jeRows = listJournal(db, cfg.entityId);
  if (jeRows.length === 0) throw new Error('no journal entries posted — fix buildRuleInput / fixture data');
  const jes: JournalEntry[] = jeRows.map((r) => JSON.parse(r.jeJson) as JournalEntry);
  console.log(`[demo-e2e] ${jes.length} journal entries`);

  // ── 4. Snapshot ──
  const outputs = jes.map((je) => ({
    decision: 'POSTABLE' as const,
    assessment: { eventType: 'DIGITAL_ASSET_RECEIPT' as const, accountingClass: '', measurementModel: '' },
    measurements: [],
    lotMovements: [],
    journalEntries: [je],
    disclosureFacts: [],
    exceptions: [],
    explanation: { ruleIds: [], policyVersions: ['demo-ps-1', 'demo-rule-1'], priceRefs: [], fxRefs: [] },
  }));
  const { auditSnapshot } = buildSnapshot(
    outputs,
    { entityId: cfg.entityId, periodId, createdAtLogical: Date.now() },
    new InMemorySnapshotRepo(),
  );
  const snapId = `snap-${cfg.entityId}-${periodId}-${auditSnapshot.seq}`;
  insertSnapshot(db, {
    id: snapId,
    entityId: cfg.entityId,
    periodId,
    seq: auditSnapshot.seq,
    manifestJson: JSON.stringify(auditSnapshot.manifest),
    manifestHash: auditSnapshot.manifestHash,
    merkleRoot: auditSnapshot.merkleRoot,
    leafCount: auditSnapshot.leafCount,
    supersedesSeq: auditSnapshot.supersedesSeq,
  });
  console.log(`[demo-e2e] snapshot ${snapId} (seq=${auditSnapshot.seq}, leaves=${auditSnapshot.leafCount})`);

  console.log('[demo-e2e] FROZEN. Anchoring is done by a company signer through the chain routes (proposal, sponsored gas).');
}

main().then(() => process.exit(0)).catch((e) => { console.error('[demo-e2e] FATAL:', e); process.exit(1); });
