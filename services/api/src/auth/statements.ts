import { createHash } from 'node:crypto';

export function buildLoginStatement(i: { nonce: string; expiresAt: number }): string {
  return [
    'Sui Agentic Subledger — sign in',
    'version: 1',
    `nonce: ${i.nonce}`,
    `expires: ${new Date(i.expiresAt).toISOString()}`,
  ].join('\n');
}

export function buildBindStatement(i: { email: string; address: string; nonce: string; expiresAt: number }): string {
  return [
    'Sui Agentic Subledger — bind signing credential',
    'version: 1',
    `account: ${i.email}`,
    `address: ${i.address}`,
    `nonce: ${i.nonce}`,
    `expires: ${new Date(i.expiresAt).toISOString()}`,
  ].join('\n');
}

export function buildActionStatement(i: {
  entityId: string; action: string; target: string; bodySha256: string; nonce: string; expiresAt: number;
}): string {
  return [
    'Sui Agentic Subledger — action approval',
    'version: 1',
    `entity: ${i.entityId}`,
    `action: ${i.action}`,
    `target: ${i.target}`,
    `body-sha256: ${i.bodySha256}`,
    `nonce: ${i.nonce}`,
    `expires: ${new Date(i.expiresAt).toISOString()}`,
  ].join('\n');
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])]));
  }
  return v;
}

/** JSON with object keys recursively sorted (array order preserved). */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(sortKeys(v));
}

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}
