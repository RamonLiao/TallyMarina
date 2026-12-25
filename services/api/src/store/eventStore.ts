import type { Db } from './db.js';
import { assertEventTransition, type EventStatus } from './stateMachine.js';
import { parseInstant, localDate } from '../period/calendar.js';
import { getPeriodSettings, periodOfInstant } from '../period/store.js';
import { ApiError } from '../http/errors.js';

export interface EventRow {
  id: string; entityId: string; rawJson: string;
  aiEventType: string | null; aiPurpose: string | null; aiCounterparty: string | null;
  aiConfidence: number | null; aiReasoning: string | null;
  finalEventType: string | null; finalPurpose: string | null;
  status: EventStatus;
  periodId: string | null;
}

/**
 * The payload as it is stored: `eventTime` in UTC, so that string order is time order (posting and first-in-first-out
 * compare the strings), beside the string that arrived. Something that is no time at all is INVALID_EVENT_TIME; a time
 * that names no single instant (no offset) or a day that does not exist is 400 VALIDATION, never a guess.
 */
export function normalizeEventTime(rawJson: string): { rawJson: string; eventTime: string; original: string } {
  let raw: { eventTime?: unknown } | null;
  try {
    raw = JSON.parse(rawJson) as { eventTime?: unknown } | null;
  } catch {
    throw new Error('INVALID_EVENT_TIME: raw_json is not valid JSON');
  }
  const original = raw?.eventTime;
  if (typeof original !== 'string' || Number.isNaN(Date.parse(original))) {
    throw new Error(`INVALID_EVENT_TIME: cannot parse '${String(original)}'`);
  }
  let ms: number;
  try {
    ms = parseInstant(original);
  } catch {
    throw new ApiError(400, 'VALIDATION', `eventTime ${original} must be a real date and time with a UTC offset`);
  }
  const eventTime = new Date(ms).toISOString();
  // A payload already in that form is stored byte for byte; otherwise only eventTime changes.
  return { rawJson: eventTime === original ? rawJson : JSON.stringify({ ...raw, eventTime }), eventTime, original };
}

/** The month an instant would be in on the company's calendar, whether or not the company has that month. */
export function localMonth(db: Db, entityId: string, iso: string): string {
  return localDate(iso, getPeriodSettings(db, entityId).timezone).slice(0, 7);
}

export function noPeriodForEvent(db: Db, entityId: string, iso: string): ApiError {
  return new ApiError(409, 'PERIOD_NOT_FOUND',
    `${localMonth(db, entityId, iso)} is not one of this company's months: they run from ${getPeriodSettings(db, entityId).firstPeriod} to the current month`);
}

function map(r: Record<string, unknown>): EventRow {
  return {
    id: r.id as string, entityId: r.entity_id as string, rawJson: r.raw_json as string,
    aiEventType: (r.ai_event_type as string | null) ?? null,
    aiPurpose: (r.ai_purpose as string | null) ?? null,
    aiCounterparty: (r.ai_counterparty as string | null) ?? null,
    aiConfidence: (r.ai_confidence as number | null) ?? null,
    aiReasoning: (r.ai_reasoning as string | null) ?? null,
    finalEventType: (r.final_event_type as string | null) ?? null,
    finalPurpose: (r.final_purpose as string | null) ?? null,
    status: r.status as EventStatus,
    periodId: (r.period_id as string | null) ?? null,
  };
}

export function insertEvent(db: Db, e: { id: string; entityId: string; rawJson: string }, now: number): void {
  const { rawJson, eventTime, original } = normalizeEventTime(e.rawJson);
  const period = periodOfInstant(db, e.entityId, eventTime, now);
  if (!period) throw noPeriodForEvent(db, e.entityId, eventTime);
  db.prepare(
    `INSERT INTO events (id, entity_id, raw_json, event_time_original, status, period_id) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(e.id, e.entityId, rawJson, original, 'INGESTED', period.periodId);
}

export function getEvent(db: Db, id: string): EventRow | null {
  const r = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? map(r) : null;
}

export function listEvents(db: Db, entityId: string): EventRow[] {
  return (db.prepare('SELECT * FROM events WHERE entity_id = ? ORDER BY id').all(entityId) as Record<string, unknown>[]).map(map);
}

export function listEventsByPeriod(db: Db, entityId: string, periodId: string): EventRow[] {
  return (db.prepare('SELECT * FROM events WHERE entity_id = ? AND period_id = ? ORDER BY id').all(entityId, periodId) as Record<string, unknown>[]).map(map);
}

export function listByStatus(db: Db, entityId: string, status: EventStatus): EventRow[] {
  return (db.prepare('SELECT * FROM events WHERE entity_id = ? AND status = ? ORDER BY id').all(entityId, status) as Record<string, unknown>[]).map(map);
}

function current(db: Db, eventId: string): EventRow {
  const ev = getEvent(db, eventId);
  if (!ev) throw new Error(`EVENT_NOT_FOUND: ${eventId}`);
  return ev;
}

/** The ONLY write the ai/ layer is permitted to call. */
export function setAiSuggestion(
  db: Db, eventId: string,
  s: { aiEventType: string; aiPurpose: string; aiCounterparty: string | null; aiConfidence: number; aiReasoning: string; nextStatus: 'AUTO' | 'NEEDS_REVIEW' },
): void {
  const ev = current(db, eventId);
  assertEventTransition(ev.status, s.nextStatus);
  db.prepare(
    'UPDATE events SET ai_event_type=?, ai_purpose=?, ai_counterparty=?, ai_confidence=?, ai_reasoning=?, status=? WHERE id=?',
  ).run(s.aiEventType, s.aiPurpose, s.aiCounterparty, s.aiConfidence, s.aiReasoning, s.nextStatus, eventId);
}

export function setDecision(db: Db, eventId: string, d: { finalEventType: string; finalPurpose: string }): void {
  const ev = current(db, eventId);
  assertEventTransition(ev.status, 'APPROVED');
  db.prepare('UPDATE events SET final_event_type=?, final_purpose=?, status=? WHERE id=?')
    .run(d.finalEventType, d.finalPurpose, 'APPROVED', eventId);
}

export function markPosted(db: Db, eventId: string): void {
  const ev = current(db, eventId);
  assertEventTransition(ev.status, 'POSTED');
  db.prepare('UPDATE events SET status=? WHERE id=?').run('POSTED', eventId);
}
