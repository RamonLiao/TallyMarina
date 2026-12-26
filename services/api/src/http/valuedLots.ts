import type { Db } from '../store/db.js';
import type { EventRow } from '../store/eventStore.js';
import type { LotMovement } from '../deps/rulesEngine.js';
import { getActivePolicy } from '../store/policyStore.js';
import { liveValuationsOfLot } from '../store/revaluationStore.js';
import { basisOf } from '../revaluation/orchestrate.js';

/** The type an event was decided to have, else the one it came with; null when the payload cannot be read. */
function typeOf(finalEventType: string | null, rawJson: string): unknown {
  if (finalEventType !== null) return finalEventType;
  try { return (JSON.parse(rawJson) as { eventType?: unknown }).eventType; } catch { return null; }
}

/**
 * Why an event's lot movements cannot be written next to what their lots hold now, or null (design 1c §8.1).
 * A lot has valuations when it has live rows, also when they add up to zero.
 *
 * - Units entering such a lot would be unvalued units in a lot whose rows speak for a fixed quantity. Lot ids can meet: they
 *   come from the transaction (receipt, swap, gas rebate), the payload's own event id (opening lot) or the source lot (move).
 *   A move brings its share of the valuation along (design 1c-B2 §5.3), so it may add to what earlier moves brought from the
 *   same source, on the basis the coin is measured on now: rows of an earlier standard, which a sold-out lot keeps, could not
 *   be read together with what arrives.
 * - A move may only join a lot that moves made, valued or not. If anything else ever arrived in it, only the name is shared
 *   (an opening lot can carry any), and the write-down of the one would be written back against the cost of the other.
 * - Units entering a lot id that has units, or had them, in another wallet or coin would make two lots of one id. Movements
 *   are kept per wallet and coin, valuations per lot id, so the two would read each other's valuations.
 * - Units entering a lot the same event takes units from (a coin swapped for itself under its receipt's own identity) would
 *   be two movements under one key.
 */
export function valuedLotRefusal(db: Db, ev: EventRow, movements: LotMovement[]): string | null {
  const leaving = (m: LotMovement): boolean => m.deltaQtyMinor.startsWith('-');
  const taken = db.prepare('SELECT 1 FROM lot_movement WHERE entity_id = ? AND lot_id = ? AND (wallet <> ? OR coin_type <> ?) LIMIT 1');
  if (movements.some((m) => !leaving(m) && taken.get(ev.entityId, m.lotId, m.wallet, m.coinType))) return 'LOT_ID_USED_IN_ANOTHER_WALLET_OR_COIN';
  const from = new Set(movements.filter(leaving).map((m) => m.lotId));
  if (movements.some((m) => !leaving(m) && from.has(m.lotId))) return 'ARRIVAL_INTO_LOT_BEING_SOLD';
  // The payloads are read here and not by SQLite, whose JSON functions give up on nesting that ingest has not always refused.
  const arrivals = db.prepare(
    `SELECT e.final_event_type AS finalEventType, e.raw_json AS rawJson FROM lot_movement m JOIN events e ON e.id = m.event_id
     WHERE m.entity_id = ? AND m.lot_id = ? AND m.delta_qty_minor NOT LIKE '-%'`,
  );
  const madeByMoves = (lotId: string): boolean => (arrivals.all(ev.entityId, lotId) as Array<{ finalEventType: string | null; rawJson: string }>)
    .every((e) => typeOf(e.finalEventType, e.rawJson) === 'INTERNAL_TRANSFER');
  const isMove = typeOf(ev.finalEventType, ev.rawJson) === 'INTERNAL_TRANSFER';
  for (const m of movements) {
    if (leaving(m)) continue;
    const rows = liveValuationsOfLot(db, ev.entityId, m.lotId);
    if (isMove && !madeByMoves(m.lotId)) return rows.length > 0 ? 'ARRIVAL_INTO_REVALUED_LOT' : 'ARRIVAL_INTO_UNRELATED_LOT';
    if (rows.length === 0) continue;
    const basis = basisOf(getActivePolicy(db, ev.entityId).doc, m.coinType);
    if (!isMove || rows.some((v) => v.basis !== basis)) return 'ARRIVAL_INTO_REVALUED_LOT';
  }
  return null;
}
