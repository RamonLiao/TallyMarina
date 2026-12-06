import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { registerRoutes, type RouteDeps } from './http/routes.js';
import { ApiError } from './http/errors.js';
import { installAccessControl } from './http/access.js';
import { installActionSignatures } from './auth/actionSignature.js';

export interface AppDeps extends Omit<RouteDeps, 'cookieSecure'> {
  webOrigins: string[];
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Builds the Fastify app: cookie plugin, origin allow-list + CORS, routes. Does not listen or seed. */
export function buildApp(deps: AppDeps): FastifyInstance {
  const { webOrigins, ...routeDeps } = deps;
  const allowed = new Set(webOrigins);
  const app = Fastify({ logger: process.env.VITEST === undefined });
  // Before ANY route is registered (including the preflight below), so no route can slip in ahead of the guard.
  installAccessControl(app, { db: deps.db, auth: deps.auth });
  // Registered second on purpose: the signature preHandler must run after the access preHandler.
  installActionSignatures(app, { db: deps.db, auth: deps.auth });
  void app.register(cookie);
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (!origin) return;
    if (allowed.has(origin)) {
      reply.header('access-control-allow-origin', origin);
      reply.header('access-control-allow-credentials', 'true');
      reply.header('access-control-allow-headers', 'content-type,x-action-prepare,x-action-nonce,x-action-signature,x-action-address');
      reply.header('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      reply.header('vary', 'Origin');
      return;
    }
    if (!SAFE_METHODS.has(req.method)) {
      throw new ApiError(403, 'ORIGIN_NOT_ALLOWED', 'origin not allowed');
    }
  });
  app.options('/*', async (_req, reply) => reply.code(204).send());
  const cookieSecure = webOrigins.length > 0 && webOrigins.every((o) => o.startsWith('https://'));
  registerRoutes(app, { ...routeDeps, cookieSecure });
  return app;
}
