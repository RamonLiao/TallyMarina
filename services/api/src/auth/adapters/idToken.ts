import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { ApiError } from '../../http/errors.js';
import type { IdTokenVerifier } from '../ports.js';

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

const invalid = () => new ApiError(401, 'INVALID_ID_TOKEN', 'invalid id token');

/** Signature, issuer allow-list, audience, expiry, then: sub present, email present, email_verified === true. Anything else -> 401. */
export function makeIdTokenVerifier(o: { issuers: string[]; audience: string; jwks: JWTVerifyGetKey }): IdTokenVerifier {
  return {
    async verify(jwt) {
      let payload;
      try {
        ({ payload } = await jwtVerify(jwt, o.jwks, { issuer: o.issuers, audience: o.audience, algorithms: ['RS256'] }));
      } catch {
        throw invalid();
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
