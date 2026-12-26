// Task 6: audit meta for read-only report endpoints (trial-balance / roll-forward), plus
// LOCKED-period drift detection against the frozen cockpit lights_snapshot (spec ruling 4).
//
// Why this exists as its own module rather than inline in routes.ts: the drift check parses
// a JSON blob written by a DIFFERENT subsystem (periodLock/cockpit.ts's Light[] snapshot) —
// keeping the parsing/comparison logic here, with its own types, means a future change to the
// snapshot shape only needs updating in one place, not wherever a report route happens to call it.
import type { Db } from '../store/db.js';
import { policyForPeriod } from '../store/policyStore.js';
import { getPeriodLock } from '../periodLock/store.js';
import { driftedLights, type DriftDimension } from '../periodLock/cockpit.js';
import { listPeriodRows } from '../period/store.js';

export interface ReportMeta {
  accountingStandard: string;
  policySetVersion: string;
  periodStatus: string;
  generatedAt: string;
}

// Fix 2 (dual-review external round): drift is now MULTI-DIMENSIONAL. The frozen lights_snapshot
// pins BOTH the 'je' and 'completeness' evidence a controller signed off on; a post-lock raw edit
// can break either independently (e.g. a raw lot_valuation INSERT breaks the roll-forward's
// per-coin GL tie → completeness only, while the je tie-out still holds). Each drifting light
// contributes one dimension; a null drift means every checked dimension still agrees.
export interface LockedDrift {
  code: 'LIGHTS_SNAPSHOT_DRIFT';
  dimensions: DriftDimension[];
}

// For a range of months: `periodId` is its last one, whose state is what closing shows.
export function buildReportMeta(db: Db, entityId: string, periodId: string): ReportMeta {
  const { doc } = policyForPeriod(db, entityId, periodId);
  const lock = getPeriodLock(db, entityId, periodId);
  return {
    accountingStandard: doc.accountingStandard,
    policySetVersion: doc.policySetVersion,
    periodStatus: lock.status,
    generatedAt: new Date().toISOString(),
  };
}

// Spec ruling 4 (fail-loud): once a period is LOCKED/FROZEN, its cockpit lights_snapshot is the
// frozen evidence a controller signed off on. If the current *recomputed* 'je' light disagrees
// with the frozen snapshot's 'je' status, the ledger changed after the sign-off (e.g. a raw
// INSERT/UPDATE into journal_entries post-lock) — that must surface as a fail-loud drift object,
// never silently re-derive a "new truth" that contradicts the frozen one.
// Which lights are compared, and by which predicate, is cockpit.ts's driftedLights: the cockpit of a locked month asks it too.
export function lockedDrift(db: Db, entityId: string, periodId: string): LockedDrift | null {
  const lock = getPeriodLock(db, entityId, periodId);
  // periodLock/state.ts's PeriodStatus is currently 'OPEN' | 'LOCKED' only (no separate FROZEN
  // state exists yet in this codebase) — drift only matters once a period is locked at all.
  if (lock.status !== 'LOCKED') return null;
  if (!lock.lightsSnapshot) return null;
  const lights = JSON.parse(lock.lightsSnapshot) as Array<{ key: string; status: string }>;
  const dimensions = driftedLights(db, entityId, periodId, lights);
  if (dimensions.length === 0) return null;
  return { code: 'LIGHTS_SNAPSHOT_DRIFT', dimensions };
}

/** The same for a report over several months: whatever drifted in any of them, each light once. */
export function rangeDrift(db: Db, entityId: string, from: string, to: string): LockedDrift | null {
  const drifted = new Map<string, DriftDimension>();
  for (const { periodId } of listPeriodRows(db, entityId)) {
    if (periodId < from || periodId > to) continue;
    for (const d of lockedDrift(db, entityId, periodId)?.dimensions ?? []) drifted.set(d.light, d);
  }
  return drifted.size === 0 ? null : { code: 'LIGHTS_SNAPSHOT_DRIFT', dimensions: [...drifted.values()] };
}
