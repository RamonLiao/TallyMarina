import type { Db } from '../store/db.js';
import type { EventRow } from '../store/eventStore.js';
import type { LotMovement } from '../deps/rulesEngine.js';
import { latestValuationForLot } from '../store/revaluationStore.js';

/**
 * Why an event's lot movements cannot be written next to what their lots hold now, or null (design 1c §8.1).
 * A lot has valuations when it has live rows, also when they add up to zero.
 *
 * - Units entering such a lot would be unvalued units in a lot whose rows speak for a fixed quantity. Lot ids can meet: they
 *   come from the transaction (receipt, swap, gas rebate), the payload's own event id (opening lot) or the source lot (move).
 *   A move brings its share of the valuation along (design 1c-B2 §5.3), so it may add to what earlier moves brought from the
 *   same source. If anything else ever arrived in the lot, only the name is shared: an opening lot can carry any.
 * - Units entering a lot id that has units, or had them, in another wallet or coin would make two lots of one id. Movements
 *   are kept per wallet and coin, valuations per lot id, so the two would read each other's valuations.
 * - Units entering a lot the same event takes units from (a coin swapped for itself under its receipt's own identity) would
 *   be two movements under one key.
 */
export function valuedLotRefusal(db: Db, ev: EventRow, movements: LotMovement[]): string | null {
  const valued = (m: LotMovement): boolean => latestValuationForLot(db, ev.entityId, m.lotId) !== null;
  const leaving = (m: LotMovement): boolean => m.deltaQtyMinor.startsWith('-');
  const taken = db.prepare('SELECT 1 FROM lot_movement WHERE entity_id = ? AND lot_id = ? AND (wallet <> ? OR coin_type <> ?) LIMIT 1');
  const type = ev.finalEventType ?? (JSON.parse(ev.rawJson) as { eventType?: unknown }).eventType;
  if (movements.some((m) => !leaving(m) && taken.get(ev.entityId, m.lotId, m.wallet, m.coinType))) return 'LOT_ID_USED_IN_ANOTHER_WALLET_OR_COIN';
  const from = new Set(movements.filter(leaving).map((m) => m.lotId));
  if (movements.some((m) => !leaving(m) && from.has(m.lotId))) return 'ARRIVAL_INTO_LOT_BEING_SOLD';
  const arrivedOtherwise = db.prepare(
    `SELECT 1 FROM lot_movement m LEFT JOIN events e ON e.id = m.event_id
     WHERE m.entity_id = ? AND m.lot_id = ? AND m.delta_qty_minor NOT LIKE '-%'
       AND COALESCE(e.final_event_type, json_extract(e.raw_json, '$.eventType')) IS NOT 'INTERNAL_TRANSFER' LIMIT 1`,
  );
  const joins = (m: LotMovement): boolean => type === 'INTERNAL_TRANSFER' && arrivedOtherwise.get(ev.entityId, m.lotId) === undefined;
  return movements.some((m) => !leaving(m) && valued(m) && !joins(m)) ? 'ARRIVAL_INTO_REVALUED_LOT' : null;
}
