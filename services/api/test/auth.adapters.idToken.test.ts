import { beforeAll, describe, expect, it } from 'vitest';
import { SignJWT, createLocalJWKSet, errors, exportJWK, generateKeyPair, type JWK, type JWTPayload } from 'jose';
import { makeIdTokenVerifier } from '../src/auth/adapters/idToken.js';
import { ApiError } from '../src/http/errors.js';

const ISS = 'https://accounts.google.com';
const AUD = 'client-123.apps.googleusercontent.com';

let signKey: CryptoKey;
let otherKey: CryptoKey;
let verifier: ReturnType<typeof makeIdTokenVerifier>;

beforeAll(async () => {
  const a = await generateKeyPair('RS256');
  const b = await generateKeyPair('RS256');
  signKey = a.privateKey;
  otherKey = b.privateKey;
  const jwk: JWK = { ...(await exportJWK(a.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  verifier = makeIdTokenVerifier({ issuers: [ISS, 'accounts.google.com'], audience: AUD, jwks: createLocalJWKSet({ keys: [jwk] }) });
});

async function mint(o: { claims?: JWTPayload; iss?: string; aud?: string; exp?: string | number; key?: CryptoKey; omit?: string[] } = {}): Promise<string> {
  const claims: JWTPayload = { sub: 'g-1', email: 'Alice@Example.com', email_verified: true, ...o.claims };
  for (const k of o.omit ?? []) delete claims[k];
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(o.iss ?? ISS).setAudience(o.aud ?? AUD).setIssuedAt().setExpirationTime(o.exp ?? '5m')
    .sign(o.key ?? signKey);
}

describe('makeIdTokenVerifier', () => {
  it('accepts a well-formed token and returns provider/subject/lower-cased email', async () => {
    const c = await verifier.verify(await mint({ claims: { email: '  Alice@Example.com ' } }));
    expect(c).toEqual({ provider: 'google', subject: 'g-1', email: 'alice@example.com' });
  });

  it('accepts the bare accounts.google.com issuer form', async () => {
    expect((await verifier.verify(await mint({ iss: 'accounts.google.com' }))).subject).toBe('g-1');
  });

  // Each input is valid in every respect except the one under test, so only that check can reject it.
  it.each<[string, () => Promise<string>]>([
    ['wrong audience', () => mint({ aud: 'someone-elses-client' })],
    ['wrong issuer', () => mint({ iss: 'https://evil.example' })],
    ['expired', () => mint({ exp: Math.floor(Date.now() / 1000) - 3600 })],
    ['signed by another key', () => mint({ key: otherKey })],
    ['email_verified false', () => mint({ claims: { email_verified: false } })],
    ['email_verified as string "true"', () => mint({ claims: { email_verified: 'true' } })],
    ['email claim missing', () => mint({ omit: ['email'] })],
    ['email_verified claim missing', () => mint({ omit: ['email_verified'] })],
    ['sub claim missing', () => mint({ omit: ['sub'] })],
    ['not a jwt', async () => 'not-a-jwt'],
  ])('rejects: %s', async (_name, make) => {
    const err = await verifier.verify(await make()).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ statusCode: 401, code: 'INVALID_ID_TOKEN' });
  });

  // A verifier outage must never read as "invalid token": 5xx so operators see it and users can retry.
  it.each<[string, () => Error]>([
    ['JWKS fetch timeout', () => new errors.JWKSTimeout()],
    ['network failure (TypeError)', () => new TypeError('fetch failed')],
    ['JWKS endpoint returned junk', () => new errors.JWKSInvalid('bad json')],
  ])('reports %s as 503 ID_TOKEN_VERIFY_UNAVAILABLE', async (_name, mkErr) => {
    const down = makeIdTokenVerifier({ issuers: [ISS], audience: AUD, jwks: async () => { throw mkErr(); } });
    const err = await down.verify(await mint()).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ statusCode: 503, code: 'ID_TOKEN_VERIFY_UNAVAILABLE' });
  });
});
