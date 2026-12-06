import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import type { Db } from '../store/db.js';
import type { AuthDeps } from './ports.js';
import { ApiError, toEnvelope } from '../http/errors.js';
import { parseAddress } from '../http/authRoutes.js';
import { buildActionStatement, canonicalJson, sha256Hex } from './statements.js';
import {
  insertAuthChallenge, getAuthChallenge, consumeAuthChallenge, hasActiveCredential,
} from '../store/authStore.js';
import { insertActionSignature } from '../store/actionSignatureStore.js';

export type SignedSpec = { action: string; target: (req: FastifyRequest) => string };

declare module 'fastify' {
  interface FastifyContextConfig { signed?: SignedSpec }
}

/** How long a prepared approval statement stays signable. */
export const ACTION_CHALLENGE_TTL_MS = 5 * 60 * 1000;

interface Proof {
  nonce: string; accountId: string; entityId: string; action: string; target: string;
  statement: string; signature: string; address: string; scheme: string; verifiedAt: number;
}

// Server-side state per request; never read from client input.
const proofs = new WeakMap<FastifyRequest, Proof>();
const prepared = new WeakSet<FastifyRequest>();
const committed = new WeakSet<FastifyRequest>();

const MAX_BODY_DEPTH = 64;

/**
 * The body hash is taken over canonicalJson(parsed body). JSON.stringify turns a number that JSON cannot carry (1e999
 * parses to Infinity) into null, so such a body would hash like one that says null while the handler would see Infinity;
 * and a very deep body would overflow the recursive canonicaliser. Both are refused before anything is hashed or stored.
 * Iterative on purpose: the check itself must survive the input it guards against.
 */
function assertSignableBody(body: unknown): void {
  const stack: Array<[unknown, number]> = [[body, 0]];
  while (stack.length > 0) {
    const [v, depth] = stack.pop()!;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new ApiError(400, 'VALIDATION', 'body contains a number that cannot be signed');
      continue;
    }
    if (v === null || typeof v !== 'object') continue;
    if (depth >= MAX_BODY_DEPTH) throw new ApiError(400, 'VALIDATION', 'body is nested too deeply to sign');
    for (const child of Object.values(v)) stack.push([child, depth + 1]);
  }
}

function header(req: FastifyRequest, name: string): string | null {
  const v = req.headers[name];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Consumes the approval nonce and stores the signature as audit evidence. MUST run inside the handler's own
 * write `db.transaction`, so the evidence and the action commit or roll back together.
 */
export function commitActionSignature(db: Db, req: FastifyRequest): void {
  const p = proofs.get(req);
  if (!p) throw new Error('commitActionSignature called on a request with no verified approval');
  if (!consumeAuthChallenge(db, p.nonce, p.verifiedAt)) {
    throw new ApiError(409, 'ACTION_NONCE_USED', 'approval nonce already used or expired');
  }
  insertActionSignature(db, {
    entityId: p.entityId, accountId: p.accountId, credentialAddress: p.address, scheme: p.scheme,
    action: p.action, target: p.target, statement: p.statement, signature: p.signature,
    nonce: p.nonce, verifiedAt: p.verifiedAt,
  });
  committed.add(req);
}

/**
 * Must be installed right after installAccessControl and before any route is registered: Fastify runs root
 * preHandlers in registration order, so the signature step only ever sees requests the access step let through
 * (unauthenticated -> 401 and non-member -> not-found happen before any challenge is written or checked).
 */
export function installActionSignatures(app: FastifyInstance, deps: { db: Db; auth: AuthDeps }): void {
  const { db, auth } = deps;

  app.addHook('onRoute', (o) => {
    const signed = o.config?.signed;
    if (signed !== undefined && o.config?.access?.kind !== 'entity') {
      throw new Error(`signed route ${String(o.method)} ${o.url} must have entity access`);
    }
  });

  app.addHook('preHandler', async (req, reply) => {
    if (req.is404) return;
    const spec = req.routeOptions.config.signed;
    if (spec === undefined) return;
    // The access hook ran first; these are an invariant, not a user-reachable branch.
    if (!req.auth || !req.entityId) throw new ApiError(500, 'INTERNAL', 'signed route reached without access resolution');
    const entityId = req.entityId;
    const accountId = req.auth.accountId;
    const action = spec.action;
    const target = spec.target(req);
    assertSignableBody(req.body);
    const bodySha256 = sha256Hex(canonicalJson(req.body ?? {}));
    const now = auth.now();

    const prepareHdr = header(req, 'x-action-prepare');
    const nonce = header(req, 'x-action-nonce');
    const signature = header(req, 'x-action-signature');
    const addressRaw = header(req, 'x-action-address');
    const anySig = nonce !== null || signature !== null || addressRaw !== null;

    if (!anySig) {
      if (prepareHdr !== '1') throw new ApiError(401, 'ACTION_SIGNATURE_REQUIRED', 'this action must be signed');
      const newNonce = randomBytes(16).toString('hex');
      const expiresAt = now + ACTION_CHALLENGE_TTL_MS;
      insertAuthChallenge(db, {
        nonce: newNonce, purpose: 'action', accountId, entityId, action, target, bodySha256,
        address: null, expiresAt, consumedAt: null, createdAt: now,
      });
      prepared.add(req);
      await reply.code(200).send({
        nonce: newNonce, statement: buildActionStatement({ entityId, action, target, bodySha256, nonce: newNonce, expiresAt }), expiresAt,
      });
      return reply;
    }
    if (prepareHdr !== null) throw new ApiError(400, 'VALIDATION', 'x-action-prepare cannot be combined with signature headers');
    if (nonce === null || signature === null || addressRaw === null) {
      throw new ApiError(400, 'VALIDATION', 'x-action-nonce, x-action-signature and x-action-address are all required');
    }
    const address = parseAddress(addressRaw);

    const ch = getAuthChallenge(db, nonce);
    const mismatch = () => new ApiError(400, 'ACTION_CHALLENGE_MISMATCH', 'approval challenge does not match this request');
    if (!ch || ch.purpose !== 'action' || ch.accountId !== accountId || ch.entityId !== entityId
      || ch.action !== action || ch.target !== target || ch.bodySha256 !== bodySha256) throw mismatch();
    if (ch.consumedAt !== null) throw new ApiError(409, 'ACTION_NONCE_USED', 'approval nonce already used');
    if (ch.expiresAt <= now) throw mismatch();

    if (!hasActiveCredential(db, accountId, address)) {
      throw new ApiError(403, 'CREDENTIAL_NOT_BOUND', 'address is not an active signing credential of this account');
    }
    const statement = buildActionStatement({ entityId, action, target, bodySha256, nonce: ch.nonce, expiresAt: ch.expiresAt });
    let ok: boolean;
    try {
      ok = await auth.signatures.isValid(new TextEncoder().encode(statement), signature, address);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(503, 'SIGNATURE_VERIFY_UNAVAILABLE', 'signature verification unavailable');
    }
    if (!ok) throw new ApiError(401, 'INVALID_SIGNATURE', 'signature verification failed');
    proofs.set(req, {
      nonce: ch.nonce, accountId, entityId, action, target, statement, signature,
      address: normalizeSuiAddress(address), scheme: auth.signatures.schemeOf(signature), verifiedAt: now,
    });
  });

  // A signed route that answers success without recording the approval is a wiring bug: fail it loudly.
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.is404) return payload;
    if (req.routeOptions.config.signed === undefined) return payload;
    if (reply.statusCode >= 300 || prepared.has(req) || committed.has(req)) return payload;
    req.log.error({ url: req.url }, 'signed route answered success without commitActionSignature');
    reply.code(500).type('application/json; charset=utf-8');
    return JSON.stringify(toEnvelope('ACTION_SIGNATURE_NOT_COMMITTED', 'approval was not recorded'));
  });
}
