// Task 5 (period-end revaluation persistence, spec §5): revaluation_run + lot_valuation
// stores. Task 6 (run orchestration) and Task 10 (disposal release) import this module's
// exports verbatim — signatures here are a cross-task contract, not free to reshape.
//
// GUARDRAIL: nothing under src/ai/ may import this module (same rule as journalStore /
// lotMovementStore).
import { createHash } from 'node:crypto';
import type { Db } from './db.js';
import { takenShare, type PositionLot, type ValuationBasis, type ValuationState } from '../deps/rulesEngine.js';

export interface RevaluationRunRow {
  id: string; entityId: string; periodId: string; seq: number;
  priceSetHash: string; lotSetHash: string; policySetVersion: string; accountingStandard: string;
  reversalOfRunId: string | null; createdAt: string;
}

export interface LotValuationRow {
  id: string; entityId: string; lotId: string; periodId: string; runId: string;
  seq: number; basis: string; qtyMinor: string; priorCarryingMinor: string; currentValueMinor: string;
  deltaMinor: string; pnlDeltaMinor: string | null;
  pricePointId: string | null; jeId: string | null; reason: string;
  policySetVersion: string; supersededBy: string | null; createdAt: string;
}

// D6: only these reasons may ever land in lot_valuation. Anything else is corruption
// (a hand-crafted row, a bug elsewhere) — fold must fail loud rather than silently fold it in.
// NOTE: DISPOSAL_RELEASE is deliberately wider than rules-engine's LotValuationDraft.reason
// union — the engine never emits it; Task 10 (disposal carry-out) writes it directly via
// insertValuation. Its delta (the opposite sign of what it releases) folds into cumulativeDelta like any other row.
// TRANSFER_IN (design 1c-B2 §5.3) is written the same way, for the lot a move between own wallets brings units to: the
// release of the source lot with the opposite sign, on the units the lot holds after the arrival.
const VALID_REASONS = new Set(['REVALUE', 'IMPAIR', 'REVERSE', 'OPENING_FV', 'DISPOSAL_RELEASE', 'TRANSFER_IN']);

// A lot's rows, oldest valuation first: by the month of the run, then its seq (run seqs restart every month), and what a
// disposal released or a move brought in after what that run valued, in the order written (rowid: within one millisecond).
// Either belongs to the run whose valuation it takes a share of, whatever month it is made in.
const LOT_VALUATIONS = `SELECT lv.* FROM lot_valuation lv LEFT JOIN revaluation_run r ON r.id = lv.run_id`;
const OLDEST_FIRST = `r.period_id, r.seq, lv.seq, lv.reason IN ('DISPOSAL_RELEASE', 'TRANSFER_IN'), lv.created_at, lv.rowid`;

export class RevaluationDataError extends Error {
  code: 'VALUATION_CORRUPT' = 'VALUATION_CORRUPT';
  constructor(message: string) {
    super(message);
    this.name = 'RevaluationDataError';
  }
}

function shortHash(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 8);
}

export function insertRun(db: Db, r: Omit<RevaluationRunRow, 'id' | 'seq' | 'createdAt'>): RevaluationRunRow {
  // Monotonic per (entity, period): COUNT+1 inside this call. better-sqlite3 is synchronous
  // (no interleaving within a process) so this mirrors the same COUNT+1-then-INSERT pattern
  // pricePointStore uses for its ids — no separate sequence table needed (SUI S2).
  const countRow = db.prepare(
    'SELECT COUNT(*) AS n FROM revaluation_run WHERE entity_id = ? AND period_id = ?',
  ).get(r.entityId, r.periodId) as { n: number };
  const seq = countRow.n + 1;
  const id = `rv-${r.entityId}-${shortHash(r.periodId)}-${seq}`;
  const createdAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO revaluation_run
       (id, entity_id, period_id, seq, price_set_hash, lot_set_hash, policy_set_version, accounting_standard, reversal_of_run_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, r.entityId, r.periodId, seq, r.priceSetHash, r.lotSetHash, r.policySetVersion, r.accountingStandard, r.reversalOfRunId, createdAt);
  return { ...r, id, seq, createdAt };
}

export function latestRun(db: Db, entityId: string, periodId: string): RevaluationRunRow | null {
  const row = db.prepare(
    'SELECT * FROM revaluation_run WHERE entity_id = ? AND period_id = ? ORDER BY seq DESC LIMIT 1',
  ).get(entityId, periodId) as Record<string, unknown> | undefined;
  return row ? fromRunRow(row) : null;
}

// `idSuffix` (optional, additive): Task 6's per-run REVALUE/IMPAIR/REVERSE/OPENING_FV rows
// are naturally unique per (entity, lot, run, seq, reason) — at most one row per lot per
// reason per run. Task 10's DISPOSAL_RELEASE rows are NOT run-scoped that way: two separate
// disposal events consuming the SAME lot while it's still under the SAME latest run/seq (no
// intervening revaluation) would otherwise collide on the exact same id and the second
// INSERT would throw a raw UNIQUE-constraint error instead of failing loud with context.
// Pass the disposing event's own id as idSuffix to disambiguate; omitted, id generation is
// BYTE-IDENTICAL to before this parameter existed (Task 6 call sites untouched).
export function insertValuation(
  db: Db,
  // pnlDeltaMinor is optional (defaults to NULL): only the DISPOSAL_RELEASE and TRANSFER_IN writers set
  // it; every run-scoped reason leaves it NULL and pre-existing call sites stay source-compatible.
  r: Omit<LotValuationRow, 'id' | 'createdAt' | 'pnlDeltaMinor'> & { pnlDeltaMinor?: string | null },
  idSuffix?: string,
): LotValuationRow {
  const id = `lv-${r.entityId}-${shortHash(r.lotId)}-${r.runId}-${r.seq}-${r.reason}${idSuffix ? `-${idSuffix}` : ''}`;
  const createdAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO lot_valuation
       (id, entity_id, lot_id, period_id, run_id, seq, basis, qty_minor, prior_carrying_minor,
        current_value_minor, delta_minor, pnl_delta_minor, price_point_id, je_id, reason, policy_set_version, superseded_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, r.entityId, r.lotId, r.periodId, r.runId, r.seq, r.basis, r.qtyMinor, r.priorCarryingMinor,
    r.currentValueMinor, r.deltaMinor, r.pnlDeltaMinor ?? null, r.pricePointId, r.jeId, r.reason, r.policySetVersion, r.supersededBy, createdAt);
  return { ...r, pnlDeltaMinor: r.pnlDeltaMinor ?? null, id, createdAt };
}

// Task 10 (disposal release, spec §4.5): a DISPOSAL_RELEASE row is written OUTSIDE any
// revaluation run (during run-rules disposal posting), so it has no run of its own — it must
// borrow (run_id, seq, basis) from the lot's own latest unsuperseded valuation row, both so
// foldValuationStates' run_id FK-existence check (line ~137) passes trivially (the run already
// exists) and so the released delta is folded under the SAME basis the lot was revalued under
// (CPA B2 mixed-basis guard). Returns null for a lot that was never revalued — callers must
// skip writing a release row in that case (nothing to release).
export function latestValuationForLot(db: Db, entityId: string, lotId: string): LotValuationRow | null {
  return liveValuationsOfLot(db, entityId, lotId).at(-1) ?? null;
}

export function liveValuationsOfLot(db: Db, entityId: string, lotId: string): LotValuationRow[] {
  return (db.prepare(
    `${LOT_VALUATIONS} WHERE lv.entity_id = ? AND lv.lot_id = ? AND lv.superseded_by IS NULL ORDER BY ${OLDEST_FIRST}`,
  ).all(entityId, lotId) as Record<string, unknown>[]).map(fromValuationRow);
}

/**
 * Cost tracks (design 1c §8.1): units leaving a lot take their share of its write-down, and of the quantity it was
 * measured on, with them. The share is the engine's (`takenShare`), so it equals what the disposal's entry derecognized.
 * A move between own wallets derecognizes nothing: the shares, returned here, go on to the receiving lot (arriveImpairment).
 *
 * It is recorded apart for the month's own latest run and for everything before it. Running the month again replaces
 * that run: its write-down and the part of it released here go together, and what earlier months wrote down stays. The
 * earlier share is rounded and the run's own takes the rest, so neither can end up releasing more than it holds.
 */
export function releaseImpairment(db: Db, r: {
  entityId: string; lotId: string; periodId: string; eventId: string;
  takeQtyMinor: string; fromQtyMinor: string; jeId: string | null; policySetVersion: string;
}): { earlierMinor: string; ownMinor: string } {
  const current = latestRun(db, r.entityId, r.periodId)?.id;
  const rows = liveValuationsOfLot(db, r.entityId, r.lotId);
  const own = rows.filter((v) => v.runId === current);
  const earlier = rows.filter((v) => v.runId !== current);
  const heldBy = (vs: LotValuationRow[]): bigint => -vs.reduce((s, v) => s + BigInt(v.deltaMinor), 0n);
  const share = (amount: bigint): bigint => BigInt(takenShare(amount.toString(), r.takeQtyMinor, r.fromQtyMinor));
  if (heldBy(own) === 0n && heldBy(earlier) === 0n) return { earlierMinor: '0', ownMinor: '0' }; // no write-down to share out
  const takenEarlier = share(heldBy(earlier));
  const takenOwn = share(heldBy(rows)) - takenEarlier;
  for (const [vs, taken] of [[earlier, takenEarlier], [own, takenOwn]] as const) {
    const last = vs.at(-1);
    if (!last) continue;
    const run = db.prepare('SELECT seq FROM revaluation_run WHERE id = ?').get(last.runId) as { seq: number };
    insertValuation(db, {
      entityId: r.entityId, lotId: r.lotId, periodId: r.periodId, runId: last.runId, seq: run.seq, basis: last.basis,
      qtyMinor: r.takeQtyMinor, priorCarryingMinor: (-taken).toString(), currentValueMinor: '0', deltaMinor: taken.toString(),
      pnlDeltaMinor: '0', pricePointId: null, jeId: r.jeId, reason: 'DISPOSAL_RELEASE',
      policySetVersion: r.policySetVersion, supersededBy: null,
    }, r.eventId);
  }
  return { earlierMinor: takenEarlier.toString(), ownMinor: takenOwn.toString() };
}

/**
 * Cost tracks (design 1c-B2 §5.3): the write-down that units moved between own wallets bring to `lotId`, as released by
 * `fromLotId` (releaseImpairment), kept in the same two groups. A row also says on how many units the lot is measured from
 * now on, so a group in which the lot has rows of its own gets one even when it brings nothing: the lot's own rows still
 * speak for the units before the arrival, and either group must be right by itself once a rerun replaces the month's own.
 *
 * The earlier share goes under the newest earlier run of the two lots. Under an older one, the receiving lot's own row of
 * a later month would be read after it and put the units back to what they were.
 */
export function arriveImpairment(db: Db, r: {
  entityId: string; lotId: string; fromLotId: string; periodId: string; eventId: string;
  qtyAfterMinor: string; earlierMinor: string; ownMinor: string; jeId: string | null; policySetVersion: string;
}): void {
  const current = latestRun(db, r.entityId, r.periodId)?.id;
  const rows = (db.prepare(
    `${LOT_VALUATIONS} WHERE lv.entity_id = ? AND lv.lot_id IN (?, ?) AND lv.superseded_by IS NULL ORDER BY ${OLDEST_FIRST}`,
  ).all(r.entityId, r.lotId, r.fromLotId) as Record<string, unknown>[]).map(fromValuationRow);
  const own = rows.filter((v) => v.runId === current);
  const earlier = rows.filter((v) => v.runId !== current);
  for (const [vs, share] of [[earlier, BigInt(r.earlierMinor)], [own, BigInt(r.ownMinor)]] as const) {
    if (share === 0n && !vs.some((v) => v.lotId === r.lotId)) continue;
    const last = vs.at(-1);
    if (!last) throw new Error(`arriveImpairment: a share of ${share} came from ${r.fromLotId}, which has no valuation row it could come from`);
    const run = db.prepare('SELECT seq FROM revaluation_run WHERE id = ?').get(last.runId) as { seq: number };
    insertValuation(db, {
      entityId: r.entityId, lotId: r.lotId, periodId: r.periodId, runId: last.runId, seq: run.seq, basis: last.basis,
      qtyMinor: r.qtyAfterMinor, priorCarryingMinor: '0', currentValueMinor: (-share).toString(), deltaMinor: (-share).toString(),
      pnlDeltaMinor: '0', pricePointId: null, jeId: r.jeId, reason: 'TRANSFER_IN',
      policySetVersion: r.policySetVersion, supersededBy: null,
    }, r.eventId);
  }
}

// External review (should-fix, basis-lock; generalized after round-1 dual-review): coin type
// -> current live (unsuperseded) lot_valuation basis, restricted to the two GAAP bases
// (GAAP_FV, GAAP_COST) — an IFRS_COST-live coin has never been through a GAAP election and
// imposes no restriction. PATCH /policy/policy-set uses this to block accountingStandard /
// asu202308Applies changes that would revert an already-GAAP-elected coin's basis in a way
// foldValuationStates' mixed-basis guard (CPA B2) can't tolerate: it throws
// RevaluationDataError on ANY basis mismatch between a persisted lot_valuation row and the
// expectedBasis the next run-rules event computes — not just GAAP_FV mismatches — so a live
// GAAP_COST coin reverting straight to IFRS_COST (accountingStandard flipped back to IFRS,
// no asu202308Applies change at all) hits the exact same mislabeled-500 crash class as the
// GAAP_FV case. Round-1 external review flagged the GAAP_FV-only version of this helper as
// leaving that gap open.
// Says nothing about the FORWARD direction — GAAP_COST -> GAAP_FV, and IFRS_COST ->
// GAAP_{FV,COST}: within one month the next run replaces the old rows (orchestrate.ts
// transitionMode); rows that outlast it are carriedCoinBasis' business. Only "coin already
// has a live GAAP_* row" x "proposed basis is not GAAP_FV, and if the live basis was
// GAAP_COST the proposed basis is also not GAAP_COST" counts as a revert; see the two-arm
// check at the PATCH call site.
export function activeGaapCoinBasis(db: Db, entityId: string): Map<string, 'GAAP_FV' | 'GAAP_COST'> {
  const rows = db.prepare(
    `SELECT DISTINCT lm.coin_type AS coinType, lv.basis AS basis
     FROM lot_valuation lv
     JOIN lot_movement lm ON lm.entity_id = lv.entity_id AND lm.lot_id = lv.lot_id
     WHERE lv.entity_id = ? AND lv.superseded_by IS NULL AND lv.basis IN ('GAAP_FV', 'GAAP_COST')`,
  ).all(entityId) as Array<{ coinType: string; basis: 'GAAP_FV' | 'GAAP_COST' }>;
  // A coin can only have ONE live basis at a time (foldValuationStates would already have
  // thrown a mixed-basis error on a prior run if it didn't) — Map keyed by coinType is safe,
  // last-write-wins is never actually exercised.
  return new Map(rows.map((r) => [r.coinType, r.basis]));
}

/**
 * The bases that units still held will go on being read under after the next revaluation (design 1c §8.1): the live rows of
 * every lot with units left, except those of `replacedRunId` — the active month's latest run, which the next one
 * supersedes. A change to any other basis would leave them unreadable (foldValuationStates, CPA B2).
 */
export function carriedCoinBasis(
  db: Db, entityId: string, held: PositionLot[], replacedRunId: string | null,
): Array<{ coinType: string; basis: string }> {
  const coinOf = new Map(held.map((l) => [l.lotId, l.coinType]));
  const rows = db.prepare(
    `SELECT DISTINCT lot_id AS lotId, basis FROM lot_valuation
     WHERE entity_id = ? AND superseded_by IS NULL AND (run_id IS NOT ? OR seq = 0)`,
  ).all(entityId, replacedRunId) as Array<{ lotId: string; basis: string }>;
  return rows.flatMap(({ lotId, basis }) => {
    const coinType = coinOf.get(lotId);
    return coinType === undefined ? [] : [{ coinType, basis }];
  });
}

/**
 * After a change of standard, the active month's latest run is still on the old basis until it is run again: a lot it
 * valued cannot be read before that. Rows of any other run are not replaced by running again, so they are left to
 * foldValuationStates, which reports them as corrupt.
 */
export function awaitsRerun(db: Db, entityId: string, periodId: string, lotIds: string[], basis: ValuationBasis): boolean {
  const current = latestRun(db, entityId, periodId)?.id;
  return lotIds.some((lotId) => {
    const other = liveValuationsOfLot(db, entityId, lotId).filter((v) => v.basis !== basis);
    return other.length > 0 && other.every((v) => v.runId === current && v.seq > 0);
  });
}

// D6: seq=0 (opening/transition) rows are permanent — a later run recomputing the same lot
// supersedes only its own >=1 run-seq predecessors, never the opening row. The WHERE seq > 0
// guard is the entire enforcement of that invariant; removing it would let a routine
// re-valuation run silently erase the ASU-2023-08 opening baseline.
// On the cost tracks the run's write-down goes together with the part of it that disposals released (releaseImpairment).
// GAAP_FV: `soldOut` are the lots of the run with no units left. The rerun neither reverses nor books anything for them
// (their value went into the disposal's entry), so their rows stay live next to the release that closes them: the pair is
// what keeps such a lot at zero, and what the roll-forward shows as the month's gain or loss on the units before the sale.
// What a move brought in (TRANSFER_IN) stays like the release it mirrors: the next revaluation starts from both.
export function supersedeValuationsOfRun(db: Db, runId: string, byRunId: string, soldOut: string[]): number {
  const result = db.prepare(
    `UPDATE lot_valuation SET superseded_by = ? WHERE run_id = ? AND seq > 0 AND (basis != 'GAAP_FV'
       OR (reason NOT IN ('DISPOSAL_RELEASE', 'TRANSFER_IN') AND lot_id NOT IN (SELECT value FROM json_each(?))))`,
  ).run(byRunId, runId, JSON.stringify(soldOut));
  return result.changes;
}

// Task 13 (rerun reversal decision, lot-level): the DISTINCT lotIds a run booked a PERIOD
// valuation row for (REVALUE/IMPAIR/REVERSE, seq>0). Excludes seq-0 OPENING_FV (permanent,
// never reversed — reval-open JEs are not reversed) and DISPOSAL_RELEASE (a borrowed-run
// historical fact, not a valuation this run produced). The rerun reversal decision stays
// per-coin, but is DRIVEN by these lotIds: a coin's old reval JE is reversed iff at least one
// of ITS old-run-valued lots still survives in the current fold. A coin whose old-run lots
// were all disposed (even if the coin is re-acquired as a fresh lot) must be skipped — the
// fresh lot carries no old reval, and the disposed lots' gains were already realized.
// Cost tracks: a lot holding a share of the run that a move brought in by the end of month `through` counts as well. Not on
// GAAP_FV: there the lot the run valued is reversed in full, and what was released and brought in stays.
export function valuedLotIdsOfRun(db: Db, entityId: string, runId: string, through: string): string[] {
  return (db.prepare(
    `SELECT DISTINCT lot_id FROM lot_valuation
     WHERE entity_id = ? AND run_id = ? AND seq > 0 AND (reason IN ('REVALUE', 'IMPAIR', 'REVERSE')
       OR (reason = 'TRANSFER_IN' AND basis != 'GAAP_FV' AND period_id <= ?))`,
  ).all(entityId, runId, through) as Array<{ lot_id: string }>).map((r) => r.lot_id);
}

// Task 13 (rerun reversal AMOUNT, per-lot): the PERIOD valuation rows a run booked, one
// per lot. Same domain as valuedLotIdsOfRun (seq>0, REVALUE/IMPAIR/REVERSE — excludes
// seq-0 OPENING_FV and the borrowed DISPOSAL_RELEASE row), but returns per-lot delta + reason +
// price ref so the reversal amount can be rebuilt from ONLY the surviving lots' shares rather
// than swapping the old run's coin-aggregate JE (which over-reverses a lot disposed since — its
// delta was already reclassified to realized). run_id-scoped, so it is order-independent w.r.t.
// supersedeValuationsOfRun (the reversal is computed before supersede, but either order reads the
// same rows).
// GAAP_FV: the rows as they were booked. Cost tracks: what the lot holds of this run by the end of month `through` — its own
// row, what moves brought in and less what units leaving took with them, which is not its to reverse. The three are netted
// before the reason is told from the sign: a release takes its share of what arrived too, and may be more than the lot's own.
export interface PeriodValuationRow { lotId: string; reason: string; deltaMinor: string; pricePointId: string | null }
export function periodValuationRowsOfRun(db: Db, entityId: string, runId: string, through: string): PeriodValuationRow[] {
  const rows: PeriodValuationRow[] = [];
  const held = new Map<string, { delta: bigint; pricePointId: string | null }>(); // cost tracks, by lot
  const add = (lotId: string, deltaMinor: string, pricePointId: string | null): void => {
    const cur = held.get(lotId) ?? { delta: 0n, pricePointId: null };
    held.set(lotId, { delta: cur.delta + BigInt(deltaMinor), pricePointId: cur.pricePointId ?? pricePointId });
  };
  for (const r of db.prepare(
    `SELECT lot_id, basis, reason, delta_minor, price_point_id FROM lot_valuation
     WHERE entity_id = ? AND run_id = ? AND seq > 0 AND reason IN ('REVALUE', 'IMPAIR', 'REVERSE')`,
  ).all(entityId, runId) as Array<{ lot_id: string; basis: string; reason: string; delta_minor: string; price_point_id: string | null }>) {
    if (r.basis === 'GAAP_FV') rows.push({ lotId: r.lot_id, reason: r.reason, deltaMinor: r.delta_minor, pricePointId: r.price_point_id });
    else add(r.lot_id, r.delta_minor, r.price_point_id);
  }
  for (const r of db.prepare(
    `SELECT lot_id, delta_minor FROM lot_valuation
     WHERE entity_id = ? AND run_id = ? AND reason IN ('DISPOSAL_RELEASE', 'TRANSFER_IN') AND basis != 'GAAP_FV' AND period_id <= ?`,
  ).all(entityId, runId, through) as Array<{ lot_id: string; delta_minor: string }>) add(r.lot_id, r.delta_minor, null);
  for (const [lotId, { delta, pricePointId }] of held) {
    if (delta !== 0n) rows.push({ lotId, reason: delta < 0n ? 'IMPAIR' : 'REVERSE', deltaMinor: delta.toString(), pricePointId });
  }
  return rows;
}

/** The price a run valued a coin at, whether or not the lots it valued are still held. */
export function pricePointOfRun(db: Db, entityId: string, runId: string, coinType: string): string | null {
  const row = db.prepare(
    `SELECT lv.price_point_id AS id FROM lot_valuation lv
     JOIN lot_movement lm ON lm.entity_id = lv.entity_id AND lm.lot_id = lv.lot_id
     WHERE lv.entity_id = ? AND lv.run_id = ? AND lm.coin_type = ? AND lv.price_point_id IS NOT NULL LIMIT 1`,
  ).get(entityId, runId, coinType) as { id: string } | undefined;
  return row?.id ?? null;
}

// SUI S3-style input domain hash: same set in, same hash out, independent of read order.
export function lotSetHash(lots: PositionLot[]): string {
  const entries = lots.map((l) => `${l.lotId}:${l.remainingQtyMinor}`).sort();
  return createHash('sha256').update(entries.join('\n')).digest('hex');
}

// Fail-closed read-side fold: this is the sole path by which persisted lot_valuation rows
// become a ValuationState fed back into the rules-engine (Task 6). A dirty row — unknown
// basis, unknown reason, negative qty, an orphan run_id, or impairment reversed past zero —
// must never silently flow into a revaluation input; throw RevaluationDataError instead.
// With `through`, the state at the end of that month, by the cut-off the lots have (foldRemainingLots): the rows written in
// it or before. A release goes by the month of the disposal, not by that of the run it draws down.
export function foldValuationStates(
  db: Db, entityId: string, lotIds: string[], expectedBasis: ValuationBasis, through?: string,
): Record<string, ValuationState> {
  if (lotIds.length === 0) return {};
  const placeholders = lotIds.map(() => '?').join(',');
  const rows = db.prepare(
    `${LOT_VALUATIONS} WHERE lv.entity_id = ? AND lv.lot_id IN (${placeholders}) AND lv.superseded_by IS NULL
     ${through === undefined ? '' : 'AND lv.period_id <= ?'} ORDER BY lv.lot_id, ${OLDEST_FIRST}`,
  ).all(entityId, ...lotIds, ...(through === undefined ? [] : [through])) as Record<string, unknown>[];

  const acc = new Map<string, { delta: bigint; impairment: bigint; latestQty: bigint; hasOpeningSeq0: boolean }>();
  const verifiedRunIds = new Set<string>(); // avoid an N+1 SELECT per valuation row
  for (const raw of rows) {
    const row = fromValuationRow(raw);
    if (row.basis !== expectedBasis) {
      throw new RevaluationDataError(
        `foldValuationStates: lot_valuation row ${row.id} (lot ${row.lotId}) has basis '${row.basis}', `
        + `expected '${expectedBasis}' — mixed-basis read (CPA B2)`,
      );
    }
    if (!VALID_REASONS.has(row.reason)) {
      throw new RevaluationDataError(`foldValuationStates: lot_valuation row ${row.id} has unknown reason '${row.reason}'`);
    }
    let qty: bigint;
    let delta: bigint;
    try { qty = BigInt(row.qtyMinor); } catch {
      throw new RevaluationDataError(`foldValuationStates: lot_valuation row ${row.id} has non-integer qty_minor '${row.qtyMinor}'`);
    }
    if (qty < 0n) {
      throw new RevaluationDataError(`foldValuationStates: lot_valuation row ${row.id} has negative qty_minor '${row.qtyMinor}'`);
    }
    try { delta = BigInt(row.deltaMinor); } catch {
      throw new RevaluationDataError(`foldValuationStates: lot_valuation row ${row.id} has non-integer delta_minor '${row.deltaMinor}'`);
    }
    if (row.runId && !verifiedRunIds.has(row.runId)) {
      const runExists = db.prepare('SELECT 1 FROM revaluation_run WHERE id = ?').get(row.runId);
      if (!runExists) {
        throw new RevaluationDataError(`foldValuationStates: lot_valuation row ${row.id} references orphan run_id '${row.runId}'`);
      }
      verifiedRunIds.add(row.runId);
    }
    const cur = acc.get(row.lotId) ?? { delta: 0n, impairment: 0n, latestQty: 0n, hasOpeningSeq0: false };
    cur.delta += delta;
    if (row.reason === 'IMPAIR') cur.impairment += delta < 0n ? -delta : delta;
    if (row.reason === 'REVERSE') cur.impairment -= delta;
    // M1 (final-review): qtyAtLastValuationMinor is the denominator revalue.ts prorates
    // cumulative impairment over (attributedImpairment). A DISPOSAL_RELEASE row's qty is the
    // DISPOSED amount, never a fresh valuation snapshot, so it must not overwrite the base. On the
    // cost tracks it is taken off, together with the impairment it carried away: the two stay in
    // step. GAAP_FV has no use for the base and does not take it off.
    // A TRANSFER_IN row's qty is all the lot holds after the arrival, so it sets the base as a valuation does.
    if (row.reason !== 'DISPOSAL_RELEASE') cur.latestQty = qty; // oldest first → the newest one wins
    else if (row.basis !== 'GAAP_FV') { cur.impairment -= delta; cur.latestQty -= qty; }
    if (row.reason === 'TRANSFER_IN' && row.basis !== 'GAAP_FV') cur.impairment -= delta;
    if (row.seq === 0) cur.hasOpeningSeq0 = true;
    acc.set(row.lotId, cur);
  }

  const result: Record<string, ValuationState> = {};
  for (const [lotId, v] of acc) {
    if (v.impairment < 0n) {
      throw new RevaluationDataError(
        `foldValuationStates: lot ${lotId} has negative cumulative impairment (${v.impairment}) — REVERSE exceeded IMPAIR`,
      );
    }
    if (v.latestQty < 0n) {
      throw new RevaluationDataError(`foldValuationStates: lot ${lotId} released more units than it was valued on (${v.latestQty})`);
    }
    result[lotId] = {
      lotId,
      cumulativeDeltaMinor: v.delta.toString(),
      cumulativeImpairmentMinor: v.impairment.toString(),
      qtyAtLastValuationMinor: v.latestQty.toString(),
      hasOpeningSeq0: v.hasOpeningSeq0,
    };
  }
  return result;
}

// Task 10 (spec §4.5, CPA B1 — external-review fix): a lot's cumulative delta sums BOTH the
// period P&L-booked REVALUE delta AND the one-time ASU-transition (OPENING_FV) delta, which is
// booked straight to RetainedEarnings/equity and explicitly never touches P&L (§4.4
// "均不進當期P&L"). Reclassifying the WHOLE cumulative delta into UnrealizedGainCryptoPnL/
// DisposalGain on disposal (the original Task 10 draft) would corrupt UnrealizedGainCryptoPnL's
// balance and, for a disposal in a period AFTER the triggering reval, fabricate a current-period
// P&L swing for a gain that account never recognized.
//
// Returns per-lot P&L bucket (minor, signed) — the share of the lot's live cumulative delta that
// was recognized in P&L and not yet reclassified to realized. Computed as an EXACT sum:
//   Σ live REVALUE deltas  +  Σ live DISPOSAL_RELEASE and TRANSFER_IN pnl_delta_minor
// Each release row's pnl_delta_minor is written (routes.ts disposal loop) with the same
// trunc-division and the same inputs as the engine's UNREALIZED_*_RECLASS JE line, so this sum
// is identically the per-lot UnrealizedGain/Loss GL balance — no proration at read time.
//
// (The pre-C1 version prorated `rawPnl * cumulativeDelta / (rawPnl + rawOpening)`, assuming each
// release shrinks both buckets by the same qty ratio. A RERUN after a partial disposal breaks
// that: supersedeValuationsOfRun removes the old REVALUE rows the release was attributed
// against while the release row survives — the live components become {opening, NEW reval} but
// the release still embeds the OLD mix, and the ratio misattributes it by a PROPORTIONAL amount
// (test revaluation.splitAfterRerun.test.ts pins the 9000-vs-10000 case).)
//
// Legacy fallback: release rows written before pnl_delta_minor existed carry NULL — attribute
// each proportionally against the live raw sums (delta * rawPnl / (rawPnl + rawOpening)). This
// is best-effort, NOT byte-equivalent to the pre-fix proration (per-row truncation vs one
// truncation on the aggregate can differ by ±1 minor per legacy row; a rawTotal of exactly 0
// skips the release where the old code zeroed the whole bucket), and the exact-equals-GL
// invariant this function otherwise guarantees does NOT hold for such rows. Acceptable only
// because dev/demo DBs are reseeded; a production migration would have to backfill the column.
export function pnlBuckets(
  db: Db, entityId: string, lotIds: string[],
): Record<string, string> {
  if (lotIds.length === 0) return {};
  const placeholders = lotIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT lot_id, reason, delta_minor, pnl_delta_minor FROM lot_valuation
     WHERE entity_id = ? AND lot_id IN (${placeholders}) AND superseded_by IS NULL
       AND reason IN ('REVALUE', 'OPENING_FV', 'DISPOSAL_RELEASE', 'TRANSFER_IN')`,
  ).all(entityId, ...lotIds) as Array<{ lot_id: string; reason: string; delta_minor: string; pnl_delta_minor: string | null }>;
  const acc = new Map<string, { revalue: bigint; opening: bigint; releasePnl: bigint; legacyReleases: bigint[] }>();
  for (const r of rows) {
    const cur = acc.get(r.lot_id) ?? { revalue: 0n, opening: 0n, releasePnl: 0n, legacyReleases: [] };
    if (r.reason === 'REVALUE') cur.revalue += BigInt(r.delta_minor);
    else if (r.reason === 'OPENING_FV') cur.opening += BigInt(r.delta_minor); // at most one per lot (D6)
    else if (r.pnl_delta_minor !== null) cur.releasePnl += BigInt(r.pnl_delta_minor);
    else cur.legacyReleases.push(BigInt(r.delta_minor));
    acc.set(r.lot_id, cur);
  }
  const result: Record<string, string> = {};
  for (const [lotId, v] of acc) {
    // Legacy proration keeps the OLD numerator/denominator (live REVALUE vs REVALUE+OPENING raw
    // sums) — new-style release shares must not leak into the ratio.
    let pnl = v.revalue + v.releasePnl;
    const rawTotal = v.revalue + v.opening;
    for (const rel of v.legacyReleases) {
      if (rawTotal !== 0n) pnl += (rel * v.revalue) / rawTotal;
    }
    result[lotId] = pnl.toString();
  }
  return result;
}

function fromRunRow(r: Record<string, unknown>): RevaluationRunRow {
  return {
    id: r.id as string, entityId: r.entity_id as string, periodId: r.period_id as string,
    seq: r.seq as number, priceSetHash: r.price_set_hash as string, lotSetHash: r.lot_set_hash as string,
    policySetVersion: r.policy_set_version as string, accountingStandard: r.accounting_standard as string,
    reversalOfRunId: (r.reversal_of_run_id as string | null) ?? null, createdAt: r.created_at as string,
  };
}

function fromValuationRow(r: Record<string, unknown>): LotValuationRow {
  return {
    id: r.id as string, entityId: r.entity_id as string, lotId: r.lot_id as string,
    periodId: r.period_id as string, runId: r.run_id as string, seq: r.seq as number,
    basis: r.basis as string, qtyMinor: r.qty_minor as string, priorCarryingMinor: r.prior_carrying_minor as string,
    currentValueMinor: r.current_value_minor as string, deltaMinor: r.delta_minor as string,
    pnlDeltaMinor: (r.pnl_delta_minor as string | null) ?? null,
    pricePointId: (r.price_point_id as string | null) ?? null, jeId: (r.je_id as string | null) ?? null,
    reason: r.reason as string, policySetVersion: r.policy_set_version as string,
    supersededBy: (r.superseded_by as string | null) ?? null, createdAt: r.created_at as string,
  };
}
