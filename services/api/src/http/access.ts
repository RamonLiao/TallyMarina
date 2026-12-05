import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Db } from '../store/db.js';
import type { AuthDeps } from '../auth/ports.js';
import { getEntity } from '../store/entityStore.js';
import { getEvent } from '../store/eventStore.js';
import { getProposal } from '../store/proposalStore.js';
import { isMember } from '../store/tenancyStore.js';
import { makeGetSessionFromRequest } from './authRoutes.js';
import {
  ApiError, entityNotFound, eventNotFound, exceptionNotFound, proposalNotFound,
} from './errors.js';

export type EntityResolution = { entityId: string | null; notFound: () => ApiError };
export type EntityResolver = (req: FastifyRequest, db: Db) => EntityResolution;
export type Access =
  | { kind: 'public' }
  | { kind: 'account' }
  | { kind: 'entity'; from: EntityResolver };

declare module 'fastify' {
  interface FastifyRequest { auth: { accountId: string; email: string } | null; entityId: string | null }
  interface FastifyContextConfig { access?: Access }
}

export const publicAccess: Access = { kind: 'public' };
export const accountAccess: Access = { kind: 'account' };
export function entityAccess(from: EntityResolver): Access { return { kind: 'entity', from }; }

function str(v: unknown): string | null { return typeof v === 'string' && v.length > 0 ? v : null; }

/** Company id carried in the path. */
export function fromParam(name: string): EntityResolver {
  return (req, db) => {
    const id = str((req.params as Record<string, unknown> | undefined)?.[name]) ?? '';
    return { entityId: getEntity(db, id)?.id ?? null, notFound: () => entityNotFound(id) };
  };
}

/** Company id in the query string; absent -> 400, same as GET /policy/history always did. */
export function fromQuery(name: string): EntityResolver {
  return (req, db) => {
    const id = str((req.query as Record<string, unknown> | undefined)?.[name]);
    if (id === null) throw new ApiError(400, 'VALIDATION', `${name} query param is required`);
    return { entityId: getEntity(db, id)?.id ?? null, notFound: () => entityNotFound(id) };
  };
}

/** Company id in the JSON body; absent or not a string -> 400 VALIDATION, as the body schema already answered. */
export function fromBody(name: string): EntityResolver {
  return (req, db) => {
    const body = req.body;
    const raw = body !== null && typeof body === 'object' ? (body as Record<string, unknown>)[name] : undefined;
    const id = str(raw);
    if (id === null) throw new ApiError(400, 'VALIDATION', `${name} is required`);
    return { entityId: getEntity(db, id)?.id ?? null, notFound: () => entityNotFound(id) };
  };
}

/** Company owning the event named in the path. */
export function fromEventParam(name: string): EntityResolver {
  return (req, db) => {
    const id = String((req.params as Record<string, unknown> | undefined)?.[name] ?? '');
    return { entityId: getEvent(db, id)?.entityId ?? null, notFound: () => eventNotFound(id) };
  };
}

/** Company owning the event inside a `category:eventId` exception id. */
export function fromExceptionParam(name: string): EntityResolver {
  return (req, db) => {
    const raw = String((req.params as Record<string, unknown> | undefined)?.[name] ?? '');
    let decoded: string;
    try { decoded = decodeURIComponent(raw); } catch { throw new ApiError(400, 'VALIDATION', 'exceptionId must be category:eventId'); }
    const sep = decoded.indexOf(':');
    if (sep < 0) throw new ApiError(400, 'VALIDATION', 'exceptionId must be category:eventId');
    const eventId = decoded.slice(sep + 1);
    return { entityId: getEvent(db, eventId)?.entityId ?? null, notFound: () => exceptionNotFound(eventId) };
  };
}

/** Company owning the triage proposal named in the path (plain decimal ids only). */
export function fromProposalParam(name: string): EntityResolver {
  return (req, db) => {
    const id = String((req.params as Record<string, unknown> | undefined)?.[name] ?? '');
    const p = /^\d+$/.test(id) ? getProposal(db, Number(id)) : null;
    return { entityId: p?.entityId ?? null, notFound: () => proposalNotFound(id) };
  };
}

function isPreflight(method: string | string[], url: string): boolean {
  return method === 'OPTIONS' && url === '/*';
}

/**
 * Default-deny route access. Must be installed before the first route is registered:
 * - onRoute: a route with no `config.access` makes the app refuse to start (HEAD, which Fastify derives
 *   from GET and which carries the GET's config, and the single `OPTIONS /*` preflight are exempt).
 * - preHandler: public passes; everything else needs a session; entity routes also need membership,
 *   looked up in the database on every request. Anything not recognised is refused.
 */
export function installAccessControl(app: FastifyInstance, deps: { db: Db; auth: AuthDeps }): void {
  const { db, auth } = deps;
  const getSession = makeGetSessionFromRequest(db, auth);
  app.decorateRequest('auth', null);
  app.decorateRequest('entityId', null);

  app.addHook('onRoute', (routeOptions) => {
    const method = routeOptions.method;
    if (method === 'HEAD' || isPreflight(method, routeOptions.url)) return;
    if (routeOptions.config?.access === undefined) {
      throw new Error(`route ${String(method)} ${routeOptions.url} has no access declaration`);
    }
  });

  app.addHook('preHandler', async (req) => {
    // Fastify runs root preHandlers for its not-found handler too. is404 is true exactly when the matched
    // context has no route url (no registered route matched); every registered route has one, so a matched
    // route with a missing declaration still falls through to the refusal below.
    if (req.is404) return;
    const access = req.routeOptions.config.access;
    if (access === undefined) {
      if (isPreflight(req.method, req.routeOptions.url ?? '')) return;
      throw new ApiError(500, 'INTERNAL', 'route has no access declaration');
    }
    if (access.kind === 'public') return;
    if (access.kind !== 'account' && access.kind !== 'entity') {
      throw new ApiError(500, 'INTERNAL', 'unknown access declaration');
    }
    const session = getSession(req);
    if (!session) throw new ApiError(401, 'UNAUTHENTICATED', 'login required');
    req.auth = { accountId: session.accountId, email: session.email };
    if (access.kind === 'account') return;
    const r = access.from(req, db);
    if (r.entityId === null || !isMember(db, r.entityId, session.accountId)) throw r.notFound();
    req.entityId = r.entityId;
  });
}
