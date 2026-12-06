import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { ApiError } from '../../http/errors.js';
import type { IdTokenVerifier } from '../ports.js';

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

/** jose error codes that mean "this token is bad". Anything else (JWKS timeout/invalid, network errors) is an outage -> 503. */
const TOKEN_INVALID_CODES = new Set([
  'ERR_JWS_INVALID', 'ERR_JWT_INVALID', 'ERR_JWT_EXPIRED', 'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED', 'ERR_JOSE_ALG_NOT_ALLOWED', 'ERR_JOSE_NOT_SUPPORTED',
  'ERR_JWKS_NO_MATCHING_KEY', 'ERR_JWKS_MULTIPLE_MATCHING_KEYS',
]);

const invalid = () => new ApiError(401, 'INVALID_ID_TOKEN', 'invalid id token');

/** Signature, issuer allow-list, audience, expiry, then: sub present, email present, email_verified === true. Anything else -> 401. */
export function makeIdTokenVerifier(o: { issuers: string[]; audience: string; jwks: JWTVerifyGetKey }): IdTokenVerifier {
  return {
    async verify(jwt) {
      let payload;
      try {
        ({ payload } = await jwtVerify(jwt, o.jwks, { issuer: o.issuers, audience: o.audience, algorithms: ['RS256'] }));
      } catch (e) {
        const code = (e as { code?: unknown } | null)?.code;
        if (typeof code === 'string' && TOKEN_INVALID_CODES.has(code)) throw invalid();
        throw new ApiError(503, 'ID_TOKEN_VERIFY_UNAVAILABLE', 'id token verification unavailable');
      }
      const { sub, email, email_verified: emailVerified } = payload;
      if (typeof sub !== 'string' || sub === '') throw invalid();
      if (typeof email !== 'string' || email.trim() === '') throw invalid();
      if (emailVerified !== true) throw invalid();
      return { provider: 'google', subject: sub, email: email.trim().toLowerCase() };
    },
  };
}

export function makeGoogleIdTokenVerifier(clientId: string): IdTokenVerifier {
  return makeIdTokenVerifier({ issuers: GOOGLE_ISSUERS, audience: clientId, jwks: createRemoteJWKSet(new URL(GOOGLE_JWKS_URL)) });
}
