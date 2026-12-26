// services/api/src/exceptions/collect.ts
import type { Db } from '../store/db.js';
import { listEventsByPeriod } from '../store/eventStore.js';
import type { EventRow } from '../store/eventStore.js';
import { buildRuleInput } from '../http/buildRuleInput.js';
import { isMisplacedOpeningLot } from '../http/ingestEvent.js';
import { lotsForEvent } from '../http/lotsForEvent.js';
import { valuedLotRefusal } from '../http/valuedLots.js';
import { eventDateOf, pricesForEvent } from '../http/pricesForEvent.js';
import { evaluate } from '../deps/rulesEngine.js';
import { getPeriodLock } from '../periodLock/store.js';
import { getActivePolicy, getActiveCoaMapping, toResolvedPolicySet, buildCoaMappingFromRules } from '../store/policyStore.js';
import { type Exception, type ExceptionCategory, severityRank } from './types.js';

function aiBlock(e: EventRow) {
  const has = e.aiEventType !== null || e.aiConfidence !== null;
  return has ? { eventType: e.aiEventType, purpose: e.aiPurpose, confidence: e.aiConfidence, reasoning: e.aiReasoning } : null;
}

// Best-effort amount extraction from the normalized payload — surfaced for future
// materiality sorting (spec §9.5). Never throws.
function amountOf(e: EventRow): string | null {
  try {
    const raw = JSON.parse(e.rawJson) as Record<string, unknown>;
    const v = raw.amount ?? raw.value ?? (raw as Record<string, unknown>).quantity;
    return v == null ? null : String(v);
  } catch { return null; }
}

function mk(category: ExceptionCategory, e: EventRow, reason: string): Exception {
  return {
    exceptionId: `${category}:${e.id}`,
    category, eventId: e.id, severity: severityRank(category),
    reason, amount: amountOf(e), ai: aiBlock(e),
  };
}

/**
 * Pure read-aggregator. Projects current events into typed exceptions.
 * NO writes, NO persistence — single source of truth stays in events + rules engine.
 * `evaluate()` is the same pure function run-rules uses; calling it here is side-effect free.
 */
export function collectExceptions(db: Db, entityId: string, periodId: string, lowConfidence: number): Exception[] {
  const out: Exception[] = [];
  // Probe "would this event post?" under the REAL period state so the diagnosis
  // matches what run-rules would actually do (locked → PERIOD_CLOSED is truthful).
  const periodOpen = getPeriodLock(db, entityId, periodId).status !== 'LOCKED';
  // Loaded ONCE per call (Task 3 read-path switchover) — never per-event, never from the
  // legacy demo policy constants.
  const activePolicy = getActivePolicy(db, entityId);
  const activeCoa = getActiveCoaMapping(db, entityId);
  const enginePolicy = toResolvedPolicySet(activePolicy.doc, periodOpen);
  const engineCoa = buildCoaMappingFromRules(activeCoa.rules);
  // D14: memoize prices by as-of date WITHIN this single collectExceptions call — already
  // scoped to one entityId, never mix across entities/days.
  const priceCache = new Map<string, ReturnType<typeof pricesForEvent>>();
  for (const e of listEventsByPeriod(db, entityId, periodId)) {
    if (e.status === 'NEEDS_REVIEW') {
      out.push(mk('CLASSIFY_REVIEW', e, 'AI routed to human review (low classification confidence)'));
    }
    if (e.status === 'AUTO' && e.aiConfidence !== null && e.aiConfidence < lowConfidence) {
      out.push(mk('LOW_CONFIDENCE_AUTO', e, `auto-classified at ${e.aiConfidence.toFixed(2)}, below comfort band ${lowConfidence}`));
    }
    // RULES_FAILED: non-POSTED APPROVED/AUTO events that cannot post.
    if (e.status === 'APPROVED' || e.status === 'AUTO') {
      let reason = '';
      try {
        const asOf = eventDateOf(db, e);
        let prices = priceCache.get(asOf);
        if (!prices) { prices = pricesForEvent(db, e); priceCache.set(asOf, prices); }
        const o = evaluate(buildRuleInput(e, { periodId, periodOpen, eventDate: asOf, lots: lotsForEvent(db, e, activePolicy.doc), policySet: enginePolicy, coaMapping: engineCoa, prices }));
        if (o.decision !== 'POSTABLE' || o.journalEntries.length === 0) {
          reason = o.exceptions[0]?.code ?? (o.decision === 'POSTABLE' ? 'NO_JOURNAL_ENTRIES' : o.decision);
        }
        // run-rules refuses these itself: the engine knows neither the lots units arrive in nor the company's first month.
        if (periodOpen) reason = valuedLotRefusal(db, e, o.lotMovements) ?? reason;
        if (periodOpen && isMisplacedOpeningLot(db, e)) reason = 'OPENING_LOT_NOT_IN_FIRST_PERIOD';
      } catch (err) {
        reason = `EVAL_THREW: ${(err as Error).message}`;
      }
      if (reason) out.push(mk('RULES_FAILED', e, reason));
    }
  }
  out.sort((a, b) => b.severity - a.severity || (a.ai?.confidence ?? 1) - (b.ai?.confidence ?? 1));
  return out;
}
