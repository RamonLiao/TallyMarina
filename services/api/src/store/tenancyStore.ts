import { randomBytes } from 'node:crypto';
import type { Db } from './db.js';
import { insertEntity, setEntityPeriodSettings, type EntityRow } from './entityStore.js';
import { localDate } from '../period/calendar.js';
import { ensurePeriods } from '../period/store.js';
import { ApiError } from '../http/errors.js';

const iso = (ms: number): string => new Date(ms).toISOString();

/** Looked up from the database on every call — never cached, so removing a row takes effect on the next request. */
export function isMember(db: Db, entityId: string, accountId: string): boolean {
  return db.prepare('SELECT 1 FROM membership WHERE entity_id = ? AND account_id = ?').get(entityId, accountId) !== undefined;
}

export function addMember(db: Db, entityId: string, accountId: string, now: number): void {
  db.prepare('INSERT OR IGNORE INTO membership (entity_id, account_id, joined_at) VALUES (?, ?, ?)')
    .run(entityId, accountId, iso(now));
}

export function listEntitiesForAccount(db: Db, accountId: string): EntityRow[] {
  return (db.prepare(
    `SELECT e.id AS id, e.display_name AS displayName, e.chain_object_id AS chainObjectId,
            e.original_package_id AS originalPackageId
     FROM entities e JOIN membership m ON m.entity_id = e.id WHERE m.account_id = ? ORDER BY e.id`,
  ).all(accountId) as EntityRow[]);
}

export type MembershipAction = 'create' | 'invite' | 'accept' | 'revoke_invite' | 'remove' | 'leave';

export function logMembership(db: Db, entityId: string, action: MembershipAction, actor: string, subjectEmail: string, now: number): void {
  db.prepare('INSERT INTO membership_log (entity_id, action, actor, subject_email, at) VALUES (?, ?, ?, ?, ?)')
    .run(entityId, action, actor, subjectEmail, iso(now));
}

export function normalizeEmail(s: string): string { return s.trim().toLowerCase(); }

/** Normalises and validates an email taken from a request; anything that is not a plausible address is 400 VALIDATION. */
export function parseEmail(raw: unknown): string {
  const bad = () => new ApiError(400, 'VALIDATION', 'a valid email address is required');
  if (typeof raw !== 'string') throw bad();
  const email = normalizeEmail(raw);
  if (email.length === 0 || email.length > 254 || /[\s\p{Cc}]/u.test(email)) throw bad();
  const parts = email.split('@');
  if (parts.length !== 2 || parts[0] === '' || !parts[1]!.includes('.')) throw bad();
  return email;
}

/** Trimmed display name, 1-80 code points, no control characters; otherwise 400 VALIDATION. */
export function parseDisplayName(raw: unknown): string {
  const bad = () => new ApiError(400, 'VALIDATION', 'displayName must be 1-80 characters without control characters');
  if (typeof raw !== 'string') throw bad();
  const name = raw.trim();
  const len = [...name].length;
  if (len < 1 || len > 80 || /\p{Cc}/u.test(name)) throw bad();
  return name;
}

const DEFAULT_TIMEZONE = 'Asia/Taipei';

/**
 * Company, its creator's membership, its period settings and rows, and the `create` log row are one transaction;
 * a company created here has no chain. Its first month is the month of creation on its own clock.
 */
export function createEntity(db: Db, displayName: string, creator: { accountId: string; email: string }, now: number): EntityRow {
  const row: EntityRow = {
    id: `ent_${randomBytes(8).toString('hex')}`, displayName: parseDisplayName(displayName),
    chainObjectId: null, originalPackageId: null,
  };
  db.transaction(() => {
    insertEntity(db, row);
    setEntityPeriodSettings(db, row.id, {
      timezone: DEFAULT_TIMEZONE, firstPeriod: localDate(now, DEFAULT_TIMEZONE).slice(0, 7), fiscalYearStartMonth: 1,
    });
    ensurePeriods(db, row.id, now);
    addMember(db, row.id, creator.accountId, now);
    logMembership(db, row.id, 'create', creator.email, creator.email, now);
  })();
  return row;
}

export function listMembers(db: Db, entityId: string): { accountId: string; email: string; joinedAt: string }[] {
  return db.prepare(
    `SELECT m.account_id AS accountId, a.email AS email, m.joined_at AS joinedAt
     FROM membership m JOIN account a ON a.id = m.account_id WHERE m.entity_id = ? ORDER BY m.joined_at, m.account_id`,
  ).all(entityId) as { accountId: string; email: string; joinedAt: string }[];
}

/**
 * Removes `accountId` from the company named in the path. The account must be a CURRENT member of THAT company
 * (otherwise 404 MEMBER_NOT_FOUND, same as a random id), and the last member can never be removed. Count and delete
 * share one transaction so the lower bound holds.
 */
export function removeMember(db: Db, entityId: string, accountId: string, actorEmail: string, now: number): void {
  db.transaction(() => {
    const target = db.prepare(
      `SELECT a.email AS email FROM membership m JOIN account a ON a.id = m.account_id WHERE m.entity_id = ? AND m.account_id = ?`,
    ).get(entityId, accountId) as { email: string } | undefined;
    if (!target) throw new ApiError(404, 'MEMBER_NOT_FOUND', `no member ${accountId}`);
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM membership WHERE entity_id = ?').get(entityId) as { n: number };
    if (n <= 1) throw new ApiError(409, 'LAST_MEMBER', 'a company must keep at least one member');
    db.prepare('DELETE FROM membership WHERE entity_id = ? AND account_id = ?').run(entityId, accountId);
    logMembership(db, entityId, target.email === actorEmail ? 'leave' : 'remove', actorEmail, target.email, now);
  })();
}
