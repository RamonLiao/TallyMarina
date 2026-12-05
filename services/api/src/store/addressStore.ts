import { randomBytes } from 'node:crypto';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import type { Db } from './db.js';
import { listEvents } from './eventStore.js';
import { ApiError } from '../http/errors.js';
import { DEMO_OWNED_WALLET } from '../onboarding/constants.js';

const iso = (ms: number): string => new Date(ms).toISOString();

export interface AddressRow {
  id: string; chain: 'sui'; address: string; label: string | null; addedBy: string; addedAt: string;
  ownership: { verified: boolean; verifiedAt: string | null };
}

/** Trimmed, 1-64 hex digits after 0x, then normalised to the 64-digit lower-case form; anything else is null. */
export function parseSuiAddress(input: string): string | null {
  const s = input.trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) return null;
  return normalizeSuiAddress(s).toLowerCase();
}

/** Optional label: trimmed, empty -> null, at most 60 code points, no control (Cc) or format (Cf) characters. */
export function parseLabel(raw: unknown): string | null {
  const bad = () => new ApiError(400, 'VALIDATION', 'label must be at most 60 characters without control characters');
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw bad();
  const label = raw.trim();
  if (label === '') return null;
  if ([...label].length > 60 || /[\p{Cc}\p{Cf}]/u.test(label)) throw bad();
  return label;
}

export function bindAddress(db: Db, entityId: string, address: string, label: string | null, addedBy: string, now: number): string {
  const id = `addr_${randomBytes(8).toString('hex')}`;
  db.transaction(() => {
    const dup = db.prepare("SELECT 1 FROM entity_address WHERE entity_id = ? AND chain = 'sui' AND address = ? AND removed_at IS NULL").get(entityId, address);
    if (dup !== undefined) throw new ApiError(409, 'ADDRESS_ALREADY_BOUND', 'address is already registered for this company');
    db.prepare("INSERT INTO entity_address (id, entity_id, chain, address, label, added_by, added_at) VALUES (?, ?, 'sui', ?, ?, ?, ?)")
      .run(id, entityId, address, label, addedBy, iso(now));
  })();
  return id;
}

/** Only an ACTIVE address of this company can be removed; any other id (random, removed, foreign) is the same 404. */
export function unbindAddress(db: Db, entityId: string, addressId: string, now: number): void {
  const info = db.prepare('UPDATE entity_address SET removed_at = ? WHERE entity_id = ? AND id = ? AND removed_at IS NULL')
    .run(iso(now), entityId, addressId);
  if (info.changes !== 1) throw new ApiError(404, 'ADDRESS_NOT_FOUND', `no address ${addressId}`);
}

/** Active addresses of the company; ownership comes from this company's own attestations only. */
export function listAddresses(db: Db, entityId: string): AddressRow[] {
  const rows = db.prepare(
    `SELECT ea.id AS id, ea.chain AS chain, ea.address AS address, ea.label AS label, ea.added_by AS addedBy, ea.added_at AS addedAt,
            (SELECT MAX(a.verified_at) FROM wallet_ownership_attestation a WHERE a.entity_id = ea.entity_id AND a.wallet = ea.address) AS verifiedAt
     FROM entity_address ea WHERE ea.entity_id = ? AND ea.removed_at IS NULL ORDER BY ea.added_at, ea.id`,
  ).all(entityId) as { id: string; chain: 'sui'; address: string; label: string | null; addedBy: string; addedAt: string; verifiedAt: number | null }[];
  return rows.map(({ verifiedAt, ...r }) => ({
    ...r, ownership: { verified: verifiedAt !== null, verifiedAt: verifiedAt === null ? null : iso(verifiedAt) },
  }));
}

/**
 * Demo company, ONE-SHOT: when the company has any entity_address row (active or removed) nothing happens, so a removed
 * address is never re-added by a restart. Otherwise binds the demo wallet and every distinct wallet found in its events.
 */
export function seedDemoAddresses(db: Db, entityId: string, now: number): void {
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM entity_address WHERE entity_id = ? LIMIT 1').get(entityId) !== undefined) return;
    const wallets = new Set<string>();
    const demo = parseSuiAddress(DEMO_OWNED_WALLET);
    if (demo !== null) wallets.add(demo);
    for (const ev of listEvents(db, entityId)) {
      const w = eventWallet(ev.rawJson);
      const parsed = w === null ? null : parseSuiAddress(w);
      if (parsed !== null) wallets.add(parsed);
    }
    for (const w of wallets) bindAddress(db, entityId, w, null, 'seed', now);
  })();
}

/** The `wallet` string of an event's raw JSON, or null when absent / malformed. */
export function eventWallet(rawJson: string): string | null {
  try {
    const w = (JSON.parse(rawJson) as { wallet?: unknown } | null)?.wallet;
    return typeof w === 'string' && w !== '' ? w : null;
  } catch {
    return null;
  }
}
