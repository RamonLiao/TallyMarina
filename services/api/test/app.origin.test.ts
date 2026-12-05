import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildTestApp, TEST_ENTITY_ID } from './helpers/app.js';

describe('buildApp origin allow-list', () => {
  let app: FastifyInstance;
  beforeAll(async () => { app = await buildTestApp(); });
  afterAll(async () => { await app.close(); });

  it('reflects CORS only for a configured origin, with credentials', async () => {
    const ok = await app.inject({ method: 'GET', url: '/entities', headers: { origin: 'http://localhost:5173' } });
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const bad = await app.inject({ method: 'GET', url: '/entities', headers: { origin: 'http://localhost:9999' } });
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });
  it('rejects a state-changing request from a foreign origin', async () => {
    const r = await app.inject({ method: 'POST', url: `/entities/${TEST_ENTITY_ID}/ingest`, headers: { origin: 'https://evil.example' }, payload: {} });
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('ORIGIN_NOT_ALLOWED');
  });
  it('allows a state-changing request with no Origin header (non-browser client)', async () => {
    const r = await app.inject({ method: 'POST', url: `/entities/${TEST_ENTITY_ID}/ingest`, payload: {} });
    expect(r.statusCode).not.toBe(403);
  });
});
