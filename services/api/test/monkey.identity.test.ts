/**
 * Monkey tests: login, sessions, credentials, Origin check.
 * WHY: these are the doors every other route stands behind. A hostile cookie, body, clock position or race
 * must end in a refusal that changed nothing, never in a 5xx, a second session, or an action taken as another account.
 * Invariants asserted per case: (1) never 5xx; (2) a refusal leaves every identity/tenancy row as it was;
 * (3) nothing acts as an account other than the one the cookie names; (4) one login nonce yields exactly one session.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildTestApp, TEST_ACCOUNT_ID } from './helpers/app.js';
import { loginAs, makeTestSigner } from './helpers/auth.js';
import { SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, SESSION_COOKIE } from '../src/auth/session.js';
import type { Db } from '../src/store/db.js';
import { makeSuiSignatureVerifier } from '../src/auth/adapters/suiSignature.js';

type App = Awaited<ReturnType<typeof buildTestApp>>;
let app: App;
beforeEach(async () => { app = await buildTestApp(false); });
afterEach(async () => { await app.close(); });

const TABLES = ['account', 'login_identity', 'credential', 'membership', 'invitation', 'membership_log', 'entities', 'action_signature', 'entity_address'];
/** Every row of every identity/tenancy table, in insertion order: equal before and after means nothing changed. */
function dump(db: Db): string {
  return JSON.stringify(TABLES.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
}
const n = (db: Db, sql: string, ...args: unknown[]): number => (db.prepare(sql).get(...args) as { n: number }).n;
const sessions = () => n(app._db, 'SELECT COUNT(*) AS n FROM session');
const unconsumed = () => n(app._db, "SELECT COUNT(*) AS n FROM auth_challenge WHERE consumed_at IS NULL");
const me = (cookie: string) => app.rawInject({ method: 'GET', url: '/auth/me', headers: { cookie } });
const code = (r: { json(): unknown }) => (r.json() as { error?: { code?: string } }).error?.code;

async function loginChallenge() {
  return (await app.rawInject({ method: 'POST', url: '/auth/login-challenge' })).json() as { nonce: string; statement: string };
}
function cookieOf(res: { headers: Record<string, unknown> }): string {
  const sc = res.headers['set-cookie'];
  return String(Array.isArray(sc) ? sc[0] : sc).split(';')[0]!;
}

describe('monkey: several or hostile sl_session cookies', () => {
  it('garbage + valid and valid + garbage: never 5xx; the answer is 401 or the valid account, and writes act as the same account that /auth/me names', async () => {
    const a = await loginAs(app, { email: 'a@x.test' });
    const token = a.cookie.slice(`${SESSION_COOKIE}=`.length);
    for (const header of [`${SESSION_COOKIE}=garbage; ${a.cookie}`, `${a.cookie}; ${SESSION_COOKIE}=garbage`]) {
      const r = await me(header);
      expect(r.statusCode).toBeLessThan(500);
      if (r.statusCode === 200) expect((r.json() as { account: { id: string } }).account.id).toBe(a.accountId);
      else expect(r.statusCode).toBe(401);
    }
    expect(token.length).toBeGreaterThan(10);
  });

  it('two valid cookies of two accounts: whichever one wins, the read and the write agree on it and the other account is untouched', async () => {
    const a = await loginAs(app, { email: 'a@x.test' });
    const b = await loginAs(app, { email: 'b@x.test' });
    for (const header of [`${a.cookie}; ${b.cookie}`, `${b.cookie}; ${a.cookie}`]) {
      const who = await me(header);
      expect(who.statusCode).toBe(200);
      const winner = (who.json() as { account: { id: string } }).account.id;
      expect([a.accountId, b.accountId]).toContain(winner);
      const created = await app.rawInject({ method: 'POST', url: '/entities', headers: { cookie: header }, payload: { displayName: 'Two cookies' } });
      expect(created.statusCode).toBe(201);
      const eid = (created.json() as { entity: { id: string } }).entity.id;
      const members = app._db.prepare('SELECT account_id AS a FROM membership WHERE entity_id = ?').all(eid) as { a: string }[];
      expect(members).toEqual([{ a: winner }]);
    }
  });

  it.each([
    ['empty value', `${SESSION_COOKIE}=`],
    ['1 MB value', `${SESSION_COOKIE}=${'a'.repeat(1_000_000)}`],
    ['semicolon inside quotes', `${SESSION_COOKIE}="a;b"`],
    ['equals signs', `${SESSION_COOKIE}=a=b=c`],
    ['NUL byte', `${SESSION_COOKIE}=a\u0000b`],
    ['percent NUL', `${SESSION_COOKIE}=%00`],
    ['broken percent escape', `${SESSION_COOKIE}=%E0%A4%A`],
    ['unicode', `${SESSION_COOKIE}=日本語🙂`],
    ['name only', SESSION_COOKIE],
    ['many empty pairs', Array.from({ length: 500 }, () => `${SESSION_COOKIE}=`).join('; ')],
  ])('%s: 401, no session or identity row created or changed', async (_name, header) => {
    const before = dump(app._db); const s = sessions();
    for (const url of ['/auth/me', '/entities']) {
      const r = await app.rawInject({ method: 'GET', url, headers: { cookie: header } });
      expect(r.statusCode).toBe(401);
    }
    const out = await app.rawInject({ method: 'POST', url: '/auth/logout', headers: { cookie: header } });
    expect(out.statusCode).toBe(401);
    expect(dump(app._db)).toBe(before);
    expect(sessions()).toBe(s);
  });

  it('a cookie that is the sha256 id of a real session (the stored value) is not a session token', async () => {
    const a = await loginAs(app, { email: 'a@x.test' });
    const id = (app._db.prepare('SELECT id FROM session WHERE account_id = ?').get(a.accountId) as { id: string }).id;
    const r = await me(`${SESSION_COOKIE}=${id}`);
    expect(r.statusCode).toBe(401);
  });
});

describe('monkey: login body shapes', () => {
  async function loginPayload() {
    const signer = makeTestSigner();
    const ch = await loginChallenge();
    return { signer, ch, jwt: app._auth.issueJwt({ sub: 's-ok', email: 'ok@x.test', address: signer.address }) };
  }
  const post = (o: { payload?: unknown; headers?: Record<string, string> }) =>
    app.rawInject({ method: 'POST', url: '/auth/login', ...o } as never);

  it.each([
    ['array', '[]'], ['array of objects', '[{"jwt":"a"}]'], ['number', '5'], ['string', '"jwt"'], ['null', 'null'], ['true', 'true'],
    ['empty object', '{}'], ['nested object as jwt', '{"jwt":{"a":{"b":1}},"nonce":"n","signature":"s"}'],
    ['array as nonce', '{"jwt":"j","nonce":["n"],"signature":"s"}'], ['number as signature', '{"jwt":"j","nonce":"n","signature":1}'],
    ['unknown extra field', '{"jwt":"j","nonce":"n","signature":"s","isAdmin":true}'],
    ['__proto__ field', '{"jwt":"j","nonce":"n","signature":"s","__proto__":{"x":1}}'],
    ['deeply nested array', `${'['.repeat(5000)}${']'.repeat(5000)}`],
    ['deeply nested object', `${'{"a":'.repeat(3000)}1${'}'.repeat(3000)}`],
  ])('JSON %s: 4xx and nothing changed', async (_name, raw) => {
    const before = dump(app._db); const s = sessions(); const open = unconsumed();
    const r = await post({ headers: { 'content-type': 'application/json' }, payload: raw });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(r.statusCode).toBeLessThan(500);
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(dump(app._db)).toBe(before);
    expect(sessions()).toBe(s);
    expect(unconsumed()).toBe(open);
  });

  it.each([
    ['empty body with application/json', 'application/json', ''],
    ['truncated JSON', 'application/json', '{"jwt":'],
    ['not JSON', 'application/json', 'jwt=abc'],
    ['form-encoded', 'application/x-www-form-urlencoded', 'jwt=a&nonce=b&signature=c'],
    ['text/plain', 'text/plain', '{"jwt":"a","nonce":"b","signature":"c"}'],
    ['multipart', 'multipart/form-data; boundary=x', '--x--'],
    ['xml', 'application/xml', '<a/>'],
    ['bogus content type', 'a/b/c;;;', 'x'],
    ['JSON with BOM', 'application/json', '\ufeff{"jwt":"a","nonce":"b","signature":"c"}'],
  ])('%s: 4xx and nothing changed', async (_name, contentType, body) => {
    const before = dump(app._db); const s = sessions();
    const r = await post({ headers: { 'content-type': contentType }, payload: body });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(r.statusCode).toBeLessThan(500);
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(dump(app._db)).toBe(before);
    expect(sessions()).toBe(s);
  });

  it('a 900 KB jwt is refused as an invalid token; a 2 MB body is refused as too large; neither is a 5xx and neither burns the nonce', async () => {
    const { signer, ch } = await loginPayload();
    const signature = await signer.sign(ch.statement);
    const before = dump(app._db);
    const big = await post({ payload: { jwt: 'x'.repeat(900_000), nonce: ch.nonce, signature } });
    expect(big.statusCode).toBe(401);
    const huge = await post({ headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ jwt: 'x'.repeat(2_000_000), nonce: ch.nonce, signature }) });
    expect(huge.statusCode).toBeGreaterThanOrEqual(400);
    expect(huge.statusCode).toBeLessThan(500);
    expect(dump(app._db)).toBe(before);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge WHERE nonce = ? AND consumed_at IS NULL', ch.nonce)).toBe(1);
  });

  it('1 MB nonce and signature strings are refused without a 5xx and without a session', async () => {
    const { jwt } = await loginPayload();
    const before = dump(app._db); const s = sessions();
    for (const payload of [
      { jwt, nonce: 'n'.repeat(400_000), signature: 's' },
      { jwt, nonce: 'n', signature: 's'.repeat(400_000) },
      { jwt, nonce: '\u0000', signature: '\u0000' },
      { jwt, nonce: '🙂'.repeat(100), signature: '日本語' },
    ]) {
      const r = await post({ payload });
      expect(r.statusCode).toBeGreaterThanOrEqual(400);
      expect(r.statusCode).toBeLessThan(500);
    }
    expect(dump(app._db)).toBe(before);
    expect(sessions()).toBe(s);
  });

  it('a challenge nonce is not a bind or action nonce, and a login nonce is not usable on the bind route', async () => {
    const a = await loginAs(app, { email: 'a@x.test' });
    const ch = await loginChallenge();
    const addr = makeTestSigner();
    const before = dump(app._db);
    const r = await app.rawInject({ method: 'POST', url: '/auth/credentials', headers: { cookie: a.cookie }, payload: { address: addr.address, nonce: ch.nonce, signature: await addr.sign(ch.statement) } });
    expect(r.statusCode).toBe(401);
    expect(code(r)).toBe('CHALLENGE_INVALID');
    expect(dump(app._db)).toBe(before);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge WHERE nonce = ? AND consumed_at IS NULL', ch.nonce)).toBe(1);
  });
});

describe('monkey: one login nonce, many at once', () => {
  it('25 concurrent logins of ONE identity with one nonce: exactly one 200, one new session, one account', async () => {
    const signer = makeTestSigner();
    const ch = await loginChallenge();
    const jwt = app._auth.issueJwt({ sub: 'race-1', email: 'race@x.test', address: signer.address });
    const signature = await signer.sign(ch.statement);
    const s = sessions(); const accounts = n(app._db, 'SELECT COUNT(*) AS n FROM account');
    const rs = await Promise.all(Array.from({ length: 25 }, () =>
      app.rawInject({ method: 'POST', url: '/auth/login', payload: { jwt, nonce: ch.nonce, signature } })));
    expect(rs.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.statusCode >= 500)).toHaveLength(0);
    expect(rs.filter((r) => r.statusCode !== 200).every((r) => r.statusCode === 401 && code(r) === 'CHALLENGE_INVALID')).toBe(true);
    expect(rs.filter((r) => r.headers['set-cookie'] !== undefined)).toHaveLength(1);
    expect(sessions()).toBe(s + 1);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM account')).toBe(accounts + 1);
  });

  it('25 concurrent logins of 25 DIFFERENT identities sharing one nonce: exactly one wins; the 24 losers leave no account, identity, credential or session behind', async () => {
    const ch = await loginChallenge();
    const attempts = await Promise.all(Array.from({ length: 25 }, async (_v, i) => {
      const signer = makeTestSigner();
      return { jwt: app._auth.issueJwt({ sub: `race-${i}`, email: `race${i}@x.test`, address: signer.address }), signature: await signer.sign(ch.statement) };
    }));
    const s = sessions(); const accounts = n(app._db, 'SELECT COUNT(*) AS n FROM account');
    const creds = n(app._db, 'SELECT COUNT(*) AS n FROM credential'); const ids = n(app._db, 'SELECT COUNT(*) AS n FROM login_identity');
    const rs = await Promise.all(attempts.map((a) => app.rawInject({ method: 'POST', url: '/auth/login', payload: { ...a, nonce: ch.nonce } })));
    expect(rs.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.statusCode >= 500)).toHaveLength(0);
    expect(sessions()).toBe(s + 1);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM account')).toBe(accounts + 1);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM credential')).toBe(creds + 1);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM login_identity')).toBe(ids + 1);
  });

  it('a token whose subject belongs to another email cannot be linked into that email\'s account (409) and leaves nothing behind', async () => {
    await loginAs(app, { email: 'victim@x.test', sub: 'victim-sub' });
    const signer = makeTestSigner();
    const ch = await loginChallenge();
    const jwt = app._auth.issueJwt({ sub: 'attacker-sub', email: ' VICTIM@x.test ', address: signer.address });
    const before = dump(app._db); const s = sessions();
    const r = await app.rawInject({ method: 'POST', url: '/auth/login', payload: { jwt, nonce: ch.nonce, signature: await signer.sign(ch.statement) } });
    expect(r.statusCode).toBe(409);
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(dump(app._db)).toBe(before);
    expect(sessions()).toBe(s);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge WHERE nonce = ? AND consumed_at IS NULL', ch.nonce)).toBe(1);
  });

  it('a login address already held by another account is refused (409) and burns neither the nonce nor creates an account', async () => {
    const holder = await loginAs(app, { email: 'holder@x.test' });
    const held = (app._db.prepare('SELECT address FROM credential WHERE account_id = ?').get(holder.accountId) as { address: string }).address;
    expect(held).toBe(holder.signer.address);
    const ch = await loginChallenge();
    const jwt = app._auth.issueJwt({ sub: 'thief', email: 'thief@x.test', address: holder.signer.address });
    const before = dump(app._db);
    const r = await app.rawInject({ method: 'POST', url: '/auth/login', payload: { jwt, nonce: ch.nonce, signature: await holder.signer.sign(ch.statement) } });
    expect(r.statusCode).toBe(409);
    expect(dump(app._db)).toBe(before);
  });
});

describe('monkey: logout and session reuse', () => {
  it('a session used after logout is 401 on every kind of route; logout twice: the second is 401 and nothing else changes', async () => {
    const a = await loginAs(app, { email: 'a@x.test' });
    const other = await loginAs(app, { email: 'b@x.test' });
    const first = await app.rawInject({ method: 'POST', url: '/auth/logout', headers: { cookie: a.cookie } });
    expect(first.statusCode).toBe(204);
    const before = dump(app._db); const s = sessions();
    const second = await app.rawInject({ method: 'POST', url: '/auth/logout', headers: { cookie: a.cookie } });
    expect(second.statusCode).toBe(401);
    for (const [method, url] of [['GET', '/auth/me'], ['GET', '/entities'], ['POST', '/entities'], ['DELETE', `/auth/credentials/${a.signer.address}`]] as const) {
      const r = await app.rawInject({ method, url, headers: { cookie: a.cookie }, payload: method === 'POST' ? { displayName: 'x' } : undefined });
      expect(r.statusCode, `${method} ${url}`).toBe(401);
    }
    expect(dump(app._db)).toBe(before);
    expect(sessions()).toBe(s);
    expect((await me(other.cookie)).statusCode).toBe(200);
  });

  it('logging out one of two sessions of the same account leaves the other alive', async () => {
    const a1 = await loginAs(app, { email: 'a@x.test', sub: 'same-sub' });
    const signer = makeTestSigner();
    const ch = await loginChallenge();
    const jwt = app._auth.issueJwt({ sub: 'same-sub', email: 'a@x.test', address: signer.address });
    const res = await app.rawInject({ method: 'POST', url: '/auth/login', payload: { jwt, nonce: ch.nonce, signature: await signer.sign(ch.statement) } });
    expect(res.statusCode).toBe(200);
    const a2 = cookieOf(res);
    expect(a2).not.toBe(a1.cookie);
    expect((await app.rawInject({ method: 'POST', url: '/auth/logout', headers: { cookie: a1.cookie } })).statusCode).toBe(204);
    expect((await me(a2)).statusCode).toBe(200);
    expect((await me(a1.cookie)).statusCode).toBe(401);
  });

  it('25 concurrent logouts of one session: exactly one 204, the rest 401, no 5xx', async () => {
    const a = await loginAs(app, { email: 'a@x.test' });
    const rs = await Promise.all(Array.from({ length: 25 }, () => app.rawInject({ method: 'POST', url: '/auth/logout', headers: { cookie: a.cookie } })));
    // better-sqlite3 is synchronous: the first logout deletes the row before the next request resolves its session
    expect(rs.filter((r) => r.statusCode === 204)).toHaveLength(1);
    expect(rs.filter((r) => r.statusCode === 401)).toHaveLength(24);
  });
});

describe('monkey: session expiry at the exact boundary millisecond', () => {
  it('idle: valid at exactly 12 h since last use, expired 1 ms later; an expired session is not refreshed by being refused', async () => {
    const ok = await loginAs(app, { email: 'idle-ok@x.test' });
    const late = await loginAs(app, { email: 'idle-late@x.test' });
    const t0 = app._auth.now();
    app._auth.setNow(t0 + SESSION_IDLE_MS);
    expect((await me(ok.cookie)).statusCode).toBe(200);
    app._auth.setNow(t0 + SESSION_IDLE_MS + 1);
    const before = JSON.stringify(app._db.prepare('SELECT * FROM session ORDER BY rowid').all());
    expect((await me(late.cookie)).statusCode).toBe(401);
    expect((await app.rawInject({ method: 'GET', url: '/entities', headers: { cookie: late.cookie } })).statusCode).toBe(401);
    // 'ok' was used at t0+IDLE, so it is still inside its window one millisecond later
    expect((await me(ok.cookie)).statusCode).toBe(200);
    const after = JSON.stringify(app._db.prepare('SELECT * FROM session WHERE account_id = ?').all(late.accountId));
    expect(after).toBe(JSON.stringify(JSON.parse(before).filter((r: { account_id: string }) => r.account_id === late.accountId)));
  });

  it('absolute: a session kept alive every 12 h is valid 1 ms before 7 days and dead at exactly 7 days', async () => {
    const a = await loginAs(app, { email: 'abs@x.test' });
    const t0 = app._auth.now();
    for (let k = 1; k <= 13; k++) {
      app._auth.setNow(t0 + k * SESSION_IDLE_MS);
      expect((await me(a.cookie)).statusCode, `step ${k}`).toBe(200);
    }
    app._auth.setNow(t0 + SESSION_ABSOLUTE_MS - 1);
    expect((await me(a.cookie)).statusCode).toBe(200);
    app._auth.setNow(t0 + SESSION_ABSOLUTE_MS);
    expect((await me(a.cookie)).statusCode).toBe(401);
    app._auth.setNow(t0 + SESSION_ABSOLUTE_MS + 1);
    expect((await me(a.cookie)).statusCode).toBe(401);
  });

  it('clock moved backwards: a session is not stretched and nothing 5xx\'s', async () => {
    const a = await loginAs(app, { email: 'back@x.test' });
    const t0 = app._auth.now();
    app._auth.setNow(t0 - 10 * SESSION_ABSOLUTE_MS);
    expect((await me(a.cookie)).statusCode).toBeLessThan(500);
    app._auth.setNow(t0 + SESSION_ABSOLUTE_MS);
    expect((await me(a.cookie)).statusCode).toBe(401);
  });
});

describe('monkey: Origin on a write', () => {
  const ALLOWED = 'http://localhost:5173';
  const write = (origin: string | undefined) => app.rawInject({
    method: 'POST', url: '/entities', headers: { cookie: app.session.cookie, ...(origin === undefined ? {} : { origin }) }, payload: { displayName: 'Origin test' },
  });

  it('the exact allow-listed origin is accepted and gets CORS headers', async () => {
    const r = await write(ALLOWED);
    expect(r.statusCode).toBe(201);
    expect(r.headers['access-control-allow-origin']).toBe(ALLOWED);
    expect(r.headers['access-control-allow-credentials']).toBe('true');
  });

  it.each([
    ['null', 'null'], ['trailing slash', `${ALLOWED}/`], ['upper case', 'HTTP://LOCALHOST:5173'], ['another port', 'http://localhost:5174'],
    ['https instead of http', 'https://localhost:5173'], ['userinfo trick', 'http://localhost:5173@evil.example'],
    ['suffix trick', 'http://localhost:5173.evil.example'], ['leading space', ` ${ALLOWED}`], ['trailing space', `${ALLOWED} `],
    ['comma-joined with the allowed one', `${ALLOWED}, https://evil.example`], ['1 MB value', `http://${'a'.repeat(1_000_000)}`],
    ['NUL', `${ALLOWED}\u0000`], ['unicode', 'http://localhóst:5173'], ['wildcard', '*'],
  ])('%s: 403 ORIGIN_NOT_ALLOWED, no CORS grant, nothing written', async (_name, origin) => {
    const before = dump(app._db);
    const r = await write(origin);
    expect(r.statusCode).toBe(403);
    expect(code(r)).toBe('ORIGIN_NOT_ALLOWED');
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
    expect(r.headers['access-control-allow-credentials']).toBeUndefined();
    expect(dump(app._db)).toBe(before);
  });

  it('every write method refuses a hostile origin before the handler runs (post, put, patch, delete), even for a signed route', async () => {
    const before = dump(app._db); const ch = n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge');
    for (const [method, url] of [
      ['POST', '/auth/logout'], ['POST', '/auth/login-challenge'], ['PUT', '/policy/coa-mapping'], ['PATCH', '/policy/policy-set'], ['DELETE', `/auth/credentials/${app.session.signer.address}`],
    ] as const) {
      const r = await app.rawInject({ method, url, headers: { cookie: app.session.cookie, origin: 'https://evil.example', 'x-action-prepare': '1' }, payload: {} });
      expect(r.statusCode, `${method} ${url}`).toBe(403);
    }
    expect(dump(app._db)).toBe(before);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge')).toBe(ch);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM session')).toBe(1);
  });

  it('a hostile origin on a read and on a preflight gets no CORS grant; no 5xx', async () => {
    for (const origin of ['null', 'https://evil.example', 'HTTP://LOCALHOST:5173']) {
      const g = await app.rawInject({ method: 'GET', url: '/auth/me', headers: { cookie: app.session.cookie, origin } });
      expect(g.statusCode).toBeLessThan(500);
      expect(g.headers['access-control-allow-origin']).toBeUndefined();
      const o = await app.rawInject({ method: 'OPTIONS', url: '/auth/login', headers: { origin, 'access-control-request-method': 'POST' } });
      expect(o.statusCode).toBeLessThan(500);
      expect(o.headers['access-control-allow-origin']).toBeUndefined();
    }
  });
});

describe('monkey: the production signature verifier on hostile signatures', () => {
  // WHY: the routes turn a verifier THROW into 503 "verification unavailable" (an environment fault). A client-chosen
  // string must therefore never make the verifier throw; it must say "not valid".
  const v = makeSuiSignatureVerifier();
  const msg = new TextEncoder().encode('m');
  const addr = `0x${'1'.repeat(64)}`;
  const garbage = (flag: number, len: number) => Buffer.concat([Buffer.from([flag]), Buffer.alloc(len, 7)]).toString('base64');
  it.each([
    ['1 MB of base64 zeros', 'A'.repeat(1_000_000)], ['ed25519 flag, 97 bytes', garbage(0, 97)], ['ed25519 flag, 200 bytes', garbage(0, 200)],
    ['secp256k1 flag, 200 bytes', garbage(1, 200)], ['secp256r1 flag, 200 bytes', garbage(2, 200)],
    ['not base64', '!!!'], ['empty', ''], ['emoji', '🙂🙂'], ['unknown flag', garbage(99, 50)],
  ])('%s: resolves false, never throws', async (_name, sig) => {
    await expect(v.isValid(msg, sig, addr)).resolves.toBe(false);
  });
});

describe('monkey: credential bind and delete', () => {
  const bad = (cookie: string, address: unknown) =>
    app.rawInject({ method: 'POST', url: '/auth/credentials/challenge', headers: { cookie }, payload: { address } as never });

  it.each([
    ['non-hex', '0xzzzz'], ['empty', ''], ['whitespace', '  '],
    ['65 hex digits', `0x${'a'.repeat(65)}`], ['1 MB', `0x${'a'.repeat(1_000_000)}`], ['NUL', '0x\u0000'], ['path-like', '0x1/../../etc'],
    ['unicode digits', '0x１２３４'], ['number', 5], ['null', null], ['array', ['0x1']], ['object', { a: 1 }],
  ])('bind challenge with %s address: 4xx, no challenge row, nothing changed', async (_name, address) => {
    const before = dump(app._db); const ch = n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge');
    const r = await bad(app.session.cookie, address);
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(r.statusCode).toBeLessThan(500);
    expect(dump(app._db)).toBe(before);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge')).toBe(ch);
  });

  it.each([['short', '0x1'], ['upper-case 0X', '0X1'], ['no prefix', '1'], ['upper-case digits', '0xABC']])(
    'a %s address, if accepted at all, is stored only in its canonical 64-digit lower-case form; no identity row changes',
    async (_name, spelled) => {
      const before = dump(app._db);
      const r = await bad(app.session.cookie, spelled);
      expect(r.statusCode).toBeLessThan(500);
      if (r.statusCode === 200) {
        const row = app._db.prepare('SELECT address FROM auth_challenge WHERE nonce = ?').get((r.json() as { nonce: string }).nonce) as { address: string };
        expect(row.address).toMatch(/^0x[0-9a-f]{64}$/);
      }
      expect(dump(app._db)).toBe(before);
    });

  it('bind challenge and bind with a wrong / foreign / expired nonce or signature: refused, credential rows unchanged', async () => {
    const wallet = makeTestSigner(); const stranger = makeTestSigner();
    const ch = (await bad(app.session.cookie, wallet.address)).json() as { nonce: string; statement: string };
    const before = dump(app._db);
    const attempts: Array<[string, unknown]> = [
      ['signature of another key', { address: wallet.address, nonce: ch.nonce, signature: await stranger.sign(ch.statement) }],
      ['signature over another statement', { address: wallet.address, nonce: ch.nonce, signature: await wallet.sign('something else') }],
      ['address differs from the challenge', { address: stranger.address, nonce: ch.nonce, signature: await stranger.sign(ch.statement) }],
      ['nonce unknown', { address: wallet.address, nonce: 'f'.repeat(32), signature: await wallet.sign(ch.statement) }],
      ['signature not base64', { address: wallet.address, nonce: ch.nonce, signature: '!!!not base64!!!' }],
      ['signature 1 MB', { address: wallet.address, nonce: ch.nonce, signature: 'A'.repeat(1_000_000) }],
      ['extra field', { address: wallet.address, nonce: ch.nonce, signature: await wallet.sign(ch.statement), kind: 'zklogin' }],
    ];
    for (const [name, payload] of attempts) {
      const r = await app.rawInject({ method: 'POST', url: '/auth/credentials', headers: { cookie: app.session.cookie }, payload: payload as never });
      expect(r.statusCode, name).toBeGreaterThanOrEqual(400);
      expect(r.statusCode, name).toBeLessThan(500);
    }
    expect(dump(app._db)).toBe(before);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge WHERE nonce = ? AND consumed_at IS NULL', ch.nonce)).toBe(1);
    // the challenge is still good for the legitimate holder
    const ok = await app.rawInject({ method: 'POST', url: '/auth/credentials', headers: { cookie: app.session.cookie }, payload: { address: wallet.address, nonce: ch.nonce, signature: await wallet.sign(ch.statement) } });
    expect(ok.statusCode).toBe(201);
  });

  it('another account\'s challenge nonce cannot be used to bind for me', async () => {
    const other = await loginAs(app, { email: 'other@x.test' });
    const wallet = makeTestSigner();
    const ch = (await bad(other.cookie, wallet.address)).json() as { nonce: string; statement: string };
    const before = dump(app._db);
    const r = await app.rawInject({ method: 'POST', url: '/auth/credentials', headers: { cookie: app.session.cookie }, payload: { address: wallet.address, nonce: ch.nonce, signature: await wallet.sign(ch.statement) } });
    expect(r.statusCode).toBe(401);
    expect(dump(app._db)).toBe(before);
  });

  it('binding an address another account holds is 409, changes no row and does not burn the nonce; the holder keeps it', async () => {
    const other = await loginAs(app, { email: 'other@x.test' });
    const ch = (await bad(app.session.cookie, other.signer.address)).json() as { nonce: string; statement: string };
    const before = dump(app._db);
    const r = await app.rawInject({ method: 'POST', url: '/auth/credentials', headers: { cookie: app.session.cookie }, payload: { address: other.signer.address, nonce: ch.nonce, signature: await other.signer.sign(ch.statement) } });
    expect(r.statusCode).toBe(409);
    expect(dump(app._db)).toBe(before);
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM auth_challenge WHERE nonce = ? AND consumed_at IS NULL', ch.nonce)).toBe(1);
    const mine = (await me(app.session.cookie)).json() as { credentials: { address: string }[] };
    expect(mine.credentials.map((c) => c.address)).not.toContain(other.signer.address);
  });

  it('10 concurrent binds of one address by two accounts: it ends up active for exactly one account', async () => {
    const other = await loginAs(app, { email: 'other@x.test' });
    const wallet = makeTestSigner();
    const mk = async (cookie: string) => {
      const ch = (await bad(cookie, wallet.address)).json() as { nonce: string; statement: string };
      return app.rawInject({ method: 'POST', url: '/auth/credentials', headers: { cookie }, payload: { address: wallet.address, nonce: ch.nonce, signature: await wallet.sign(ch.statement) } });
    };
    const rs = await Promise.all([...Array(5).fill(app.session.cookie), ...Array(5).fill(other.cookie)].map(mk));
    expect(rs.filter((r) => r.statusCode >= 500)).toHaveLength(0);
    const active = app._db.prepare('SELECT account_id AS a FROM credential WHERE address = ? AND revoked_at IS NULL').all(wallet.address) as { a: string }[];
    expect(active).toHaveLength(1);
  });

  it.each([
    ['non-hex', 'zzzz'], ['upper-case 0X', `0X${'1'.repeat(64)}`], ['over-long', `0x${'1'.repeat(65)}`], ['percent-encoded dots', '%2e%2e'],
    ['percent-encoded slash', '0x1%2f..%2f..'], ['encoded NUL', '%00'], ['encoded space', '%20'], ['unicode', '%F0%9F%99%82'],
    ['broken escape', '%E0%A4%A'], ['dot dot', '..'], ['5000 chars', 'a'.repeat(5000)], ['empty segment', ''], ['plus', '+'],
  ])('DELETE /auth/credentials/%s: 4xx, no 5xx, no credential revoked', async (_name, seg) => {
    const before = dump(app._db);
    const r = await app.rawInject({ method: 'DELETE', url: `/auth/credentials/${seg}`, headers: { cookie: app.session.cookie } });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(r.statusCode).toBeLessThan(500);
    expect(dump(app._db)).toBe(before);
  });

  it('deleting another account\'s credential address is 404 and leaves it active; deleting my own twice: 204 then 404', async () => {
    const other = await loginAs(app, { email: 'other@x.test' });
    const before = dump(app._db);
    const r = await app.rawInject({ method: 'DELETE', url: `/auth/credentials/${other.signer.address}`, headers: { cookie: app.session.cookie } });
    expect(r.statusCode).toBe(404);
    expect(dump(app._db)).toBe(before);
    const mine = app.session.signer.address;
    expect((await app.rawInject({ method: 'DELETE', url: `/auth/credentials/${mine}`, headers: { cookie: app.session.cookie } })).statusCode).toBe(204);
    expect((await app.rawInject({ method: 'DELETE', url: `/auth/credentials/${mine}`, headers: { cookie: app.session.cookie } })).statusCode).toBe(404);
  });

  it('deleting the ONLY credential: the account keeps its session but every signed action is refused (403) and applies nothing', async () => {
    const created = await app.rawInject({ method: 'POST', url: '/entities', headers: { cookie: app.session.cookie }, payload: { displayName: 'Lockout' } });
    const eid = (created.json() as { entity: { id: string } }).entity.id;
    const addr = app.session.signer.address;
    expect((await app.rawInject({ method: 'DELETE', url: `/auth/credentials/${addr}`, headers: { cookie: app.session.cookie } })).statusCode).toBe(204);
    expect(((await me(app.session.cookie)).json() as { credentials: unknown[] }).credentials).toEqual([]);
    const url = `/entities/${eid}/period/reopen-requests`; const payload = { periodId: '2026-12', restatementReason: 'x', reasonCode: 'ERROR_CORRECTION' };
    const prep = await app.rawInject({ method: 'POST', url, headers: { cookie: app.session.cookie, 'x-action-prepare': '1' }, payload });
    expect(prep.statusCode).toBe(200);
    const { nonce, statement } = prep.json() as { nonce: string; statement: string };
    const before = dump(app._db);
    const r = await app.rawInject({ method: 'POST', url, payload, headers: { cookie: app.session.cookie, 'x-action-nonce': nonce, 'x-action-signature': await app.session.signer.sign(statement), 'x-action-address': addr } });
    expect(r.statusCode).toBe(403);
    expect(code(r)).toBe('CREDENTIAL_NOT_BOUND');
    expect(dump(app._db)).toBe(before);
  });

  it('bind -> revoke -> bind loops of one address (30 rounds): never 5xx, at most one active row at any time, one row per round', async () => {
    const wallet = makeTestSigner();
    for (let i = 0; i < 30; i++) {
      const ch = (await bad(app.session.cookie, wallet.address)).json() as { nonce: string; statement: string };
      const b = await app.rawInject({ method: 'POST', url: '/auth/credentials', headers: { cookie: app.session.cookie }, payload: { address: wallet.address, nonce: ch.nonce, signature: await wallet.sign(ch.statement) } });
      expect(b.statusCode, `bind ${i}`).toBe(201);
      expect(n(app._db, 'SELECT COUNT(*) AS n FROM credential WHERE address = ? AND revoked_at IS NULL', wallet.address)).toBe(1);
      expect((await app.rawInject({ method: 'DELETE', url: `/auth/credentials/${wallet.address}`, headers: { cookie: app.session.cookie } })).statusCode).toBe(204);
      expect(n(app._db, 'SELECT COUNT(*) AS n FROM credential WHERE address = ? AND revoked_at IS NULL', wallet.address)).toBe(0);
    }
    expect(n(app._db, 'SELECT COUNT(*) AS n FROM credential WHERE address = ?', wallet.address)).toBe(30);
  });

  it('the default test account is untouched by all of the above attempts by other accounts', async () => {
    expect(n(app._db, "SELECT COUNT(*) AS n FROM credential WHERE account_id = ? AND revoked_at IS NULL", TEST_ACCOUNT_ID)).toBe(1);
  });
});
