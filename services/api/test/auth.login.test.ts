import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildTestApp, TEST_ACCOUNT_ID } from './helpers/app.js';
import { makeTestSigner, loginAs } from './helpers/auth.js';

type App = Awaited<ReturnType<typeof buildTestApp>>;
let app: App;
beforeEach(async () => { app = await buildTestApp(false); });
afterEach(async () => { await app.close(); });

// The harness's default test account (and its session) exist before every test; these tests count only what login creates.
const accountCount = () => (app._db.prepare('SELECT COUNT(*) AS n FROM account WHERE id != ?').get(TEST_ACCOUNT_ID) as { n: number }).n;
const sessionCount = () => (app._db.prepare('SELECT COUNT(*) AS n FROM session WHERE account_id != ?').get(TEST_ACCOUNT_ID) as { n: number }).n;

async function challenge() {
  const res = await app.rawInject({ method: 'POST', url: '/auth/login-challenge' });
  expect(res.statusCode).toBe(200);
  return res.json() as { nonce: string; statement: string; expiresAt: number };
}
const login = (payload: unknown) => app.rawInject({ method: 'POST', url: '/auth/login', payload: payload as object });

describe('POST /auth/login', () => {
  it('logs in with a valid token + challenge signature and sets an httpOnly session cookie', async () => {
    const signer = makeTestSigner();
    const jwt = app._auth.issueJwt({ sub: 's1', email: 'a@x.test', address: signer.address });
    const ch = await challenge();
    const res = await login({ jwt, nonce: ch.nonce, signature: await signer.sign(ch.statement) });
    expect(res.statusCode).toBe(200);
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toContain('sl_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).not.toContain('Secure'); // test origin is http://localhost
    const cookie = setCookie.split(';')[0]!;
    const me = await app.rawInject({ method: 'GET', url: '/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    const body = me.json() as { account: { email: string }; credentials: { kind: string; address: string }[] };
    expect(body.account.email).toBe('a@x.test');
    expect(body.credentials[0]!.kind).toBe('zklogin');
    expect(body.credentials[0]!.address).toBe(signer.address);
  });

  it.each([
    ['token rejected by the verifier', 'INVALID_ID_TOKEN'],
    ['signature by a different key than the token resolves to', 'INVALID_SIGNATURE'],
    ['nonce already used', 'CHALLENGE_INVALID'],
    ['nonce expired', 'CHALLENGE_INVALID'],
    ['signature over a different statement', 'INVALID_SIGNATURE'],
  ])('rejects login: %s', async (name, code) => {
    const signer = makeTestSigner();
    const mk = (over: { emailVerified?: boolean } = {}) =>
      app._auth.issueJwt({ sub: 's1', email: 'a@x.test', address: signer.address, ...over });
    let jwt = mk();
    const ch = await challenge();
    let signature = await signer.sign(ch.statement);
    if (name.startsWith('token')) jwt = mk({ emailVerified: false });
    if (name.startsWith('signature by a different key')) signature = await makeTestSigner().sign(ch.statement);
    if (name.startsWith('signature over a different')) signature = await signer.sign(`${ch.statement}\nextra`);
    if (name === 'nonce expired') app._auth.advance(6 * 60_000);
    if (name === 'nonce already used') {
      expect((await login({ jwt, nonce: ch.nonce, signature })).statusCode).toBe(200);
    }
    const before = accountCount();
    const res = await login({ jwt, nonce: ch.nonce, signature });
    expect(res.statusCode).toBe(401);
    expect((res.json() as { error: { code: string } }).error.code).toBe(code);
    if (name !== 'nonce already used') expect(res.headers['set-cookie']).toBeUndefined();
    expect(accountCount()).toBe(before);
    if (name !== 'nonce already used') expect(before).toBe(0);
  });

  it('does not burn the challenge when the signature is wrong (retry with the right key works)', async () => {
    const signer = makeTestSigner();
    const jwt = app._auth.issueJwt({ sub: 's1', email: 'a@x.test', address: signer.address });
    const ch = await challenge();
    expect((await login({ jwt, nonce: ch.nonce, signature: await makeTestSigner().sign(ch.statement) })).statusCode).toBe(401);
    expect((await login({ jwt, nonce: ch.nonce, signature: await signer.sign(ch.statement) })).statusCode).toBe(200);
  });

  it('concurrent redemption of one nonce yields exactly one session (consume is the atomic guard)', async () => {
    const signer = makeTestSigner();
    const jwt = app._auth.issueJwt({ sub: 's1', email: 'a@x.test', address: signer.address });
    const ch = await challenge();
    const signature = await signer.sign(ch.statement);
    // Yield a macrotask inside verification so both requests pass the open-challenge read before either consumes.
    const realIsValid = app._auth.signatures.isValid.bind(app._auth.signatures);
    app._auth.signatures.isValid = async (m, sig, addr) => { await new Promise((r) => setTimeout(r, 25)); return realIsValid(m, sig, addr); };
    const rs = await Promise.all([login({ jwt, nonce: ch.nonce, signature }), login({ jwt, nonce: ch.nonce, signature })]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 401]);
    expect(sessionCount()).toBe(1);
  });

  it('rejects malformed bodies with 400 VALIDATION and unknown nonces with CHALLENGE_INVALID', async () => {
    const res = await login({ jwt: 'x' });
    expect(res.statusCode).toBe(400);
    const signer = makeTestSigner();
    const jwt = app._auth.issueJwt({ sub: 's1', email: 'a@x.test', address: signer.address });
    const r2 = await login({ jwt, nonce: 'nope', signature: await signer.sign('x') });
    expect(r2.statusCode).toBe(401);
    expect((r2.json() as { error: { code: string } }).error.code).toBe('CHALLENGE_INVALID');
  });

  it('surfaces a verifier outage as 503, never as success or as invalid', async () => {
    const signer = makeTestSigner();
    const jwt = app._auth.issueJwt({ sub: 's1', email: 'a@x.test', address: signer.address });
    const ch = await challenge();
    const signature = await signer.sign(ch.statement);
    app._auth.failSignatureVerification();
    const res = await login({ jwt, nonce: ch.nonce, signature });
    expect(res.statusCode).toBe(503);
    expect((res.json() as { error: { code: string } }).error.code).toBe('SIGNATURE_VERIFY_UNAVAILABLE');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(accountCount()).toBe(0);
  });

  it('finds the same account on second login (same subject), email trimmed and lower-cased', async () => {
    const a = await loginAs(app, { email: 'A@X.test ', sub: 's1' });
    const b = await loginAs(app, { email: 'a@x.test', sub: 's1' });
    expect(b.accountId).toBe(a.accountId);
    expect(accountCount()).toBe(1);
    expect(a.accountId).toMatch(/^acc_[0-9a-f]{16}$/);
    expect((app._db.prepare('SELECT email FROM account').get() as { email: string }).email).toBe('a@x.test');
  });

  it('links a first Google login to an existing account that has no google identity yet', async () => {
    app._db.prepare("INSERT INTO account (id, email, created_at) VALUES ('acc_0000000000000001', 'a@x.test', 'x')").run();
    const a = await loginAs(app, { email: 'a@x.test', sub: 's1' });
    expect(a.accountId).toBe('acc_0000000000000001');
    expect(accountCount()).toBe(1);
    expect((app._db.prepare('SELECT COUNT(*) AS n FROM login_identity').get() as { n: number }).n).toBe(1);
  });

  it('refuses a second google subject with the same verified email (IDENTITY_CONFLICT), rolling the nonce back', async () => {
    const victim = await loginAs(app, { email: 'a@x.test', sub: 's-victim' });
    const count = (t: string) => (app._db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    const [ids, creds, sessions] = [count('login_identity'), count('credential'), sessionCount()];
    const signer = makeTestSigner();
    const jwt = app._auth.issueJwt({ sub: 's-attacker', email: 'a@x.test', address: signer.address });
    const ch = await challenge();
    const res = await login({ jwt, nonce: ch.nonce, signature: await signer.sign(ch.statement) });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe('IDENTITY_CONFLICT');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(count('login_identity')).toBe(ids);
    expect(count('credential')).toBe(creds);
    expect(sessionCount()).toBe(sessions);
    expect(accountCount()).toBe(1);
    expect((app._db.prepare('SELECT consumed_at FROM auth_challenge WHERE nonce = ?').get(ch.nonce) as { consumed_at: number | null }).consumed_at).toBeNull();
    void victim;
  });

  it('rotates: a second login issues a different token and the first still works until logout', async () => {
    const first = await loginAs(app, { email: 'a@x.test', sub: 's1' });
    const second = await loginAs(app, { email: 'a@x.test', sub: 's1' });
    expect(second.cookie).not.toBe(first.cookie);
    for (const c of [first, second]) {
      expect((await app.rawInject({ method: 'GET', url: '/auth/me', headers: { cookie: c.cookie } })).statusCode).toBe(200);
    }
    await app.rawInject({ method: 'POST', url: '/auth/logout', headers: { cookie: first.cookie } });
    expect((await app.rawInject({ method: 'GET', url: '/auth/me', headers: { cookie: first.cookie } })).statusCode).toBe(401);
    expect((await app.rawInject({ method: 'GET', url: '/auth/me', headers: { cookie: second.cookie } })).statusCode).toBe(200);
  });
});
