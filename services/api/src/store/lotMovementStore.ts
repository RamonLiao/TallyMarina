// GUARDRAIL: nothing under src/ai/ may import this module (same rule as journalStore).
import type { Db } from './db.js';
import type { PositionLot } from '../deps/rulesEngine.js';

export interface LotMovementRow {
  id: string; entityId: string; eventId: string; jeId: string | null;
  lotId: string; lotSeq: string; periodId: string; coinType: string; wallet: string;
  deltaQtyMinor: string; deltaCostMinor: string;
  costBasisMethod: string; policySetVersion: string; idempotencyKey: string;
}

export function insertLotMovement(db: Db, r: LotMovementRow): 'inserted' | 'duplicate' {
  // INSERT OR IGNORE mirrors insertJournalEntry: DB-level serialization, no TOCTOU.
  const result = db.prepare(
    `INSERT OR IGNORE INTO lot_movement (id, entity_id, event_id, je_id, lot_id, lot_seq, period_id,
       coin_type, wallet, delta_qty_minor, delta_cost_minor, cost_basis_method, policy_set_version, idempotency_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.id, r.entityId, r.eventId, r.jeId, r.lotId, r.lotSeq, r.periodId,
    r.coinType, r.wallet, r.deltaQtyMinor, r.deltaCostMinor, r.costBasisMethod, r.policySetVersion, r.idempotencyKey);
  if (result.changes > 0) return 'inserted';
  // No row inserted → the idempotency_key already exists. A true replay carries an IDENTICAL
  // economic payload (lot_id, signed deltas, event_id) → return 'duplicate' (no-op). A DIFFERENT
  // payload under the same key is corruption / a key-collision bug — fail loud, never silent-drop.
  const prev = db.prepare(
    'SELECT lot_id, delta_qty_minor, delta_cost_minor, event_id FROM lot_movement WHERE idempotency_key = ?',
  ).get(r.idempotencyKey) as
    { lot_id: string; delta_qty_minor: string; delta_cost_minor: string; event_id: string } | undefined;
  if (!prev) {
    // changes=0 but no row matches idempotency_key → INSERT OR IGNORE swallowed a DIFFERENT
    // unique/PK violation (e.g. id collision) and silently dropped the row — fail loud.
    throw new Error(
      `insertLotMovement: row id=${r.id} idempotency_key=${r.idempotencyKey} was not inserted and no `
      + `existing row matches this idempotency_key — a non-key constraint (e.g. duplicate id) silently `
      + `dropped the insert — ledger corruption`,
    );
  }
  if (prev.lot_id !== r.lotId || prev.delta_qty_minor !== r.deltaQtyMinor
      || prev.delta_cost_minor !== r.deltaCostMinor || prev.event_id !== r.eventId) {
    throw new Error(
      `insertLotMovement: idempotency_key ${r.idempotencyKey} already persisted with a DIFFERENT payload `
      + `(existing lot=${prev.lot_id} dq=${prev.delta_qty_minor} dc=${prev.delta_cost_minor} ev=${prev.event_id}; `
      + `attempted lot=${r.lotId} dq=${r.deltaQtyMinor} dc=${r.deltaCostMinor} ev=${r.eventId}) — ledger corruption`,
    );
  }
  return 'duplicate';
}

/** The movements of every wallet and coin. Those of one wallet and coin: listPoolMovements, which never means "all". */
export function listLotMovements(db: Db, entityId: string, f: { periodId?: string; through?: string } = {}): LotMovementRow[] {
  const conds = ['entity_id = ?']; const args: unknown[] = [entityId];
  if (f.periodId) { conds.push('period_id = ?'); args.push(f.periodId); }
  if (f.through) { conds.push('period_id <= ?'); args.push(f.through); }
  const rows = db.prepare(`SELECT * FROM lot_movement WHERE ${conds.join(' AND ')} ORDER BY lot_seq, id`).all(...args) as Record<string, unknown>[];
  return rows.map(fromRow);
}

/** The movements of one wallet and coin, up to the end of month `through`; undefined asks for all of them. */
export function listPoolMovements(db: Db, entityId: string, wallet: string, coinType: string, through: string | undefined): LotMovementRow[] {
  const rows = db.prepare(
    `SELECT * FROM lot_movement WHERE entity_id = ? AND wallet = ? AND coin_type = ?${through ? ' AND period_id <= ?' : ''} ORDER BY lot_seq, id`,
  ).all(entityId, wallet, coinType, ...(through ? [through] : [])) as Record<string, unknown>[];
  return rows.map(fromRow);
}

/**
 * What is left now, or was at the end of month `through`: months are posted in order, so its movements are a prefix.
 * An event without a coin draws on no lots, so `null` has none. Those of every coin: foldAllRemainingLots.
 */
export function foldRemainingLots(db: Db, entityId: string, wallet: string, coinType: string | null, through?: string): PositionLot[] {
  if (coinType === null) return [];
  const moves = listPoolMovements(db, entityId, wallet, coinType, through);
  const byLot = new Map<string, { lotSeq: string; qty: bigint; cost: bigint }>();
  for (const m of moves) {
    const cur = byLot.get(m.lotId) ?? { lotSeq: m.lotSeq, qty: 0n, cost: 0n };
    // acquire row defines the lot's FIFO key; keep the smallest lot_seq seen (acquire precedes consumes)
    if (m.lotSeq < cur.lotSeq) cur.lotSeq = m.lotSeq;
    cur.qty += BigInt(m.deltaQtyMinor);
    cur.cost += BigInt(m.deltaCostMinor);
    byLot.set(m.lotId, cur);
  }
  for (const [lotId, v] of byLot) {
    if (v.qty < 0n || v.cost < 0n) throw new Error(`foldRemainingLots: negative remaining for ${lotId} (qty ${v.qty}, cost ${v.cost}) — ledger corrupted`);
    if (v.qty === 0n && v.cost !== 0n) throw new Error(`foldRemainingLots: cost leakage for ${lotId} (qty 0, cost ${v.cost}) — ledger corrupted`);
  }
  const lots = [...byLot.entries()]
    .filter(([, v]) => v.qty !== 0n)
    .sort(([, a], [, b]) => (a.lotSeq < b.lotSeq ? -1 : a.lotSeq > b.lotSeq ? 1 : 0));
  return lots.map(([lotId, v], i) => (
    { lotId, seq: i + 1, coinType, wallet, remainingQtyMinor: v.qty.toString(), costMinor: v.cost.toString() }
  ));
}

// Task 6 (revaluation orchestration): entity-wide remaining lots. foldRemainingLots is
// per (wallet, coinType) by design; the revaluation run needs EVERY open position, so
// enumerate the distinct pairs from lot_movement and fold each. Deterministic order
// (wallet, coin_type ASC) so lotSetHash inputs are read-order independent regardless.
// `through`: as in foldRemainingLots; a pair first seen in a later month folds to nothing.
export function foldAllRemainingLots(db: Db, entityId: string, through?: string): PositionLot[] {
  const pairs = db.prepare(
    'SELECT DISTINCT wallet, coin_type AS coinType FROM lot_movement WHERE entity_id = ? ORDER BY wallet, coin_type',
  ).all(entityId) as Array<{ wallet: string; coinType: string }>;
  return pairs.flatMap((p) => foldRemainingLots(db, entityId, p.wallet, p.coinType, through));
}

export function acquireLotSeq(db: Db, entityId: string, lotId: string): string {
  const r = db.prepare(
    `SELECT lot_seq FROM lot_movement WHERE entity_id = ? AND lot_id = ? AND delta_qty_minor NOT LIKE '-%' ORDER BY lot_seq LIMIT 1`,
  ).get(entityId, lotId) as { lot_seq: string } | undefined;
  if (!r) throw new Error(`acquireLotSeq: no acquire row for lot ${lotId}`);
  return r.lot_seq;
}

function fromRow(r: Record<string, unknown>): LotMovementRow {
  return {
    id: r.id as string, entityId: r.entity_id as string, eventId: r.event_id as string,
    jeId: (r.je_id as string) ?? null, lotId: r.lot_id as string, lotSeq: r.lot_seq as string,
    periodId: r.period_id as string, coinType: r.coin_type as string, wallet: r.wallet as string,
    deltaQtyMinor: r.delta_qty_minor as string, deltaCostMinor: r.delta_cost_minor as string,
    costBasisMethod: r.cost_basis_method as string, policySetVersion: r.policy_set_version as string,
    idempotencyKey: r.idempotency_key as string,
  };
}
