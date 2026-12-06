import { randomBytes } from 'node:crypto';
import type { Db } from '../store/db.js';
import { sha256Hex } from './statements.js';

export const SESSION_COOKIE = 'sl_session';
export const SESSION_ABSOLUTE_MS = 7 * 24 * 3600_000;
export const SESSION_IDLE_MS = 12 * 3600_000;

/** The DB stores only sha256(token); the token itself lives only in the client cookie. */
export function createSession(db: Db, accountId: string, now: number): { token: string; expiresAt: number } {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = now + SESSION_ABSOLUTE_MS;
  db.prepare(
    'INSERT INTO session (id, account_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).run(sha256Hex(token), accountId, now, now, expiresAt);
  return { token, expiresAt };
}

export function resolveSession(db: Db, token: string, now: number): { accountId: string; email: string } | null {
  const id = sha256Hex(token);
  const r = db.prepare(
    `SELECT s.account_id AS accountId, a.email AS email, s.last_seen_at AS lastSeen, s.expires_at AS expiresAt
     FROM session s JOIN account a ON a.id = s.account_id WHERE s.id = ?`,
  ).get(id) as { accountId: string; email: string; lastSeen: number; expiresAt: number } | undefined;
  if (!r) return null;
  if (now >= r.expiresAt || now - r.lastSeen > SESSION_IDLE_MS) return null;
  db.prepare('UPDATE session SET last_seen_at = ? WHERE id = ?').run(now, id);
  return { accountId: r.accountId, email: r.email };
}

export function destroySession(db: Db, token: string): void {
  db.prepare('DELETE FROM session WHERE id = ?').run(sha256Hex(token));
}
