import { randomBytes } from 'node:crypto';
import type { Db } from './db.js';
import { ApiError } from '../http/errors.js';
import { addMember, logMembership, normalizeEmail, parseEmail } from './tenancyStore.js';

const iso = (ms: number): string => new Date(ms).toISOString();

export interface InvitationRow { id: string; email: string; invitedBy: string; createdAt: string }

export function listOpenInvitations(db: Db, entityId: string): InvitationRow[] {
  return db.prepare(
    `SELECT id, email, invited_by AS invitedBy, created_at AS createdAt FROM invitation
     WHERE entity_id = ? AND accepted_at IS NULL AND revoked_at IS NULL ORDER BY created_at, id`,
  ).all(entityId) as InvitationRow[];
}

const hasOpenInvitation = (db: Db, entityId: string, email: string): boolean =>
  db.prepare('SELECT 1 FROM invitation WHERE entity_id = ? AND email = ? AND accepted_at IS NULL AND revoked_at IS NULL').get(entityId, email) !== undefined;
const hasAnyInvitation = (db: Db, entityId: string, email: string): boolean =>
  db.prepare('SELECT 1 FROM invitation WHERE entity_id = ? AND email = ?').get(entityId, email) !== undefined;
const isMemberEmail = (db: Db, entityId: string, email: string): boolean =>
  db.prepare('SELECT 1 FROM membership m JOIN account a ON a.id = m.account_id WHERE m.entity_id = ? AND a.email = ?').get(entityId, email) !== undefined;

/**
 * Invites `rawEmail` to the company: always an open invitation, never a direct membership, and nothing here looks at
 * whether the email has an account — the response is identical either way. The invitation takes effect when that
 * email's account next logs in or lists its companies (acceptInvitationsForEmail).
 */
export function createInvitation(db: Db, entityId: string, rawEmail: string, actorEmail: string, now: number): 'invited' {
  const email = parseEmail(rawEmail);
  db.transaction(() => {
    if (email === normalizeEmail(actorEmail) || isMemberEmail(db, entityId, email) || hasOpenInvitation(db, entityId, email)) {
      throw new ApiError(409, 'ALREADY_INVITED', 'that email is already a member or has an open invitation');
    }
    db.prepare('INSERT INTO invitation (id, entity_id, email, invited_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(`inv_${randomBytes(8).toString('hex')}`, entityId, email, actorEmail, iso(now));
    logMembership(db, entityId, 'invite', actorEmail, email, now);
  })();
  return 'invited';
}

/** Revokes an OPEN invitation of the company named in the path; any other id (other company, accepted, revoked) is 404. */
export function revokeInvitation(db: Db, entityId: string, invitationId: string, actorEmail: string, now: number): void {
  db.transaction(() => {
    const inv = db.prepare(
      'SELECT email FROM invitation WHERE id = ? AND entity_id = ? AND accepted_at IS NULL AND revoked_at IS NULL',
    ).get(invitationId, entityId) as { email: string } | undefined;
    if (!inv) throw new ApiError(404, 'INVITATION_NOT_FOUND', `no open invitation ${invitationId}`);
    db.prepare('UPDATE invitation SET revoked_at = ? WHERE id = ? AND entity_id = ?').run(iso(now), invitationId, entityId);
    logMembership(db, entityId, 'revoke_invite', actorEmail, inv.email, now);
  })();
}

/** Runs inside the login transaction: every open invitation for this email becomes a membership. Idempotent. Returns how many were accepted. */
export function acceptInvitationsForEmail(db: Db, accountId: string, rawEmail: string, now: number): number {
  const email = normalizeEmail(rawEmail);
  const open = db.prepare(
    'SELECT id, entity_id AS entityId FROM invitation WHERE email = ? AND accepted_at IS NULL AND revoked_at IS NULL ORDER BY created_at, id',
  ).all(email) as { id: string; entityId: string }[];
  for (const inv of open) {
    addMember(db, inv.entityId, accountId, now);
    db.prepare('UPDATE invitation SET accepted_at = ? WHERE id = ?').run(iso(now), inv.id);
    logMembership(db, inv.entityId, 'accept', email, email, now);
  }
  return open.length;
}

/**
 * Demo company: each configured email is invited at most ONCE per company — skipped when it is a member or when ANY
 * invitation row exists for it (open, accepted or revoked), so a later removal or revocation survives a restart.
 */
export function seedDemoMembers(db: Db, entityId: string, emails: string[], now: number): void {
  db.transaction(() => {
    for (const raw of emails) {
      const email = normalizeEmail(raw);
      if (email === '' || isMemberEmail(db, entityId, email) || hasAnyInvitation(db, entityId, email)) continue;
      db.prepare('INSERT INTO invitation (id, entity_id, email, invited_by, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(`inv_${randomBytes(8).toString('hex')}`, entityId, email, 'seed', iso(now));
      logMembership(db, entityId, 'invite', 'seed', email, now);
    }
  })();
}
