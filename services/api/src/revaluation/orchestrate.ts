// Task 6: period-end revaluation orchestration (spec §6) — the shared core behind
// GET /entities/:id/revaluation/preview and POST /entities/:id/revaluation/run.
//
// Cross-task contracts honored here (do not "simplify" these away):
// - Basis dispatch is PER COIN (contract #1): IFRS → one IFRS_COST group; US_GAAP →
//   asu202308Applies[coin]===true → GAAP_FV, else GAAP_COST. One revalueLots call per group,
//   same keyBase.
// - transitionMode (contract #2): decided PER COIN by booksTransition — true in the coin's adoption
//   month, until its transition is booked. Never true again after that: the engine's `reval-open:`
//   key is constant per (entity, coin), so a second emission is refused by the ledger as corruption.
// - Draft seq overwrite (contract #3): engine seq>=1 drafts are placeholders; persist them
//   as THIS run's seq (per-lot seq monotonicity). seq-0 transition drafts keep 0.
// - All-or-nothing (contract #4): any held coin without a cut-off price OR without registry
//   decimals 400s the WHOLE run. Preview never 400s on this; it reports `priceMissing`.
// - Dual fingerprints (contract #5): run header records priceSetHash over EXACTLY the price
//   rows this run consumes (held coins only) + lotSetHash over the folded lots.
// - Replay gate (contract #6): latestRun with identical fingerprints AND identical policy
//   version → 409 REVAL_ALREADY_CURRENT.
// - Rerun (contract #7): reversal JE per old `reval:` JE (Dr/Cr swapped, key bound to the
//   OLD run id) → supersedeValuationsOfRun (seq>0 only; on GAAP_FV not for lots
//   sold out since) → new run, all in ONE transaction.
//   `reval-open:` JEs are NOT reversed: the pinned reversal key `reval-rev:${oldRunId}:
//   ${coinType}` would collide with the `reval:` reversal of the same coin, and the
//   cumulative-effect transition is permanent by the same D6 invariant that keeps seq-0
//   valuation rows unsuperseded.
// - FK anchor (contract #8): one system event row `evt-reval-${runId}` per run, in the same
//   transaction; every reval/reversal JE points at it and carries an EXPLICIT periodId
//   (a NULL periodId JE never enters the period merkle).
import type { Db } from '../store/db.js';
import { ApiError } from '../http/errors.js';
import { listPeriodRows, requirePeriod } from '../period/store.js';
import { assertActivePeriod } from '../period/active.js';
import {
  revalueLots, leafHash, lineageHash,
  type PositionLot, type PricePoint, type ValuationBasis, type JournalEntry, type RevalueOutput,
} from '../deps/rulesEngine.js';
import { latestPricesAt, priceSetHash, type PricePointRow } from '../store/pricePointStore.js';
import {
  insertRun, latestRun, insertValuation, supersedeValuationsOfRun, foldValuationStates, lotSetHash,
  valuedLotIdsOfRun, periodValuationRowsOfRun, pricePointOfRun,
  type RevaluationRunRow,
} from '../store/revaluationStore.js';
import type { JeLine } from '../deps/rulesEngine.js';
import { policyForPeriod, type PolicyDoc } from '../store/policyStore.js';
import { foldAllRemainingLots } from '../store/lotMovementStore.js';
import { insertJournalEntry, listJournal } from '../store/journalStore.js';
import { getAssetDecimals } from '../assets/registry.js';
import { canonicalCoinType } from '../assets/normalize.js';

export interface BasisGroup { basis: ValuationBasis; lots: PositionLot[] }

export interface RevaluationContext {
  entityId: string;
  periodId: string;
  asOf: string;
  lots: PositionLot[];                        // lots remaining at the month's end, entity-wide
  prices: PricePointRow[];                    // exactly the rows this run consumes (held+priced coins)
  enginePrices: PricePoint[];                 // same rows, mapped to the engine's PricePoint shape
  decimalsByCoin: Record<string, number>;
  priceMissing: string[];                     // held coins lacking a cut-off price OR registry decimals
  priceSetHash: string;
  lotSetHash: string;
  policyVersion: number;
  doc: PolicyDoc;
  groups: BasisGroup[];                       // per-coin basis dispatch (contract #1)
  latest: RevaluationRunRow | null;
}

// NOTE on shape vs the brief: `valuations` is deliberately NOT part of the context.
// foldValuationStates fails loud on mixed-basis rows (CPA B2), and after a policy switch the
// unsuperseded rows still carry the OLD basis until the rerun supersedes them — so the fold
// can only run INSIDE the run transaction, after supersedeValuationsOfRun. transitionMode is
// likewise decided in-transaction (whether a transition is booked is read from seq-0 rows, which supersede never changes).

// Exported for Task 10 (disposal release, spec §4.5): lotsForEvent needs the SAME per-coin
// basis dispatch a revaluation run used, so foldValuationStates' expectedBasis guard (CPA B2)
// reads the same rows a run wrote. Do not fork a second copy of this dispatch rule.
export function basisOf(doc: PolicyDoc, coinType: string): ValuationBasis {
  if (doc.accountingStandard === 'IFRS') return 'IFRS_COST';
  return doc.asu202308Applies[coinType] === true ? 'GAAP_FV' : 'GAAP_COST';
}

function dispatchGroups(doc: PolicyDoc, lots: PositionLot[]): BasisGroup[] {
  const byBasis = new Map<ValuationBasis, PositionLot[]>();
  for (const lot of lots) {
    const basis = basisOf(doc, lot.coinType);
    const arr = byBasis.get(basis);
    if (arr) arr.push(lot); else byBasis.set(basis, [lot]);
  }
  return [...byBasis.entries()].map(([basis, groupLots]) => ({ basis, lots: groupLots }));
}

/**
 * What a revaluation of the month is computed from, as it stood at the month's end: its lots, and the policy it was locked
 * with. Nothing is posted after the active month, so for that one it is all there is.
 */
export function loadRevaluationContext(db: Db, entityId: string, periodId: string): RevaluationContext {
  const { endDate: asOf } = requirePeriod(db, entityId, periodId);
  const { version: policyVersion, doc } = policyForPeriod(db, entityId, periodId);
  const lots = foldAllRemainingLots(db, entityId, periodId);
  const heldCoins = [...new Set(lots.map((l) => l.coinType))].sort();

  // Price rows persist the CANONICAL long-form coinType (the price route canonicalizes on
  // write); lot_movement keeps the coinType as the event carried it (possibly short form).
  // Match via canonicalization, but hand the engine the LOT's spelling — revalueLots joins
  // prices to lots by exact coinType equality.
  const priceByCanon = new Map(latestPricesAt(db, entityId, asOf).map((p) => [p.coinType, p]));
  const consumed: PricePointRow[] = [];
  const enginePrices: PricePoint[] = [];
  const decimalsByCoin: Record<string, number> = {};
  const priceMissing: string[] = [];
  for (const coin of heldCoins) {
    let canon: string;
    try {
      canon = canonicalCoinType(coin);
    } catch {
      priceMissing.push(coin); // unparseable coinType can never have a valid price — fail closed
      continue;
    }
    const px = priceByCanon.get(canon);
    const asset = getAssetDecimals(db, entityId, coin);
    // Registry gap = same fail-closed state as a missing price (contract #4): a value at an
    // unknown scale is a lie, never a default.
    if (!px || asset === null) { priceMissing.push(coin); continue; }
    consumed.push(px);
    enginePrices.push({ id: px.id, coinType: coin, priceCurrency: px.quoteCurrency, asOfDate: px.asOf, unitPriceMinor: px.priceMinor });
    decimalsByCoin[coin] = asset.decimals;
  }

  return {
    entityId, periodId, asOf, lots,
    prices: consumed,
    enginePrices,
    decimalsByCoin, priceMissing,
    priceSetHash: priceSetHash(consumed),
    lotSetHash: lotSetHash(lots),
    policyVersion, doc,
    groups: dispatchGroups(doc, lots),
    latest: latestRun(db, entityId, periodId),
  };
}

// The Dr/Cr-swapped reversal lines for ONE coin, rebuilt from the surviving lots' per-reason
// delta shares (NOT by swapping the old coin-aggregate JE). Mirrors revalueLots' account map
// exactly, then swaps every side:
//   - REVALUE (GAAP_FV, all P&L): net the surviving lots' signed deltas. Original net>0 was
//     Dr DigitalAssets / Cr UnrealizedGain → reversal Cr DA / Dr Gain; net<0 was Dr Loss / Cr DA
//     → reversal Cr Loss / Dr DA. A coin is single-basis, so REVALUE never coexists with the
//     impairment pairs below; net==0 emits nothing.
//   - IMPAIR (cost track): original Dr ImpairmentLoss / Cr DA → reversal Cr ImpairmentLoss / Dr DA.
//   - REVERSE (cost track): original Dr DA / Cr ImpairmentReversalGain → reversal Cr DA / Dr Gain.
// IMPAIR and REVERSE are DISTINCT account pairs and never net against each other (same as the
// engine's impairmentJe emitting both leg groups); each is aggregated on its own.
function reversalLinesForCoin(
  coinType: string, net: bigint, totalImpair: bigint, totalReverse: bigint, priceRef: string | null,
): JeLine[] {
  const mk = (account: string, side: 'DEBIT' | 'CREDIT', amt: bigint, leg: string): JeLine =>
    ({ account, side, amountMinor: amt.toString(), origCoinType: coinType, origQtyMinor: null, priceRef, fxRef: null, leg });
  const lines: JeLine[] = [];
  if (net > 0n) lines.push(mk('DigitalAssets', 'CREDIT', net, 'REVALUE'), mk('UnrealizedGainCryptoPnL', 'DEBIT', net, 'REVALUE'));
  else if (net < 0n) lines.push(mk('UnrealizedLossCryptoPnL', 'CREDIT', -net, 'REVALUE'), mk('DigitalAssets', 'DEBIT', -net, 'REVALUE'));
  if (totalImpair > 0n) lines.push(mk('ImpairmentLoss', 'CREDIT', totalImpair, 'IMPAIR'), mk('DigitalAssets', 'DEBIT', totalImpair, 'IMPAIR'));
  if (totalReverse > 0n) lines.push(mk('DigitalAssets', 'CREDIT', totalReverse, 'REVERSE'), mk('ImpairmentReversalGain', 'DEBIT', totalReverse, 'REVERSE'));
  return lines;
}

// Build the reversal drafts for the old run. Task 13 (re-review critical): the reversal AMOUNT
// is rebuilt PER SURVIVING LOT from the old run's lot_valuation rows, not by swapping its
// coin-aggregate `reval:` JE. Rationale — the coin-aggregate JE spans every lot the old run
// valued, INCLUDING lots disposed since; a disposal already reclassified those lots' unrealized
// delta to realized (UNREALIZED_GAIN_RECLASS), so reversing their share double-counts (series D:
// two lots valued, one fully disposed → coin-aggregate over-reverses by lot A's share, under-
// stating DA by 20000). Reversing ONLY the surviving lots' shares conserves the ledger:
//   - series A (one lot, PARTIAL dispose): the surviving lot IS the disposed lot, its full
//     REVALUE delta survives (the release row is DISPOSAL_RELEASE, excluded) → net == R2, same
//     amount as before; the fresh reval that follows re-establishes carrying → DA = fair value.
//   - series B (full dispose): no surviving valued lot → no rows → no reversal JE (skip).
//   - series C (dispose-all then re-acquire fresh lot): the fresh lot was never valued by the
//     old run, so it contributes no rows; the disposed lot is gone → no reversal (skip).
//   - series D (two lots, one fully disposed): only the surviving lot B's share is reversed.
// `reverseCoins` is the caller's LOT-LEVEL gate (a coin appears iff ≥1 of its old-run-valued
// lots survives); `survivingCoinByLot` (surviving lotId → coin) both restricts the rebuild to
// surviving lots and identifies their coin (lot_valuation rows carry no coinType). The old JE is
// still read — for its idempotencyKey (reversalOf, contract #7) and lineageHash — but its LINES
// are discarded in favor of the rebuilt per-lot amount.
// A GAAP_FV run books no JE for a coin whose lots moved by as much up as down (bookedNothing). Once one of those lots is
// sold out, the others' share is no longer zero: it is reversed with reversalOf null, there being no entry to name, and the
// lineageHash the old run's entry would have had. A JE missing for any other reason is corruption and throws.
// Cost tracks: a move takes its share of the old run's write-down to the receiving lot, which is reversed for that share like
// the lots the run valued itself. Its rows name no price; the reversal takes the one the run valued the coin at.
function reversalDrafts(
  db: Db, entityId: string, oldRun: RevaluationRunRow,
  reverseCoins: Set<string>, survivingCoinByLot: Map<string, string>,
): JournalEntry[] {
  const evtId = `evt-reval-${oldRun.id}`;
  // Old `reval:` JE per coin → its key (reversalOf) and lineageHash. `reval-open:`/`reval-rev:`
  // are excluded by the exact-prefix match (opening JEs are permanent, never reversed).
  const oldJeByCoin = new Map<string, { key: string; lineageHash: string }>();
  for (const r of listJournal(db, entityId, oldRun.periodId)) {
    if (r.eventId !== evtId || !r.idempotencyKey.startsWith('reval:')) continue;
    const je = JSON.parse(r.jeJson) as JournalEntry;
    const coinType = je.lines[0]?.origCoinType;
    if (!coinType) throw new Error(`reversalDrafts: reval JE ${r.id} has no origCoinType — cannot key its reversal`);
    oldJeByCoin.set(coinType, { key: je.idempotencyKey, lineageHash: je.lineageHash });
  }

  // Aggregate the old run's PERIOD valuation rows over SURVIVING lots only, per coin, per pair.
  interface Agg { net: bigint; impair: bigint; reverse: bigint; priceRef: string | null }
  const byCoin = new Map<string, Agg>();
  for (const row of periodValuationRowsOfRun(db, entityId, oldRun.id, oldRun.periodId)) {
    const coinType = survivingCoinByLot.get(row.lotId);
    if (coinType === undefined) continue; // lot did not survive into this run's fold → its share is not reversed
    const a = byCoin.get(coinType) ?? { net: 0n, impair: 0n, reverse: 0n, priceRef: null };
    const delta = BigInt(row.deltaMinor);
    if (row.reason === 'REVALUE') a.net += delta;
    else if (row.reason === 'IMPAIR') a.impair += delta < 0n ? -delta : delta; // impair rows carry a negative delta
    else if (row.reason === 'REVERSE') a.reverse += delta;
    if (a.priceRef === null) a.priceRef = row.pricePointId; // one cut-off price per (run, coin)
    byCoin.set(coinType, a);
  }

  const out: JournalEntry[] = [];
  for (const [coinType, a] of byCoin) {
    if (!reverseCoins.has(coinType)) continue; // redundant with the survival filter above, but keeps the caller's decision authoritative
    a.priceRef ??= pricePointOfRun(db, entityId, oldRun.id, coinType);
    const lines = reversalLinesForCoin(coinType, a.net, a.impair, a.reverse, a.priceRef);
    if (lines.length === 0) continue; // surviving lots' shares net to zero → nothing to reverse
    const old = oldJeByCoin.get(coinType);
    if (!old && (a.priceRef === null || !bookedNothing(db, entityId, oldRun, coinType))) {
      throw new Error(`reversalDrafts: no old reval JE for coin ${coinType} despite surviving valued lots`);
    }
    let dr = 0n; let cr = 0n;
    for (const l of lines) { if (l.side === 'DEBIT') dr += BigInt(l.amountMinor); else cr += BigInt(l.amountMinor); }
    if (dr !== cr) throw new Error(`reversalDrafts: unbalanced reversal for coin ${coinType} (Dr ${dr} != Cr ${cr})`);
    out.push({
      idempotencyKey: `reval-rev:${oldRun.id}:${coinType}`,
      lineageHash: old?.lineageHash ?? lineageHash({ priceRefs: [a.priceRef!], fxRefs: [], consumedLots: [], approvalIds: [] }),
      lines, reversalOf: old?.key ?? null,
    });
  }
  return out;
}

// Whether the run's valuations of a coin, over ALL its lots and not only those still held, cancel out, so that it booked no
// entry. Only REVALUE rows are netted in an entry; a write-down and a write-back are booked side by side.
function bookedNothing(db: Db, entityId: string, run: RevaluationRunRow, coinType: string): boolean {
  const lots = new Set((db.prepare('SELECT DISTINCT lot_id AS id FROM lot_movement WHERE entity_id = ? AND coin_type = ?')
    .all(entityId, coinType) as Array<{ id: string }>).map((l) => l.id));
  const rows = periodValuationRowsOfRun(db, entityId, run.id, run.periodId).filter((r) => lots.has(r.lotId));
  return rows.every((r) => r.reason === 'REVALUE') && rows.reduce((s, r) => s + BigInt(r.deltaMinor), 0n) === 0n;
}

/**
 * Whether the month is the one in which the company takes up fair value for the coin: its policy measures the coin at fair
 * value and the month before it did not, or there is none (design 1c §8.2). What valuations exist has no say in it.
 */
function isAdoptionMonth(db: Db, entityId: string, periodId: string, coinType: string): boolean {
  const atFairValue = (month: string): boolean => basisOf(policyForPeriod(db, entityId, month).doc, coinType) === 'GAAP_FV';
  const before = listPeriodRows(db, entityId).filter((p) => p.periodId < periodId).at(-1);
  return atFairValue(periodId) && (before === undefined || !atFairValue(before.periodId));
}

/** The coin's difference from cost is its transition, to be booked once; what a later run of the month adds is profit or loss. */
function booksTransition(db: Db, entityId: string, periodId: string, coinType: string): boolean {
  return isAdoptionMonth(db, entityId, periodId, coinType) && db.prepare(
    `SELECT 1 FROM lot_valuation lv JOIN lot_movement lm ON lm.entity_id = lv.entity_id AND lm.lot_id = lv.lot_id
     WHERE lv.entity_id = ? AND lv.period_id = ? AND lv.seq = 0 AND lm.coin_type = ? LIMIT 1`,
  ).get(entityId, periodId, coinType) === undefined;
}

interface GroupOutput { basis: ValuationBasis; lots: PositionLot[]; out: RevalueOutput }
interface ComputedRun { run: RevaluationRunRow; keyBase: string; reversalJes: JournalEntry[]; groups: GroupOutput[] }

// The shared write-path core. MUST run inside a db.transaction owned by the caller:
// executeRun commits it; previewRun throws PreviewRollback to abort it (zero net writes).
function computeRunInTxn(db: Db, ctx: RevaluationContext): ComputedRun {
  const run = insertRun(db, {
    entityId: ctx.entityId, periodId: ctx.periodId,
    priceSetHash: ctx.priceSetHash, lotSetHash: ctx.lotSetHash,
    policySetVersion: ctx.doc.policySetVersion, accountingStandard: ctx.doc.accountingStandard,
    reversalOfRunId: ctx.latest?.id ?? null,
  });
  // Lot-level reversal decision (Task 13): map each of the OLD run's valued lots (on the cost
  // bases also those a move took a share of it to) to its coin
  // VIA THE CURRENT FOLD. foldAllRemainingLots drops fully-disposed lots (qty 0), so a coin
  // lands in reverseCoins iff at least one lot it was valued for still survives. A re-acquired
  // fresh lot shares the coinType but is NOT among the old run's valued lots, so it can never
  // resurrect a skip into a reversal.
  const coinByRemainingLot = new Map(ctx.lots.map((l) => [l.lotId, l.coinType]));
  const reverseCoins = new Set<string>();
  const soldOut: string[] = []; // not reversed; on GAAP_FV not superseded either (on the cost bases they are, with their release)
  if (ctx.latest) {
    for (const lotId of valuedLotIdsOfRun(db, ctx.entityId, ctx.latest.id, ctx.periodId)) {
      const coin = coinByRemainingLot.get(lotId);
      if (coin !== undefined) reverseCoins.add(coin); else soldOut.push(lotId);
    }
  }
  const reversalJes = ctx.latest
    ? reversalDrafts(db, ctx.entityId, ctx.latest, reverseCoins, coinByRemainingLot)
    : [];
  if (ctx.latest) supersedeValuationsOfRun(db, ctx.latest.id, run.id, soldOut);

  const keyBase = `${ctx.entityId}:${ctx.periodId}:${run.seq}`;
  // Contract #2: the engine takes one answer per call, so the coins that book their transition go in a call of their own.
  const transitioning = new Set([...new Set(ctx.lots.map((l) => l.coinType))]
    .filter((coin) => booksTransition(db, ctx.entityId, ctx.periodId, coin)));
  const calls = ctx.groups.flatMap((g) => [true, false]
    .map((transitionMode) => ({ basis: g.basis, transitionMode, lots: g.lots.filter((l) => transitioning.has(l.coinType) === transitionMode) }))
    .filter((c) => c.lots.length > 0));
  const groups: GroupOutput[] = calls.map((g) => {
    // Fold AFTER supersede: the old run's rows (possibly a different basis after a policy
    // switch) are out of the unsuperseded set by now, so the mixed-basis guard holds.
    const valuations = foldValuationStates(db, ctx.entityId, g.lots.map((l) => l.lotId), g.basis, ctx.periodId);
    const out = revalueLots({
      basis: g.basis, entityId: ctx.entityId, periodId: ctx.periodId, keyBase,
      lots: g.lots, valuations, prices: ctx.enginePrices, decimalsByCoin: ctx.decimalsByCoin,
      policySetVersion: ctx.doc.policySetVersion,
      transitionMode: g.transitionMode,
    });
    return { basis: g.basis, lots: g.lots, out };
  });
  return { run, keyBase, reversalJes, groups };
}

export interface ExecuteRunResult { runId: string; jeIds: string[]; reversedRunId: string | null }

export function executeRun(db: Db, entityId: string, periodId: string, now: number): ExecuteRunResult {
  let result: ExecuteRunResult | null = null;
  const txn = db.transaction(() => {
    // Everything that can refuse the run is read in the transaction that writes it.
    assertActivePeriod(db, entityId, periodId, now);
    const ctx = loadRevaluationContext(db, entityId, periodId);
    if (ctx.priceMissing.length > 0) {
      // Contract #4: one unpriced (or unregistered) coin fails the WHOLE run — a partially
      // revalued period is a CPA-rejected artifact, not a partial success.
      throw new ApiError(400, 'PRICE_MISSING', `no period cut-off price / registered decimals for: ${ctx.priceMissing.join(', ')}`);
    }
    if (ctx.latest
      && ctx.latest.priceSetHash === ctx.priceSetHash
      && ctx.latest.lotSetHash === ctx.lotSetHash
      && ctx.latest.policySetVersion === ctx.doc.policySetVersion) {
      throw new ApiError(409, 'REVAL_ALREADY_CURRENT',
        `run ${ctx.latest.id} already reflects the current prices, lots, and policy version ${ctx.doc.policySetVersion}`);
    }
    const { run, keyBase, reversalJes, groups } = computeRunInTxn(db, ctx);

    // FK anchor + audit anchor (contract #8): a system event row this run's JEs hang off.
    // status 'SYSTEM' is deliberately outside the event state machine's 5-status vocabulary so
    // no classifier/run-rules/simulation scan ever picks it up; wallet is required by the
    // recon movement walker (which then no-ops: reval JE lines carry no origQtyMinor).
    const evtId = `evt-reval-${run.id}`;
    const header = {
      eventType: 'REVALUATION_RUN', wallet: 'system', coinType: 'system',
      eventTime: `${ctx.asOf}T00:00:00Z`,
      runId: run.id, periodId: ctx.periodId, seq: run.seq,
      priceSetHash: ctx.priceSetHash, lotSetHash: ctx.lotSetHash,
      policySetVersion: ctx.doc.policySetVersion, accountingStandard: ctx.doc.accountingStandard,
      reversalOfRunId: ctx.latest?.id ?? null,
    };
    db.prepare(
      `INSERT INTO events (id, entity_id, raw_json, status, period_id, final_event_type)
       VALUES (?, ?, ?, 'SYSTEM', ?, 'REVALUATION_RUN')`,
    ).run(evtId, ctx.entityId, JSON.stringify(header), ctx.periodId);

    const jeIds: string[] = [];
    const insertJe = (je: JournalEntry): string => {
      const id = `je-${evtId}-${je.idempotencyKey}`;
      const res = insertJournalEntry(db, {
        id, entityId: ctx.entityId, eventId: evtId,
        jeJson: JSON.stringify(je), idempotencyKey: je.idempotencyKey, leafHash: leafHash(je),
        periodId: ctx.periodId,                     // EXPLICIT — merkle membership (contract #8)
        policySetVersion: ctx.doc.policySetVersion, ruleVersion: ctx.doc.ruleVersion,
      });
      if (res === 'inserted') jeIds.push(id);
      return id;
    };

    for (const rj of reversalJes) insertJe(rj);

    for (const g of groups) {
      if (g.out.exceptions.length > 0) {
        // The PRICE_MISSING gate above already passed; exceptions here mean the gate
        // and the engine disagree — fail loud, roll everything back (Rule 12).
        throw new Error(`executeRun: revalueLots reported exceptions after the PRICE_MISSING gate: ${JSON.stringify(g.out.exceptions)}`);
      }
      const jeIdByKey = new Map<string, string>();
      for (const je of g.out.journalEntries) jeIdByKey.set(je.idempotencyKey, insertJe(je));
      const coinOf = new Map(g.lots.map((l) => [l.lotId, l.coinType]));
      for (const d of g.out.valuations) {
        const coinType = coinOf.get(d.lotId);
        if (!coinType) throw new Error(`executeRun: valuation draft for unknown lot ${d.lotId}`);
        // A draft's JE (when one exists) is the coin's transition JE for OPENING_FV rows,
        // else the coin's period JE. Netting can zero a coin's JE while per-lot drafts
        // remain — jeId is honestly null then.
        const jeKey = d.reason === 'OPENING_FV'
          ? `reval-open:${ctx.entityId}:${coinType}`
          : `reval:${keyBase}:${coinType}`;
        insertValuation(db, {
          entityId: ctx.entityId, lotId: d.lotId, periodId: ctx.periodId, runId: run.id,
          seq: d.seq === 0 ? 0 : run.seq,           // contract #3: overwrite placeholder with run seq
          basis: d.basis, qtyMinor: d.qtyMinor,
          priorCarryingMinor: d.priorCarryingMinor, currentValueMinor: d.currentValueMinor,
          deltaMinor: d.deltaMinor, pnlDeltaMinor: null, // DISPOSAL_RELEASE-only field (routes.ts)
          pricePointId: d.pricePointId,
          jeId: jeIdByKey.get(jeKey) ?? null, reason: d.reason,
          policySetVersion: ctx.doc.policySetVersion, supersededBy: null,
        });
      }
    }
    result = { runId: run.id, jeIds, reversedRunId: ctx.latest?.id ?? null };
  });
  txn();
  if (result === null) throw new Error('executeRun: transaction completed without a result');
  return result;
}

// ---------- preview ----------

export interface PreviewLotRow {
  lotId: string; qtyMinor: string; priorCarryingMinor: string; currentValueMinor: string; deltaMinor: string;
}
export interface PreviewRow {
  coinType: string; basis: ValuationBasis;
  priorCarryingMinor: string; currentValueMinor: string; deltaMinor: string;
  missingPrice: boolean; lots: PreviewLotRow[];
}
export interface PreviewDTO {
  rows: PreviewRow[];
  journalDraft: Array<{ account: string; side: 'DEBIT' | 'CREDIT'; amountMinor: string }>;
  priceMissing: string[];
}

// Control-flow exception: aborts the sandbox transaction so previewRun leaves ZERO net
// writes, while still exercising the exact run code path (insertRun seq, supersede-then-fold,
// transitionMode) a real run would take. better-sqlite3 rolls back on throw.
class PreviewRollback extends Error {
  constructor(readonly dto: PreviewDTO) { super('preview rollback'); this.name = 'PreviewRollback'; }
}

function buildPreviewDTO(ctx: RevaluationContext, reversalJes: JournalEntry[], groups: GroupOutput[]): PreviewDTO {
  // Per-lot rows come straight from the engine's drafts (seq-0 transition drafts included —
  // they are real cumulative-effect adjustments). A lot with no draft has no adjustment this
  // run; a coin whose drafts are empty aggregates to zeros ("no change"), never invented
  // carrying values — computing carrying here would duplicate the engine's impairment math.
  const draftsByCoin = new Map<string, PreviewLotRow[]>();
  for (const g of groups) {
    const coinOf = new Map(g.lots.map((l) => [l.lotId, l.coinType]));
    for (const d of g.out.valuations) {
      const coinType = coinOf.get(d.lotId)!;
      const arr = draftsByCoin.get(coinType) ?? [];
      arr.push({
        lotId: d.lotId, qtyMinor: d.qtyMinor,
        priorCarryingMinor: d.priorCarryingMinor, currentValueMinor: d.currentValueMinor, deltaMinor: d.deltaMinor,
      });
      draftsByCoin.set(coinType, arr);
    }
  }
  const heldCoins = [...new Set(ctx.lots.map((l) => l.coinType))].sort();
  const missing = new Set(ctx.priceMissing);
  const rows: PreviewRow[] = heldCoins.map((coinType) => {
    const basis = basisOf(ctx.doc, coinType);
    if (missing.has(coinType)) {
      return { coinType, basis, priorCarryingMinor: '0', currentValueMinor: '0', deltaMinor: '0', missingPrice: true, lots: [] };
    }
    const lots = draftsByCoin.get(coinType) ?? [];
    const sum = (f: (l: PreviewLotRow) => string): string =>
      lots.reduce((acc, l) => acc + BigInt(f(l)), 0n).toString();
    return {
      coinType, basis,
      priorCarryingMinor: sum((l) => l.priorCarryingMinor),
      currentValueMinor: sum((l) => l.currentValueMinor),
      deltaMinor: sum((l) => l.deltaMinor),
      missingPrice: false, lots,
    };
  });
  const journalDraft = [...reversalJes, ...groups.flatMap((g) => g.out.journalEntries)]
    .flatMap((je) => je.lines.map((l) => ({ account: l.account, side: l.side, amountMinor: l.amountMinor })));
  return { rows, journalDraft, priceMissing: [...ctx.priceMissing] };
}

export function previewRun(db: Db, entityId: string, periodId: string): PreviewDTO {
  const ctx = loadRevaluationContext(db, entityId, periodId);
  try {
    db.transaction(() => {
      const { reversalJes, groups } = computeRunInTxn(db, ctx);
      // Missing-price coins: the engine already skipped them (exceptions) — preview reports
      // them in priceMissing instead of 400ing (contract #4's preview half).
      throw new PreviewRollback(buildPreviewDTO(ctx, reversalJes, groups));
    })();
  } catch (e) {
    if (e instanceof PreviewRollback) return e.dto;
    throw e;
  }
  throw new Error('previewRun: sandbox transaction returned without rollback');
}
