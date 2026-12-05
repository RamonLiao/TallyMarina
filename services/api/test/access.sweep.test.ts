import { describe, it, expect, vi, beforeAll } from 'vitest';

// Collect every route Fastify registers for any app built in this file (the guard itself must not be the collector).
const collected: { method: string; url: string }[] = [];
vi.mock('fastify', async (importOriginal) => {
  const mod = (await importOriginal()) as { default: (...a: unknown[]) => { addHook: (n: string, f: (r: { method: string | string[]; url: string }) => void) => void } };
  const factory = (...a: unknown[]) => {
    const app = mod.default(...a);
    app.addHook('onRoute', (r) => {
      for (const method of Array.isArray(r.method) ? r.method : [r.method]) collected.push({ method, url: r.url });
    });
    return app;
  };
  return { ...mod, default: factory };
});

import Fastify from 'fastify';
import { buildApp } from '../src/app.js';
import { registerRoutes } from '../src/http/routes.js';
import { buildTestApp, testDeps } from './helpers/app.js';

const PUBLIC = new Set(['POST /auth/login-challenge', 'POST /auth/login']);
const fillParams = (url: string) => url.replace(/:[A-Za-z]+/g, 'x');

describe('route access sweep', () => {
  let app: Awaited<ReturnType<typeof buildTestApp>>;
  let routes: { method: string; url: string }[];
  beforeAll(async () => {
    collected.length = 0;
    app = await buildTestApp();
    routes = [...collected];
  });

  it('every registered route except the public list answers 401 without a session', async () => {
    expect(routes.length).toBeGreaterThanOrEqual(44);
    let checked = 0;
    for (const r of routes) {
      if (PUBLIC.has(`${r.method} ${r.url}`) || r.method === 'OPTIONS' || r.method === 'HEAD') continue;
      const res = await app.rawInject({ method: r.method as 'GET', url: fillParams(r.url), payload: {} });
      expect([r.method, r.url, res.statusCode]).toEqual([r.method, r.url, 401]);
      expect(res.json()).toEqual({ error: { code: 'UNAUTHENTICATED', message: 'login required' } });
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(49);
  });

  it('only the two login routes are public', async () => {
    const declared = routes.filter((r) => r.method !== 'OPTIONS' && r.method !== 'HEAD');
    for (const key of PUBLIC) expect(declared.map((r) => `${r.method} ${r.url}`)).toContain(key);
    const res = await app.rawInject({ method: 'POST', url: '/auth/login-challenge' });
    expect(res.statusCode).toBe(200);
  });

  it('refuses to start with a route that has no access declaration', async () => {
    const fresh = buildApp(testDeps());
    const attempt = async () => { fresh.get('/undeclared', async () => 'x'); await fresh.ready(); };
    await expect(attempt()).rejects.toThrow(/no access declaration/);
  });

  it('HEAD of a protected GET is guarded like the GET (the HEAD exemption is only from the declaration check)', async () => {
    const res = await app.rawInject({ method: 'HEAD', url: '/entities' });
    expect(res.statusCode).toBe(401);
    const entity = await app.rawInject({ method: 'HEAD', url: '/entities/acme:pilot-001/journal' });
    expect(entity.statusCode).toBe(401);
  });

  it('the CORS preflight stays reachable without a session', async () => {
    const res = await app.rawInject({ method: 'OPTIONS', url: '/entities', headers: { origin: 'http://localhost:5173' } });
    expect(res.statusCode).toBe(204);
  });

  it('registerRoutes on a bare Fastify (no access guard installed) refuses instead of serving routes openly', () => {
    expect(() => registerRoutes(Fastify(), testDeps() as never)).toThrow(/installAccessControl/);
  });

  describe('requests that match no route answer 404, not 500', () => {
    it('unauthenticated GET /no-such-route -> 404 with the framework not-found body', async () => {
      const res = await app.rawInject({ method: 'GET', url: '/no-such-route' });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ statusCode: 404, error: 'Not Found' });
    });
    it('authenticated GET /no-such-route -> 404', async () => {
      const res = await app.inject({ method: 'GET', url: '/no-such-route' });
      expect(res.statusCode).toBe(404);
    });
    it('a registered path with an unregistered method -> 404', async () => {
      for (const sess of [false, true]) {
        const res = await (sess ? app.inject : app.rawInject)({ method: 'POST', url: '/entities/acme:pilot-001' });
        expect(res.statusCode).toBe(404);
      }
    });
    it('the old recon-break path POST /recon-breaks/x/disposition -> 404', async () => {
      const res = await app.inject({ method: 'POST', url: '/recon-breaks/x/disposition', payload: {} });
      expect(res.statusCode).toBe(404);
    });
  });
});
