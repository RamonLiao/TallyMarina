import { randomBytes } from 'node:crypto';
import type { Db } from './db.js';
import type { IdentityClaims } from '../auth/ports.js';
import { ApiError } from '../http/errors.js';

export interface AuthChallengeRow {
  nonce: string; purpose: 'login' | 'bind' | 'action';
  accountId: string | null; entityId: string | null; action: string | null; target: string | null;
  bodySha256: string | null; address: string | null;
  expiresAt: number; consumedAt: number | null; createdAt: number;
}

export interface CredentialRow { address: string; kind: 'zklogin' | 'wallet'; addedAt: string }

const iso = (ms: number): string => new Date(ms).toISOString();

export function findOrCreateAccount(db: Db, claims: IdentityClaims, now: number): { id: string; email: string } {
  const email = claims.email.trim().toLowerCase();
  const bySubject = db.prepare(
    `SELECT a.id AS id, a.email AS email FROM login_identity li JOIN account a ON a.id = li.account_id
     WHERE li.provider = ? AND li.subject = ?`,
  ).get(claims.provider, claims.subject) as { id: string; email: string } | undefined;
  if (bySubject) return bySubject;
  let acc = db.prepare('SELECT id, email FROM account WHERE email = ?').get(email) as { id: string; email: string } | undefined;
  if (acc) {
    // A different subject of the same provider must never be linked into an existing account by email alone.
    const has = db.prepare('SELECT 1 FROM login_identity WHERE account_id = ? AND provider = ?').get(acc.id, claims.provider);
    if (has) throw new ApiError(409, 'IDENTITY_CONFLICT', 'this email already belongs to a different identity');
  } else {
    acc = { id: `acc_${randomBytes(8).toString('hex')}`, email };
    db.prepare('INSERT INTO account (id, email, created_at) VALUES (?, ?, ?)').run(acc.id, acc.email, iso(now));
  }
  db.prepare('INSERT INTO login_identity (provider, subject, account_id, created_at) VALUES (?, ?, ?, ?)')
    .run(claims.provider, claims.subject, acc.id, iso(now));
  return acc;
}

export function upsertCredential(
  db: Db, c: { accountId: string; address: string; kind: 'zklogin' | 'wallet' }, now: number,
): void {
  const active = db.prepare('SELECT account_id AS accountId FROM credential WHERE address = ? AND revoked_at IS NULL')
    .get(c.address) as { accountId: string } | undefined;
  if (active) {
    if (active.accountId !== c.accountId) {
      throw new ApiError(409, 'CREDENTIAL_IN_USE', 'address is already an active credential of another account');
    }
    return;
  }
  db.prepare('INSERT INTO credential (address, account_id, kind, added_at, revoked_at) VALUES (?, ?, ?, ?, NULL)')
    .run(c.address, c.accountId, c.kind, iso(now));
}

export function hasActiveCredential(db: Db, accountId: string, address: string): boolean {
  return db.prepare('SELECT 1 FROM credential WHERE account_id = ? AND address = ? AND revoked_at IS NULL')
    .get(accountId, address) !== undefined;
}

export function listCredentials(db: Db, accountId: string): CredentialRow[] {
  return db.prepare(
    `SELECT address, kind, added_at AS addedAt FROM credential
     WHERE account_id = ? AND revoked_at IS NULL ORDER BY added_at, rowid`,
  ).all(accountId) as CredentialRow[];
}

export function revokeCredential(db: Db, accountId: string, address: string, now: number): boolean {
  return db.prepare('UPDATE credential SET revoked_at = ? WHERE account_id = ? AND address = ? AND revoked_at IS NULL')
    .run(iso(now), accountId, address).changes === 1;
}

export function insertAuthChallenge(db: Db, r: AuthChallengeRow): void {
  db.prepare(
    `INSERT INTO auth_challenge (nonce, purpose, account_id, entity_id, action, target, body_sha256, address,
       expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.nonce, r.purpose, r.accountId, r.entityId, r.action, r.target, r.bodySha256, r.address,
    r.expiresAt, r.consumedAt, r.createdAt);
}

export function getOpenAuthChallenge(db: Db, nonce: string, now: number): AuthChallengeRow | null {
  const r = db.prepare(
    'SELECT * FROM auth_challenge WHERE nonce = ? AND consumed_at IS NULL AND expires_at > ?',
  ).get(nonce, now) as Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    nonce: r.nonce as string, purpose: r.purpose as AuthChallengeRow['purpose'],
    accountId: r.account_id as string | null, entityId: r.entity_id as string | null,
    action: r.action as string | null, target: r.target as string | null,
    bodySha256: r.body_sha256 as string | null, address: r.address as string | null,
    expiresAt: r.expires_at as number, consumedAt: null, createdAt: r.created_at as number,
  };
}

/** Challenge by nonce regardless of consumed/expired state, so a replay is distinguishable from a mismatch. */
export function getAuthChallenge(db: Db, nonce: string): AuthChallengeRow | null {
  const r = db.prepare('SELECT * FROM auth_challenge WHERE nonce = ?').get(nonce) as Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    nonce: r.nonce as string, purpose: r.purpose as AuthChallengeRow['purpose'],
    accountId: r.account_id as string | null, entityId: r.entity_id as string | null,
    action: r.action as string | null, target: r.target as string | null,
    bodySha256: r.body_sha256 as string | null, address: r.address as string | null,
    expiresAt: r.expires_at as number, consumedAt: r.consumed_at as number | null, createdAt: r.created_at as number,
  };
}

export function consumeAuthChallenge(db: Db, nonce: string, now: number): boolean {
  return db.prepare('UPDATE auth_challenge SET consumed_at = ? WHERE nonce = ? AND consumed_at IS NULL AND expires_at > ?')
    .run(now, nonce, now).changes === 1;
}
