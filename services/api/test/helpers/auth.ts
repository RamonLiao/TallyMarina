/** Test doubles for the auth ports + login helpers. Signatures are verified with the real @mysten/sui verifier. */
import type { FastifyInstance, InjectOptions } from 'fastify';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { makeSuiSignatureVerifier } from '../../src/auth/adapters/suiSignature.js';
import type { AuthDeps, IdentityClaims } from '../../src/auth/ports.js';
import { ApiError } from '../../src/http/errors.js';

interface FakeJwt { sub: string; email: string; emailVerified: boolean; address: string }

export type FakeAuth = AuthDeps & {
  issueJwt(c: { sub: string; email: string; emailVerified?: boolean; address: string }): string;
  /** Move the injected clock. */
  setNow(ms: number): void;
  advance(ms: number): void;
  /** Make signatures.isValid throw (simulates verifier environmental failure). */
  failSignatureVerification(on?: boolean): void;
};

/** Structural decode only (malformed -> 401). emailVerified is NOT checked here: that is idToken.verify's job alone. */
function decodeFake(jwt: string): FakeJwt {
  const bad = () => new ApiError(401, 'INVALID_ID_TOKEN', 'invalid id token');
  const parts = jwt.split('.');
  if (parts.length !== 2 || parts[0] !== 'fake' || !parts[1]) throw bad();
  let p: unknown;
  try { p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { throw bad(); }
  const o = p as Partial<FakeJwt> | null;
  if (!o || typeof o.sub !== 'string' || typeof o.email !== 'string' || typeof o.address !== 'string') throw bad();
  return o as FakeJwt;
}

function parseFake(jwt: string): FakeJwt {
  const c = decodeFake(jwt);
  if (c.emailVerified !== true) throw new ApiError(401, 'INVALID_ID_TOKEN', 'invalid id token');
  return c;
}

/** Where every test app's clock starts. Helpers that need a "now" and have no app at hand take this one, never today. */
export const TEST_NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

export function makeFakeAuth(): FakeAuth {
  const realVerifier = makeSuiSignatureVerifier();
  let now = TEST_NOW;
  let failSig = false;
  return {
    idToken: {
      async verify(jwt): Promise<IdentityClaims> {
        const c = parseFake(jwt);
        return { provider: 'google', subject: c.sub, email: c.email };
      },
    },
    zkAddress: { async resolve(jwt) { return decodeFake(jwt).address; } },
    signatures: {
      // The production adapter, so tests see exactly how real signatures (including hostile ones) are judged.
      async isValid(message, signature, address) {
        if (failSig) throw new Error('verifier unavailable');
        return realVerifier.isValid(message, signature, address);
      },
      schemeOf(signature) { return realVerifier.schemeOf(signature); },
    },
    now: () => now,
    issueJwt(c) {
      const payload: FakeJwt = { sub: c.sub, email: c.email, emailVerified: c.emailVerified ?? true, address: c.address };
      return `fake.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
    },
    setNow(ms) { now = ms; },
    advance(ms) { now += ms; },
    failSignatureVerification(on = true) { failSig = on; },
  };
}

export function makeTestSigner(): { address: string; sign(statement: string): Promise<string> } {
  const kp = Ed25519Keypair.generate();
  return {
    address: kp.toSuiAddress(),
    async sign(statement) {
      const { signature } = await kp.signPersonalMessage(new TextEncoder().encode(statement));
      return signature;
    },
  };
}

type AuthTestApp = FastifyInstance & {
  _auth: FakeAuth;
  rawInject(opts: InjectOptions): ReturnType<FastifyInstance['inject']>;
};

export async function loginAs(
  app: AuthTestApp, o: { email: string; sub?: string },
): Promise<{ cookie: string; accountId: string; signer: ReturnType<typeof makeTestSigner> }> {
  const signer = makeTestSigner();
  const jwt = app._auth.issueJwt({ sub: o.sub ?? `sub-${o.email}`, email: o.email, address: signer.address });
  const ch = (await app.rawInject({ method: 'POST', url: '/auth/login-challenge' })).json() as { nonce: string; statement: string };
  const signature = await signer.sign(ch.statement);
  const res = await app.rawInject({ method: 'POST', url: '/auth/login', payload: { jwt, nonce: ch.nonce, signature } });
  if (res.statusCode !== 200) throw new Error(`loginAs failed: ${res.statusCode} ${res.body}`);
  const setCookie = res.headers['set-cookie'];
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const cookie = (first ?? '').split(';')[0] ?? '';
  return { cookie, accountId: (res.json() as { account: { id: string } }).account.id, signer };
}
