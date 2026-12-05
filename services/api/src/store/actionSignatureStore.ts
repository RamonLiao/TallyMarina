import { randomBytes } from 'node:crypto';
import type { Db } from './db.js';

export interface ActionSignatureRow {
  id: string; entityId: string; accountId: string; credentialAddress: string; scheme: string;
  action: string; target: string; statement: string; signature: string; nonce: string; verifiedAt: number;
}

export function insertActionSignature(db: Db, r: Omit<ActionSignatureRow, 'id'>): string {
  const id = `asig_${randomBytes(8).toString('hex')}`;
  db.prepare(
    `INSERT INTO action_signature (id, entity_id, account_id, credential_address, scheme, action, target,
       statement, signature, nonce, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, r.entityId, r.accountId, r.credentialAddress, r.scheme, r.action, r.target,
    r.statement, r.signature, r.nonce, r.verifiedAt);
  return id;
}
