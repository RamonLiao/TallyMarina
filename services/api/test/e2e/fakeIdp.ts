/**
 * Fake OpenID identity provider for the browser e2e run. It exists only so the REAL id-token verifier
 * (signature, issuer, audience, expiry, email_verified) has something to verify against; the API itself
 * never mints tokens or sessions. The RSA key is generated at start and lives only in this process.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet, type JWTVerifyGetKey } from 'jose';

export const E2E_AUDIENCE = 'e2e-client';

export interface FakeIdp { jwks: JWTVerifyGetKey; issuer: string; close(): Promise<void> }

const MAX_BODY = 4096;

function readBody(req: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function startFakeIdp(port: number): Promise<FakeIdp> {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'e2e-key-1', alg: 'RS256', use: 'sig' };
  const set: JSONWebKeySet = { keys: [jwk] };
  const host = '127.0.0.1';
  const issuer = `http://${host}:${port}`;

  const server: Server = createServer((req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    void (async () => {
      try {
        if (req.method === 'GET' && req.url === '/jwks') return json(200, set);
        if (req.method === 'POST' && req.url === '/token') {
          const b = JSON.parse(await readBody(req)) as { sub?: unknown; email?: unknown; address?: unknown };
          if (typeof b.sub !== 'string' || typeof b.email !== 'string' || typeof b.address !== 'string') {
            return json(400, { error: 'sub, email and address are required strings' });
          }
          const jwt = await new SignJWT({ email: b.email, email_verified: true, sui_address: b.address })
            .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key-1' })
            .setIssuer(issuer).setAudience(E2E_AUDIENCE).setSubject(b.sub)
            .setIssuedAt().setExpirationTime('1h')
            .sign(privateKey);
          return json(200, { jwt });
        }
        return json(404, { error: 'not found' });
      } catch {
        return json(400, { error: 'bad request' });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const bound = server.address() as AddressInfo;
  if (bound.address !== host) throw new Error(`fake idp bound to ${bound.address}, expected ${host}`);

  return {
    jwks: createLocalJWKSet(set),
    issuer,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
