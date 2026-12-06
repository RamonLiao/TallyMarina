import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { isValidSuiAddress, normalizeSuiAddress } from '@mysten/sui/utils';
import type { Db } from '../store/db.js';
import type { AuthDeps } from '../auth/ports.js';
import { ApiError } from './errors.js';
import { publicAccess, accountAccess } from './access.js';
import { CHALLENGE_TTL_MS } from '../onboarding/constants.js';
import { buildLoginStatement, buildBindStatement } from '../auth/statements.js';
import { SESSION_COOKIE, SESSION_ABSOLUTE_MS, createSession, resolveSession, destroySession } from '../auth/session.js';
import {
  findOrCreateAccount, upsertCredential, listCredentials, revokeCredential,
  insertAuthChallenge, getOpenAuthChallenge, consumeAuthChallenge,
} from '../store/authStore.js';
import { acceptInvitationsForEmail } from '../store/invitationStore.js';

export interface AuthRouteDeps { db: Db; auth: AuthDeps; cookieSecure: boolean }
export type SessionInfo = { accountId: string; email: string };

/** Resolves the session named by the request cookie, or null. Later tasks reuse this for route guards. */
export function makeGetSessionFromRequest(db: Db, auth: AuthDeps) {
  return (req: FastifyRequest): SessionInfo | null => {
    const token = req.cookies[SESSION_COOKIE];
    if (!token) return null;
    return resolveSession(db, token, auth.now());
  };
}

const loginBody = z.object({ jwt: z.string().min(1), nonce: z.string().min(1), signature: z.string().min(1) }).strict();
const addressBody = z.object({ address: z.string().min(1) }).strict();
const bindBody = z.object({ address: z.string().min(1), nonce: z.string().min(1), signature: z.string().min(1) }).strict();

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new ApiError(400, 'VALIDATION', 'invalid request body');
  return r.data;
}

export function parseAddress(raw: string): string {
  if (!isValidSuiAddress(normalizeSuiAddress(raw))) throw new ApiError(400, 'VALIDATION', 'invalid sui address');
  return normalizeSuiAddress(raw);
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  const { db, auth, cookieSecure } = deps;
  const getSession = makeGetSessionFromRequest(db, auth);
  const requireSession = (req: FastifyRequest): SessionInfo => {
    const s = getSession(req);
    if (!s) throw new ApiError(401, 'UNAUTHENTICATED', 'login required');
    return s;
  };
  const invalidChallenge = () => new ApiError(401, 'CHALLENGE_INVALID', 'challenge missing, expired, or already used');
  const invalidSignature = () => new ApiError(401, 'INVALID_SIGNATURE', 'signature verification failed');

  // Environmental verifier failure is 503, never "invalid" and never success.
  async function signatureOk(statement: string, signature: string, address: string): Promise<boolean> {
    try {
      return await auth.signatures.isValid(new TextEncoder().encode(statement), signature, address);
    } catch {
      throw new ApiError(503, 'SIGNATURE_VERIFY_UNAVAILABLE', 'signature verification unavailable');
    }
  }

  app.post('/auth/login-challenge', { config: { access: publicAccess } }, async () => {
    const now = auth.now();
    const nonce = randomBytes(16).toString('hex');
    const expiresAt = now + CHALLENGE_TTL_MS;
    insertAuthChallenge(db, {
      nonce, purpose: 'login', accountId: null, entityId: null, action: null, target: null,
      bodySha256: null, address: null, expiresAt, consumedAt: null, createdAt: now,
    });
    return { nonce, statement: buildLoginStatement({ nonce, expiresAt }), expiresAt };
  });

  app.post('/auth/login', { config: { access: publicAccess } }, async (req, reply) => {
    const body = parse(loginBody, req.body);
    const claims = await auth.idToken.verify(body.jwt);
    const now = auth.now();
    const ch = getOpenAuthChallenge(db, body.nonce, now);
    if (!ch || ch.purpose !== 'login') throw invalidChallenge();
    // The address is whatever the token resolves to — never a client-supplied value.
    const address = normalizeSuiAddress(await auth.zkAddress.resolve(body.jwt));
    const statement = buildLoginStatement({ nonce: ch.nonce, expiresAt: ch.expiresAt });
    if (!(await signatureOk(statement, body.signature, address))) throw invalidSignature();
    const result = db.transaction(() => {
      if (!consumeAuthChallenge(db, ch.nonce, now)) throw invalidChallenge();
      const account = findOrCreateAccount(db, claims, now);
      upsertCredential(db, { accountId: account.id, address, kind: 'zklogin' }, now);
      acceptInvitationsForEmail(db, account.id, account.email, now);
      return { account, session: createSession(db, account.id, now) };
    })();
    reply.setCookie(SESSION_COOKIE, result.session.token, {
      httpOnly: true, sameSite: 'lax', path: '/', secure: cookieSecure, maxAge: SESSION_ABSOLUTE_MS / 1000,
    });
    return { account: result.account };
  });

  app.post('/auth/logout', { config: { access: accountAccess } }, async (req, reply) => {
    requireSession(req);
    destroySession(db, req.cookies[SESSION_COOKIE]!);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.code(204).send();
  });

  app.get('/auth/me', { config: { access: accountAccess } }, async (req) => {
    const s = requireSession(req);
    return {
      account: { id: s.accountId, email: s.email },
      credentials: listCredentials(db, s.accountId),
    };
  });

  app.post('/auth/credentials/challenge', { config: { access: accountAccess } }, async (req) => {
    const s = requireSession(req);
    const address = parseAddress(parse(addressBody, req.body).address);
    const now = auth.now();
    const nonce = randomBytes(16).toString('hex');
    const expiresAt = now + CHALLENGE_TTL_MS;
    insertAuthChallenge(db, {
      nonce, purpose: 'bind', accountId: s.accountId, entityId: null, action: null, target: null,
      bodySha256: null, address, expiresAt, consumedAt: null, createdAt: now,
    });
    return { nonce, statement: buildBindStatement({ email: s.email, address, nonce, expiresAt }), expiresAt };
  });

  app.post('/auth/credentials', { config: { access: accountAccess } }, async (req, reply) => {
    const s = requireSession(req);
    const body = parse(bindBody, req.body);
    const address = parseAddress(body.address);
    const now = auth.now();
    const ch = getOpenAuthChallenge(db, body.nonce, now);
    if (!ch || ch.purpose !== 'bind' || ch.accountId !== s.accountId || ch.address !== address) throw invalidChallenge();
    const statement = buildBindStatement({ email: s.email, address, nonce: ch.nonce, expiresAt: ch.expiresAt });
    if (!(await signatureOk(statement, body.signature, address))) throw invalidSignature();
    db.transaction(() => {
      if (!consumeAuthChallenge(db, ch.nonce, now)) throw invalidChallenge();
      upsertCredential(db, { accountId: s.accountId, address, kind: 'wallet' }, now);
    })();
    return reply.code(201).send({ address, kind: 'wallet' });
  });

  app.delete<{ Params: { address: string } }>('/auth/credentials/:address', { config: { access: accountAccess } }, async (req, reply) => {
    const s = requireSession(req);
    const address = normalizeSuiAddress(req.params.address);
    if (!revokeCredential(db, s.accountId, address, auth.now())) {
      throw new ApiError(404, 'CREDENTIAL_NOT_FOUND', 'no active credential with that address');
    }
    return reply.code(204).send();
  });
}
