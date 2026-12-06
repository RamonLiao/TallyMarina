import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildTestApp } from './helpers/app.js';
import { loginAs, makeTestSigner } from './helpers/auth.js';
import { insertAuthChallenge } from '../src/store/authStore.js';
import { buildBindStatement } from '../src/auth/statements.js';

type App = Awaited<ReturnType<typeof buildTestApp>>;
let app: App;
beforeEach(async () => { app = await buildTestApp(false); });
afterEach(async () => { await app.close(); });

const code = (r: { json(): unknown }) => (r.json() as { error: { code: string } }).error.code;

async function bindChallenge(cookie: string, address: string) {
  const res = await app.rawInject({ method: 'POST', url: '/auth/credentials/challenge', headers: { cookie }, payload: { address } });
  expect(res.statusCode).toBe(200);
  return res.json() as { nonce: string; statement: string };
}
const bind = (cookie: string, payload: object) =>
  app.rawInject({ method: 'POST', url: '/auth/credentials', headers: { cookie }, payload });
const me = async (cookie: string) =>
  (await app.rawInject({ method: 'GET', url: '/auth/me', headers: { cookie } })).json() as
    { credentials: { address: string; kind: string }[] };

describe('credential binding', () => {
  it('requires a session on every credentials endpoint', async () => {
    for (const [method, url] of [
      ['POST', '/auth/credentials/challenge'], ['POST', '/auth/credentials'], ['DELETE', '/auth/credentials/0xabc'],
    ] as const) {
      const r = await app.rawInject({ method, url, payload: {} });
      expect(r.statusCode).toBe(401);
      expect(code(r)).toBe('UNAUTHENTICATED');
    }
  });

  it('binds a wallet credential after a signed bind statement', async () => {
    const { cookie } = await loginAs(app, { email: 'a@x.test' });
    const w = makeTestSigner();
    const ch = await bindChallenge(cookie, w.address);
    expect(ch.statement).toContain('account: a@x.test');
    expect(ch.statement).toContain(`address: ${w.address}`);
    const res = await bind(cookie, { address: w.address, nonce: ch.nonce, signature: await w.sign(ch.statement) });
    expect(res.statusCode).toBe(201);
    const creds = (await me(cookie)).credentials;
    expect(creds.find((c) => c.address === w.address)?.kind).toBe('wallet');
  });

  it("rejects binding an address that is another account's active credential", async () => {
    const a = await loginAs(app, { email: 'a@x.test' });
    const b = await loginAs(app, { email: 'b@x.test' });
    const ch = await bindChallenge(b.cookie, a.signer.address);
    const res = await bind(b.cookie, { address: a.signer.address, nonce: ch.nonce, signature: await a.signer.sign(ch.statement) });
    expect(res.statusCode).toBe(409);
    expect(code(res)).toBe('CREDENTIAL_IN_USE');
  });

  it('rejects a bind signature made by a different key than the claimed address', async () => {
    const { cookie } = await loginAs(app, { email: 'a@x.test' });
    const w = makeTestSigner();
    const ch = await bindChallenge(cookie, w.address);
    const res = await bind(cookie, { address: w.address, nonce: ch.nonce, signature: await makeTestSigner().sign(ch.statement) });
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe('INVALID_SIGNATURE');
    expect((await me(cookie)).credentials.some((c) => c.address === w.address)).toBe(false);
  });

  it("rejects redeeming another account's bind challenge and a replayed nonce", async () => {
    const a = await loginAs(app, { email: 'a@x.test' });
    const b = await loginAs(app, { email: 'b@x.test' });
    const w = makeTestSigner();
    const ch = await bindChallenge(a.cookie, w.address);
    const sig = await w.sign(ch.statement);
    const stolen = await bind(b.cookie, { address: w.address, nonce: ch.nonce, signature: sig });
    expect(stolen.statusCode).toBe(401);
    expect(code(stolen)).toBe('CHALLENGE_INVALID');
    expect((await bind(a.cookie, { address: w.address, nonce: ch.nonce, signature: sig })).statusCode).toBe(201);
    const replay = await bind(a.cookie, { address: w.address, nonce: ch.nonce, signature: sig });
    expect(replay.statusCode).toBe(401);
    expect(code(replay)).toBe('CHALLENGE_INVALID');
  });

  it('rejects a non-bind challenge (login purpose) even when account and address line up', async () => {
    const a = await loginAs(app, { email: 'a@x.test' });
    const w = makeTestSigner();
    const now = app._auth.now();
    insertAuthChallenge(app._db, {
      nonce: 'n-login-purpose', purpose: 'login', accountId: a.accountId, entityId: null, action: null, target: null,
      bodySha256: null, address: w.address, expiresAt: now + 60_000, consumedAt: null, createdAt: now,
    });
    const statement = buildBindStatement({ email: 'a@x.test', address: w.address, nonce: 'n-login-purpose', expiresAt: now + 60_000 });
    const res = await bind(a.cookie, { address: w.address, nonce: 'n-login-purpose', signature: await w.sign(statement) });
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe('CHALLENGE_INVALID');
  });

  it('rejects a bind whose address differs from the challenge address', async () => {
    const { cookie } = await loginAs(app, { email: 'a@x.test' });
    const w = makeTestSigner(); const other = makeTestSigner();
    const ch = await bindChallenge(cookie, w.address);
    const res = await bind(cookie, { address: other.address, nonce: ch.nonce, signature: await other.sign(ch.statement) });
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe('CHALLENGE_INVALID');
  });

  it('revoke removes it from /auth/me and frees the address for another account', async () => {
    const a = await loginAs(app, { email: 'a@x.test' });
    const b = await loginAs(app, { email: 'b@x.test' });
    const w = makeTestSigner();
    const ch = await bindChallenge(a.cookie, w.address);
    expect((await bind(a.cookie, { address: w.address, nonce: ch.nonce, signature: await w.sign(ch.statement) })).statusCode).toBe(201);
    const del = await app.rawInject({ method: 'DELETE', url: `/auth/credentials/${w.address}`, headers: { cookie: a.cookie } });
    expect(del.statusCode).toBe(204);
    expect((await me(a.cookie)).credentials.some((c) => c.address === w.address)).toBe(false);
    const ch2 = await bindChallenge(b.cookie, w.address);
    expect((await bind(b.cookie, { address: w.address, nonce: ch2.nonce, signature: await w.sign(ch2.statement) })).statusCode).toBe(201);
    // revoking something that is not yours / not active
    const again = await app.rawInject({ method: 'DELETE', url: `/auth/credentials/${w.address}`, headers: { cookie: a.cookie } });
    expect(again.statusCode).toBe(404);
  });

  it("cannot revoke another account's credential", async () => {
    const a = await loginAs(app, { email: 'a@x.test' });
    const b = await loginAs(app, { email: 'b@x.test' });
    const del = await app.rawInject({ method: 'DELETE', url: `/auth/credentials/${a.signer.address}`, headers: { cookie: b.cookie } });
    expect(del.statusCode).toBe(404);
    expect((await me(a.cookie)).credentials.some((c) => c.address === a.signer.address)).toBe(true);
  });
});
