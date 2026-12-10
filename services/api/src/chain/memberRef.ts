import { createHash } from 'node:crypto';

/**
 * The member code written on chain for one person of one company: sha256 of a fixed prefix + company id + account id.
 * No email appears on chain and the same person has a different code in every company.
 */
export function deriveMemberRef(entityId: string, accountId: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(Buffer.from(`subledger:member:v1:${entityId}:${accountId}`, 'utf8')).digest());
}
