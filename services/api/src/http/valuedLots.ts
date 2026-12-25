import type { Db } from '../store/db.js';
import type { EventRow } from '../store/eventStore.js';
import type { LotMovement } from '../deps/rulesEngine.js';
import { latestValuationForLot } from '../store/revaluationStore.js';

/**
 * Why an event's lot movements cannot be written next to what their lots hold now, or null (design 1c §8.1).
 * A lot has valuations when it has live rows, also when they add up to zero: the same test the engine is fed (lotsForEvent).
 *
 * - Units entering such a lot would be unvalued units in a lot whose rows speak for a fixed quantity. Lot ids can meet: they
 *   come from the transaction (receipt, swap, gas rebate), the payload's own event id (opening lot) or the source lot (move).
 * - Units entering a lot id that has units, or had them, in another wallet or coin would make two lots of one id. Movements
 *   are kept per wallet and coin, valuations per lot id, so the two would read each other's valuations.
 * - Units entering a lot the same event takes units from (a coin swapped for itself under its receipt's own identity) would
 *   be two movements under one key.
 * - A move between own wallets out of such a lot is refused by the engine too, on lots read before the write. This is
 *   asked inside it.
 */
export function valuedLotRefusal(db: Db, ev: EventRow, movements: LotMovement[]): string | null {
  const valued = (m: LotMovement): boolean => latestValuationForLot(db, ev.entityId, m.lotId) !== null;
  const leaving = (m: LotMovement): boolean => m.deltaQtyMinor.startsWith('-');
  const taken = db.prepare('SELECT 1 FROM lot_movement WHERE entity_id = ? AND lot_id = ? AND (wallet <> ? OR coin_type <> ?) LIMIT 1');
  const type = ev.finalEventType ?? (JSON.parse(ev.rawJson) as { eventType?: unknown }).eventType;
  if (type === 'INTERNAL_TRANSFER' && movements.some((m) => leaving(m) && valued(m))) return 'REVALUED_LOT_NON_SWAP_DISPOSAL';
  if (movements.some((m) => !leaving(m) && taken.get(ev.entityId, m.lotId, m.wallet, m.coinType))) return 'LOT_ID_USED_IN_ANOTHER_WALLET_OR_COIN';
  const from = new Set(movements.filter(leaving).map((m) => m.lotId));
  if (movements.some((m) => !leaving(m) && from.has(m.lotId))) return 'ARRIVAL_INTO_LOT_BEING_SOLD';
  return movements.some((m) => !leaving(m) && valued(m)) ? 'ARRIVAL_INTO_REVALUED_LOT' : null;
}
