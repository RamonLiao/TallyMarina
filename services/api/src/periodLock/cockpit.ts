import type { Db } from '../store/db.js';
import type { PeriodStatus } from './state.js';
import { getPeriodLock } from './store.js';
import { isAnchoredMonth, hasPendingReviewSnapshotForPeriod } from '../store/snapshotStore.js';
import { listJournal } from '../store/journalStore.js';
import { deriveAnchorStaleness, type AnchorStaleness } from './anchorStaleness.js';
import { collectExceptions } from '../exceptions/collect.js';
import { getDisposition } from '../store/dispositionStore.js';
import { blocksClose } from '../exceptions/disposition.js';
import { BLOCKING_CATEGORIES } from '../exceptions/types.js';
import { openMaterialReconBlockers, unregisteredAssetBlockers } from '../reconciliation/collect.js';
import { listEventsByPeriod, type EventRow } from '../store/eventStore.js';
import { listPeriodRows } from '../period/store.js';
import { loadRevaluationContext } from '../revaluation/orchestrate.js';
import { buildRollForward } from '../reports/rollForward.js';

export type LightStatus = 'green' | 'red' | 'stale' | 'mock';
export interface Light { key: string; status: LightStatus; label: string; real: boolean; note?: string }
export interface CockpitView {
  lights: Light[]; status: PeriodStatus; anchored: boolean; staleAnchor: boolean;
  /** 1b: a snapshot of this period is PENDING_REVIEW (its anchor proposal waits for approval). Not anchored yet. */
  pendingReview: boolean;
  anchorStaleness: AnchorStaleness | null;
  closeable: boolean; reopenCount: number; restatementReason: string | null; reasonCode: string | null;
}

interface JeLine { account: string; side: 'DEBIT' | 'CREDIT'; amountMinor: string }
interface Je { lines: JeLine[] }

/**
 * Whether a NEEDS_REVIEW event still waits for its review. A dismissed CLASSIFY_REVIEW exception settles it (a dismissed
 * duplicate stays NEEDS_REVIEW forever); nothing else does.
 */
export function stillNeedsReview(db: Db, eventId: string): boolean {
  return getDisposition(db, 'CLASSIFY_REVIEW', eventId)?.state !== 'dismissed';
}

// Whether an event that is not in the journal still stands in the way of closing its month. Both lights below ask this,
// and whatever it lets through the snapshot gate lets through too, so a month that may lock may also freeze.
//   - not classified: always. There is nothing to decide on yet, and after the lock nothing could classify or post it.
//   - waiting for review: until it is reviewed, or its CLASSIFY_REVIEW exception is dismissed (a dismissed duplicate stays
//     NEEDS_REVIEW forever). Nothing else will do, 'resolved' included: the event is neither classified nor booked, and
//     after the lock it could be neither.
//   - classified but not posted: until its RULES_FAILED exception is decided. While the period is open such an event still
//     evaluates as postable, so it is no exception yet; once the period locks it can never post (PERIOD_CLOSED) and
//     becomes a RULES_FAILED that blocks the snapshot.
function holdsClose(db: Db, e: EventRow): boolean {
  switch (e.status) {
    case 'INGESTED': return true;
    case 'NEEDS_REVIEW': return stillNeedsReview(db, e.id);
    case 'AUTO': case 'APPROVED': return blocksClose(getDisposition(db, 'RULES_FAILED', e.id));
    default: return false; // POSTED, and the SYSTEM rows a revaluation run leaves
  }
}

function classificationLight(db: Db, entityId: string, periodId: string, lowConf: number): Light {
  const holding = listEventsByPeriod(db, entityId, periodId).filter((e) => holdsClose(db, e));
  const unclassified = holding.filter((e) => e.status === 'INGESTED').length;
  const unposted = holding.filter((e) => e.status === 'AUTO' || e.status === 'APPROVED').length;
  const blocking = collectExceptions(db, entityId, periodId, lowConf)
    .filter((e) => BLOCKING_CATEGORIES.includes(e.category))
    .filter((e) => blocksClose(getDisposition(db, e.category, e.eventId))).length;
  const green = holding.length === 0 && blocking === 0;
  const notes = [
    ...(unclassified > 0 ? [`${unclassified} ${unclassified === 1 ? 'event is' : 'events are'} not classified yet`] : []),
    ...(unposted > 0 ? [`${unposted} classified ${unposted === 1 ? 'event is' : 'events are'} not posted to the journal yet`] : []),
  ];
  return {
    key: 'classification', status: green ? 'green' : 'red', label: 'Classification', real: true,
    ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
  };
}

// Single source of truth (Rule 7) for the 'je' light's green/red predicate, about this month alone (design 1c §4, §8):
// no event of the month is left unposted and undecided (holdsClose), and each of the month's entries balances on accounts
// the chart knows. Together that is the month's trial balance tie-out; a month with no entries passes it. An earlier or later month's bad entry
// turns that month red, not this one. Fail-closed like the recon/registry/revaluation lights: a corrupt amount, or an
// entry anywhere that carries no known month (it could be this month's), is red and never throws.
// driftedLights (LOCKED-period fail-loud re-check, spec ruling 4) recomputes against the EXACT same
// semantics jeLight uses — a period can only ever drift against what actually made 'je' green at lock time, never a
// narrower re-derivation (final review I-1).
function computeJeGreen(db: Db, entityId: string, periodId: string): boolean {
  if (listEventsByPeriod(db, entityId, periodId).some((e) => holdsClose(db, e))) return false;
  const months = new Set(listPeriodRows(db, entityId).map((p) => p.periodId));
  if (listJournal(db, entityId).some((r) => !r.periodId || !months.has(r.periodId))) return false;
  const accounts = new Set((db.prepare('SELECT name FROM accounts WHERE entity_id = ?').all(entityId) as { name: string }[])
    .map((a) => a.name));
  return listJournal(db, entityId, periodId).every((r) => {
    let net = 0n;
    for (const l of (JSON.parse(r.jeJson) as Je).lines) {
      if (!/^\d+$/.test(l.amountMinor) || !accounts.has(l.account)) return false;
      net += l.side === 'DEBIT' ? BigInt(l.amountMinor) : -BigInt(l.amountMinor);
    }
    return net === 0n;
  });
}

function jeLight(db: Db, entityId: string, periodId: string): Light {
  const green = computeJeGreen(db, entityId, periodId);
  return { key: 'je', status: green ? 'green' : 'red', label: 'Journal entries (TB tie-out)', real: true };
}

function reconLight(db: Db, entityId: string, periodId: string): Light {
  try {
    const blocking = openMaterialReconBlockers(db, entityId, periodId).length;
    return { key: 'recon', status: blocking === 0 ? 'green' : 'red', label: 'Reconciliation', real: true };
  } catch {
    // Cannot verify reconciliation (e.g. wallet-less event) → fail-closed: red blocks close.
    return { key: 'recon', status: 'red', label: 'Reconciliation', real: true };
  }
}

// Registry light (call site 5): red while we hold any asset whose scale we do not know.
// key MUST be 'registry' — the frontend's dispatchTarget() routes on it. Orthogonal to the recon
// light: a period with zero material breaks can still be red here, because "no material break" is
// itself a claim computed against a scale an unregistered asset does not have.
function registryLight(db: Db, entityId: string, periodId: string): Light {
  try {
    const blocking = unregisteredAssetBlockers(db, entityId, periodId).length;
    return { key: 'registry', status: blocking === 0 ? 'green' : 'red', label: 'Asset registry', real: true };
  } catch {
    // Same collectBreaks path reconLight guards: a wallet-less event throws. Fail-closed → red.
    return { key: 'registry', status: 'red', label: 'Asset registry', real: true };
  }
}

// Completeness light (Task 5, spec §14 step 6, ruling 6): real化 — consumes buildRollForward's
// ASU 2023-08 roll-forward identities instead of the old "any events ingested, none stuck"
// presence-only mock. This is a BLOCKING gate change: a GAAP FV-basis period whose roll-forward
// doesn't tie (identity① per-asset or identity② vs. the TB DigitalAssets ledger) now reds and
// blocks /period/lock, where the old mock would have shown green.
//   - IFRS (or any entity where the roll-forward is notApplicable) → green, real:true, PLUS a
//     `note` explaining why (ruling 6: N/A must be auditable, not a silent/indistinguishable
//     green — an auditor must be able to tell "checked, doesn't apply" from "not checked").
//   - US_GAAP → identitiesOk drives green/red.
// Fail-closed like recon/registry/revaluation/je: buildRollForward can throw (unknown
// periodId — requirePeriod throws, same convention Task 4 established for jeLight) → red, never
// a 500 out of the whole cockpit.
// Single source of truth (Rule 7) for the 'completeness' light's green/red predicate, mirroring
// computeJeGreen: notApplicable (IFRS / no ASU track) → green (N/A is still "checked"), else
// identitiesOk drives it; fail-closed (buildRollForward throws on an unknown periodId) → red.
// driftedLights re-checks completeness against the EXACT predicate that made
// the frozen snapshot green — a period can only ever drift against what actually locked green.
function computeCompletenessGreen(db: Db, entityId: string, periodId: string): boolean {
  try {
    const rf = buildRollForward(db, entityId, periodId);
    return rf.notApplicable ? true : rf.identitiesOk;
  } catch {
    return false;
  }
}

const COMPLETENESS_LABEL = 'Completeness (ASU 2023-08 roll-forward)';

function completenessLight(db: Db, entityId: string, periodId: string): Light {
  try {
    const rf = buildRollForward(db, entityId, periodId);
    if (rf.notApplicable) {
      return {
        key: 'completeness', status: 'green', label: COMPLETENESS_LABEL, real: true,
        note: 'N/A — ASU 2023-08 roll-forward does not apply under IFRS',
      };
    }
    return { key: 'completeness', status: rf.identitiesOk ? 'green' : 'red', label: COMPLETENESS_LABEL, real: true };
  } catch {
    return { key: 'completeness', status: 'red', label: COMPLETENESS_LABEL, real: true };
  }
}

const MOCK = (key: string, label: string): Light => ({ key, status: 'mock', label, real: false });

// Revaluation light (Task 7, spec D12/D13): blocking-fact authority is the revaluation run
// itself (dual fingerprints) — this light is a projection, never re-derives its own notion of
// "current". Reuses loadRevaluationContext verbatim (same consumed-price-set / lot-set-hash
// computation orchestrate.ts uses for the run) so the light can never drift from what a run
// would actually persist.
//   - nothing held at the month's end → green with the note 'No holdings': there is nothing to value.
//   - no run yet, OR the current position has a blocking PRICE_MISSING (unpriced/unregistered
//     held coin) → red.
//   - a run exists but its priceSetHash/lotSetHash/policySetVersion no longer match the
//     current position/prices/policy → stale (same predicate executeRun uses for the
//     REVAL_ALREADY_CURRENT replay gate, inverted).
//   - otherwise → green.
// Wrapped fail-closed like reconLight/registryLight: an unknown periodId (requirePeriod throws)
// or any other unexpected error must red the light, never 500 the whole cockpit.
function revaluationLight(db: Db, entityId: string, periodId: string): Light {
  try {
    const ctx = loadRevaluationContext(db, entityId, periodId);
    if (ctx.lots.length === 0) {
      return { key: 'revaluation', status: 'green', label: 'Revaluation', real: true, note: 'No holdings' };
    }
    if (ctx.latest === null || ctx.priceMissing.length > 0) {
      return { key: 'revaluation', status: 'red', label: 'Revaluation', real: true };
    }
    const current = ctx.latest.priceSetHash === ctx.priceSetHash
      && ctx.latest.lotSetHash === ctx.lotSetHash
      && ctx.latest.policySetVersion === ctx.doc.policySetVersion;
    return { key: 'revaluation', status: current ? 'green' : 'stale', label: 'Revaluation', real: true };
  } catch {
    return { key: 'revaluation', status: 'red', label: 'Revaluation', real: true };
  }
}

// What is checked again after the lock: whether the month's own books are still the ones that were signed off. Each entry
// is the very predicate that made its light green, so a month can only drift against that.
export type DriftLight = 'je' | 'completeness';
const DRIFT_CHECKS: Array<{ light: DriftLight; recompute: (db: Db, e: string, p: string) => boolean }> = [
  { light: 'je', recompute: computeJeGreen },
  { light: 'completeness', recompute: computeCompletenessGreen },
];

export interface DriftDimension { light: DriftLight; frozenStatus: string; recomputedGreen: boolean }

/** The lights recorded at the lock that the month's books no longer support. A light that was not recorded is skipped. */
export function driftedLights(db: Db, entityId: string, periodId: string, frozen: Array<{ key: string; status: string }>): DriftDimension[] {
  return DRIFT_CHECKS.flatMap(({ light, recompute }) => {
    const was = frozen.find((l) => l.key === light);
    if (!was) return [];
    const recomputedGreen = recompute(db, entityId, periodId);
    return (was.status === 'green') === recomputedGreen ? [] : [{ light, frozenStatus: was.status, recomputedGreen }];
  });
}

// A locked month shows the lights it was locked with (design 1c §8). Most of them read what the whole company holds now, so
// the next month's first posting would turn them 'stale', and selling everything would say this month held nothing.
function lockedLights(db: Db, entityId: string, periodId: string, lightsSnapshot: string): Light[] {
  const frozen = JSON.parse(lightsSnapshot) as Light[];
  const broken = new Set<string>(driftedLights(db, entityId, periodId, frozen).filter((d) => !d.recomputedGreen).map((d) => d.light));
  return frozen.map((l) => (broken.has(l.key) ? { ...l, status: 'red', note: 'Changed since the lock' } : l));
}

export function buildCockpit(db: Db, entityId: string, periodId: string, lowConf: number): CockpitView {
  const lock = getPeriodLock(db, entityId, periodId);
  const lights: Light[] = lock.status === 'LOCKED' && lock.lightsSnapshot ? lockedLights(db, entityId, periodId, lock.lightsSnapshot) : [
    classificationLight(db, entityId, periodId, lowConf),
    jeLight(db, entityId, periodId),
    reconLight(db, entityId, periodId),
    registryLight(db, entityId, periodId),
    completenessLight(db, entityId, periodId),
    revaluationLight(db, entityId, periodId),
    MOCK('export', 'ERP export'),
  ];
  const anchored = isAnchoredMonth(db, entityId, periodId);
  const pendingReview = hasPendingReviewSnapshotForPeriod(db, entityId, periodId);
  // staleAnchor: deterministic STALE_ANCHOR derivation (root-compare) — recompute the current
  //   period's merkle root and compare to the latest ANCHORED snapshot's root. Replaces a
  //   coarse reopen-count proxy, which went dark after re-lock even while the anchor was still
  //   stale (Rule 7: one source of truth).
  const anchorStaleness = deriveAnchorStaleness(db, entityId, periodId);
  const staleAnchor = anchorStaleness?.stale ?? false;
  const closeable = lights.filter((l) => l.status !== 'mock').every((l) => l.status === 'green');
  return {
    lights, status: lock.status, anchored, pendingReview, staleAnchor, anchorStaleness, closeable,
    reopenCount: lock.reopenCount, restatementReason: lock.restatementReason, reasonCode: lock.reasonCode,
  };
}
