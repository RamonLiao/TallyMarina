import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildTestApp, TEST_ACCOUNT_ID } from './helpers/app.js';
import { loginAs } from './helpers/auth.js';
import { SESSION_IDLE_MS, SESSION_ABSOLUTE_MS } from '../src/auth/session.js';

type App = Awaited<ReturnType<typeof buildTestApp>>;
let app: App;
beforeEach(async () => { app = await buildTestApp(false); });
afterEach(async () => { await app.close(); });

const me = (cookie?: string) =>
  app.rawInject({ method: 'GET', url: '/auth/me', ...(cookie ? { headers: { cookie } } : {}) });
const code = (r: { json(): unknown }) => (r.json() as { error: { code: string } }).error.code;

describe('sessions', () => {
  it('answers 401 UNAUTHENTICATED with no cookie or a garbage cookie', async () => {
    const r = await me();
    expect(r.statusCode).toBe(401);
    expect(code(r)).toBe('UNAUTHENTICATED');
    expect((await me('sl_session=garbage')).statusCode).toBe(401);
  });

  it('expires after 12h idle', async () => {
    const { cookie } = await loginAs(app, { email: 'a@x.test' });
    app._auth.advance(SESSION_IDLE_MS + 1);
    const r = await me(cookie);
    expect(r.statusCode).toBe(401);
    expect(code(r)).toBe('UNAUTHENTICATED');
  });

  it('keeps a session alive while it is used within the idle window', async () => {
    const { cookie } = await loginAs(app, { email: 'a@x.test' });
    app._auth.advance(SESSION_IDLE_MS - 1000);
    expect((await me(cookie)).statusCode).toBe(200);
    app._auth.advance(SESSION_IDLE_MS - 1000);
    expect((await me(cookie)).statusCode).toBe(200);
  });

  it('expires after 7d absolute even if active', async () => {
    const { cookie } = await loginAs(app, { email: 'a@x.test' });
    const step = SESSION_IDLE_MS - 1000;
    let elapsed = 0;
    while (elapsed + step < SESSION_ABSOLUTE_MS) {
      app._auth.advance(step); elapsed += step;
      expect((await me(cookie)).statusCode).toBe(200);
    }
    app._auth.advance(SESSION_ABSOLUTE_MS - elapsed); // exactly at the absolute deadline, still recently active
    const r = await me(cookie);
    expect(r.statusCode).toBe(401);
    expect(code(r)).toBe('UNAUTHENTICATED');
  });

  it('logout kills only the presented session', async () => {
    const a = await loginAs(app, { email: 'a@x.test', sub: 's1' });
    const b = await loginAs(app, { email: 'a@x.test', sub: 's1' });
    const out = await app.rawInject({ method: 'POST', url: '/auth/logout', headers: { cookie: a.cookie } });
    expect(out.statusCode).toBe(204);
    expect((await me(a.cookie)).statusCode).toBe(401);
    expect((await me(b.cookie)).statusCode).toBe(200);
  });

  it('logout without a session is 401 UNAUTHENTICATED', async () => {
    const r = await app.rawInject({ method: 'POST', url: '/auth/logout' });
    expect(r.statusCode).toBe(401);
    expect(code(r)).toBe('UNAUTHENTICATED');
  });

  it('stores only a hash of the token', async () => {
    const { cookie } = await loginAs(app, { email: 'a@x.test' });
    const token = cookie.split('=')[1]!;
    const ids = (app._db.prepare('SELECT id FROM session WHERE account_id != ?').all(TEST_ACCOUNT_ID) as { id: string }[]).map((r) => r.id);
    expect(ids).toHaveLength(1);
    expect(ids[0]).not.toContain(token);
    expect(ids[0]).toMatch(/^[0-9a-f]{64}$/);
  });
});
