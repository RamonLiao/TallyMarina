import type { Db } from '../store/db.js';
import { randomUUID } from 'node:crypto';
import { insertEvent, localMonth, noPeriodForEvent, normalizeEventTime, type EventRow } from '../store/eventStore.js';
import { appendRejectedEvent } from '../store/rejectedEventLog.js';
import { getPeriodLock } from '../periodLock/store.js';
import { getPeriodSettings, periodOfInstant } from '../period/store.js';
import { ApiError } from './errors.js';
import { getAssetDecimals } from '../assets/registry.js';

export class PeriodLockedError extends Error {
  constructor(public periodId: string, public eventTime: string) {
    super(`PERIOD_LOCKED_FOR_DATE: ${periodId}`);
    this.name = 'PeriodLockedError';
  }
}

export class AssetGateError extends Error {
  constructor(public readonly reason: string, message: string) {
    super(`${reason}: ${message}`);
    this.name = 'AssetGateError';
  }
}

/** Opening lots are the company's holdings before its first month, so they can only be dated in it (design 1c §4). */
export function openingLotNotInFirstPeriod(db: Db, entityId: string, periodId: string): ApiError {
  return new ApiError(409, 'OPENING_LOT_NOT_IN_FIRST_PERIOD',
    `an opening lot must be dated in the first month ${getPeriodSettings(db, entityId).firstPeriod}, not ${periodId}`);
}

/** A stored event that would post as an opening lot outside the first month: that month may have moved since it was approved. */
export function isMisplacedOpeningLot(db: Db, ev: EventRow): boolean {
  const type = ev.finalEventType ?? (JSON.parse(ev.rawJson) as { eventType?: unknown }).eventType;
  return type === 'OPENING_LOT' && ev.periodId !== getPeriodSettings(db, ev.entityId).firstPeriod;
}

/**
 * Defect A gate. It guards BOTH legs of an event, because any per-event decimals field that
 * reaches mulUnitPrice -> cost basis -> JE -> leaf -> merkle root -> chain is a fail-open hole
 * if left unchecked, not just the sold leg's `assetDecimals`:
 *   - sold leg:          `coinType`           + `assetDecimals`
 *   - consideration leg: `considerationAsset` + `considerationDecimals`  (the buy leg of a swap)
 * The consideration leg is the more dangerous one: `considerationDecimals` divides the swap's
 * fair value in p06_pricefx, so an unvalidated scale silently rescales cost basis by 10^n and
 * anchors it. Both legs run through the SAME check (checkAssetLeg) so the two can never drift.
 *
 * The registry VALIDATES the claim — it does not replace the value, so rules-engine, JE
 * encoding, leaf hashes, merkle roots and every previously anchored snapshot stay
 * byte-identical. All this adds is a door.
 *
 * getAssetDecimals is a synchronous, no-network read (safe on the hot path) and internally
 * canonicalizes; an invalid coinType reads as null -> *_NOT_REGISTERED, which is correct
 * (an event whose coinType string is unparseable must not post).
 */
interface LegLabels {
  notRegistered: string;
  decimalsMismatch: string;
  decimalsWithoutCoin: string;
}

const SOLD_LEG_LABELS: LegLabels = {
  notRegistered: 'ASSET_NOT_REGISTERED',
  decimalsMismatch: 'ASSET_DECIMALS_MISMATCH',
  decimalsWithoutCoin: 'ASSET_DECIMALS_WITHOUT_COIN_TYPE',
};

const CONSIDERATION_LEG_LABELS: LegLabels = {
  notRegistered: 'CONSIDERATION_ASSET_NOT_REGISTERED',
  decimalsMismatch: 'CONSIDERATION_DECIMALS_MISMATCH',
  decimalsWithoutCoin: 'CONSIDERATION_DECIMALS_WITHOUT_COIN_TYPE',
};

/**
 * One leg's registry check. `null` and `undefined` both mean "this leg is absent": a non-swap
 * event carries considerationAsset/considerationDecimals as explicit nulls, and those must pass
 * through untouched. A decimals value present without its coinType is structurally incoherent.
 */
function checkAssetLeg(db: Db, entityId: string, coinType: unknown, decimals: unknown, labels: LegLabels): void {
  if (typeof coinType !== 'string') {
    if (decimals !== undefined && decimals !== null) {
      throw new AssetGateError(labels.decimalsWithoutCoin, 'decimals present with no coinType');
    }
    return; // fiat / gas events, or a swap's absent buy leg, carry no asset scale
  }

  const info = getAssetDecimals(db, entityId, coinType);
  if (info === null) {
    throw new AssetGateError(labels.notRegistered, `${coinType} is not registered for ${entityId}`);
  }
  if (decimals !== info.decimals) {
    throw new AssetGateError(labels.decimalsMismatch,
      `${coinType}: event says ${String(decimals)}, registry says ${info.decimals}`);
  }
}

function assetGate(db: Db, entityId: string, parsed: Record<string, unknown>): void {
  checkAssetLeg(db, entityId, parsed.coinType, parsed.assetDecimals, SOLD_LEG_LABELS);
  checkAssetLeg(db, entityId, parsed.considerationAsset, parsed.considerationDecimals, CONSIDERATION_LEG_LABELS);
}

/**
 * The event already stored for this company under the same identity, if any (accounting spec §13.5: a replay
 * or re-import must not land twice). The identity is the one the rules engine keys a journal entry on
 * (rules-engine core/idempotency.ts): bookId, rawPayloadHash, txDigest, eventIndex. An event that lacks any
 * of the four has no identity to compare — "both missing" is not "both the same" — and is never matched.
 * A different rawPayloadHash under the same txDigest/eventIndex is a different event here and is let through.
 */
function findSameEvent(db: Db, entityId: string, parsed: Record<string, unknown>): { eventId: string; periodId: string } | null {
  const { bookId, rawPayloadHash, txDigest, eventIndex } = parsed;
  const text = (v: unknown): v is string => typeof v === 'string' && v !== '';
  if (!text(bookId) || !text(rawPayloadHash) || !text(txDigest) || !Number.isInteger(eventIndex)) return null;
  const row = db.prepare(
    `SELECT id, period_id FROM events
      WHERE entity_id = ?
        AND json_extract(raw_json, '$.txDigest') = ? AND json_extract(raw_json, '$.rawPayloadHash') = ?
        AND json_extract(raw_json, '$.bookId') = ? AND json_extract(raw_json, '$.eventIndex') = ?
      ORDER BY id LIMIT 1`,
  ).get(entityId, txDigest, rawPayloadHash, bookId, eventIndex) as { id: string; period_id: string } | undefined;
  return row ? { eventId: row.id, periodId: row.period_id } : null;
}

/**
 * Whether SQLite can parse this JSON. Its parser stops at 1000 levels of nesting and JSON.parse does not; once
 * stored, an event it cannot parse makes findSameEvent throw for every later event of the company.
 */
function storeCanRead(db: Db, rawJson: string): boolean {
  return (db.prepare('SELECT json_valid(?) AS ok').get(rawJson) as { ok: number }).ok === 1;
}

/**
 * Atomic ingest gate: find the event's month, refuse+log if the company has no such month, if it is LOCKED, or if an
 * opening lot is not in the first month; else insert (spec §5.2, design 1c §4 and §6).
 * An event that is already stored (see findSameEvent) is answered with the stored one and `duplicate: true`;
 * nothing is written, so the period lock has nothing to refuse.
 *
 * `id` exists ONLY so the demo seeder can preserve the fixture's deterministic event ids
 * (evt-001, …) while still passing through THIS gate rather than around it. Every other
 * caller must let the gate mint one. A caller-supplied id that collides violates
 * events.id's PRIMARY KEY and throws — that is the intended behaviour, not a bug to smooth over.
 */
export function ingestEvent(db: Db, entityId: string, rawJson: string, now: number, id?: string): { eventId: string; periodId: string; duplicate?: true } {
  const { eventTime: utc, original: eventTime } = normalizeEventTime(rawJson); // throws on a bad time
  if (!storeCanRead(db, rawJson)) throw new ApiError(400, 'VALIDATION', 'event JSON is nested too deeply to store');
  const month = localMonth(db, entityId, utc);
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  const eventId = id ?? `evt-${randomUUID()}`;

  // Registry gate runs BEFORE the period-lock transaction. It is a pure read, so logging the
  // rejection outside any transaction cannot be rolled back (same reasoning as the lock path).
  try {
    assetGate(db, entityId, parsed);
  } catch (err) {
    if (err instanceof AssetGateError) {
      appendRejectedEvent(db, { entityId, periodId: month, eventTime, rawJson, reason: err.reason });
    }
    throw err;
  }

  // Throwing inside a better-sqlite3 transaction rolls back everything written in it,
  // including a reject-log insert (TOCTOU trap: log would vanish along with the aborted
  // insert). So the transaction only ever does the success-path check+insert — it never
  // throws — and the reject-log append + throw happen AFTER it commits, off the txn.
  let rejected: PeriodLockedError | ApiError | null = null;
  let same: { eventId: string; periodId: string } | null = null;
  db.transaction(() => {
    // A caller-supplied id (the seeder) keeps its loud primary-key collision instead.
    same = id === undefined ? findSameEvent(db, entityId, parsed) : null;
    if (same) return;
    if (!periodOfInstant(db, entityId, utc, now)) {
      rejected = noPeriodForEvent(db, entityId, utc);
      return;
    }
    if (getPeriodLock(db, entityId, month).status === 'LOCKED') {
      rejected = new PeriodLockedError(month, eventTime);
      return;
    }
    if (parsed.eventType === 'OPENING_LOT' && month !== getPeriodSettings(db, entityId).firstPeriod) {
      rejected = openingLotNotInFirstPeriod(db, entityId, month);
      return;
    }
    insertEvent(db, { id: eventId, entityId, rawJson }, now);
  })();

  if (same) return { ...(same as { eventId: string; periodId: string }), duplicate: true };
  if (rejected) {
    const err = rejected as PeriodLockedError | ApiError;
    const reason = err instanceof PeriodLockedError ? 'PERIOD_LOCKED_FOR_DATE' : err.code;
    appendRejectedEvent(db, { entityId, periodId: month, eventTime, rawJson, reason });
    throw err;
  }
  return { eventId, periodId: month };
}
