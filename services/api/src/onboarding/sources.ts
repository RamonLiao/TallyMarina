import type { Db } from '../store/db.js';
import { listEvents } from '../store/eventStore.js';
import { eventWallet, parseSuiAddress } from '../store/addressStore.js';
import { DEMO_OWNED_WALLET } from './constants.js';

export interface DerivedSource {
  wallet: string;
  eventCount: number;
  isDemoOwned: boolean;
}

/** The company's bookkeeping addresses: ONLY the active rows of entity_address; events are used for counts, never for membership of the list. */
export function deriveSources(db: Db, entityId: string): DerivedSource[] {
  const counts = new Map<string, number>();
  for (const ev of listEvents(db, entityId)) {
    const w = eventWallet(ev.rawJson);
    const key = w === null ? null : parseSuiAddress(w) ?? w;
    if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const rows = db.prepare('SELECT address FROM entity_address WHERE entity_id = ? AND removed_at IS NULL').all(entityId) as { address: string }[];
  return rows
    .map(({ address }) => ({ wallet: address, eventCount: counts.get(address) ?? 0, isDemoOwned: address === DEMO_OWNED_WALLET }))
    .sort((a, b) => a.wallet.localeCompare(b.wallet));
}
