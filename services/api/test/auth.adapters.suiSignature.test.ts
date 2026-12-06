import { describe, expect, it } from 'vitest';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import type { ClientWithCoreApi } from '@mysten/sui/client';
import { getZkLoginSignature, toZkLoginPublicIdentifier } from '@mysten/sui/zklogin';
import { makeSuiSignatureVerifier } from '../src/auth/adapters/suiSignature.js';

const msg = new TextEncoder().encode('sign in to Tallymarina: nonce abc');

async function sign(kp: Ed25519Keypair, m: Uint8Array = msg): Promise<string> {
  return (await kp.signPersonalMessage(m)).signature;
}

/** Well-formed zkLogin-scheme signature with dummy proof data and a real Ed25519 user signature. */
async function zkLoginFixture(): Promise<string> {
  const iss = '"iss":"https://accounts.google.com",';
  const userSignature = await sign(Ed25519Keypair.generate());
  return getZkLoginSignature({
    inputs: {
      proofPoints: { a: ['1', '2', '1'], b: [['1', '2'], ['3', '4'], ['1', '0']], c: ['1', '2', '1'] },
      issBase64Details: { value: Buffer.from(iss).toString('base64'), indexMod4: 0 },
      headerBase64: Buffer.from('{"alg":"RS256","typ":"JWT"}').toString('base64url'),
      addressSeed: '12345',
    },
    maxEpoch: 10,
    userSignature,
  });
}

describe('makeSuiSignatureVerifier', () => {
  const v = makeSuiSignatureVerifier();

  it('true for an Ed25519 personal-message signature by the claimed address', async () => {
    const kp = Ed25519Keypair.generate();
    expect(await v.isValid(msg, await sign(kp), kp.toSuiAddress())).toBe(true);
  });

  it('false when one byte of the signature is flipped', async () => {
    const kp = Ed25519Keypair.generate();
    const raw = Buffer.from(await sign(kp), 'base64');
    raw[5] = raw[5]! ^ 0xff;   // inside the 64-byte Ed25519 signature body
    expect(await v.isValid(msg, raw.toString('base64'), kp.toSuiAddress())).toBe(false);
  });

  it("false when the address is another key's", async () => {
    const kp = Ed25519Keypair.generate();
    expect(await v.isValid(msg, await sign(kp), Ed25519Keypair.generate().toSuiAddress())).toBe(false);
  });

  it('false when the signature is over a different message', async () => {
    const kp = Ed25519Keypair.generate();
    expect(await v.isValid(new TextEncoder().encode('other'), await sign(kp), kp.toSuiAddress())).toBe(false);
  });

  it('false for a malformed signature string (does not throw)', async () => {
    const addr = Ed25519Keypair.generate().toSuiAddress();
    expect(await v.isValid(msg, 'not-a-signature', addr)).toBe(false);
    expect(await v.isValid(msg, '', addr)).toBe(false);
  });

  it('throws when the chain client fails during a zkLogin check (environmental, not "invalid")', async () => {
    const client = { core: { verifyZkLoginSignature: async () => { throw new Error('rpc down'); } } } as unknown as ClientWithCoreApi;
    const zk = await zkLoginFixture();
    const sigV = makeSuiSignatureVerifier(client);
    expect(sigV.schemeOf(zk)).toBe('ZkLogin');
    // address is the one derived from the fixture, so only the chain lookup can decide
    const addr = toZkLoginPublicIdentifier(12345n, 'https://accounts.google.com', { legacyAddress: false }).toSuiAddress();
    await expect(sigV.isValid(msg, zk, addr)).rejects.toThrow('rpc down');
  });

  it('throws (environmental) for a zkLogin signature when no chain client is configured', async () => {
    await expect(v.isValid(msg, await zkLoginFixture(), Ed25519Keypair.generate().toSuiAddress())).rejects.toThrow();
  });

  it('schemeOf reports ED25519 for an Ed25519 signature', async () => {
    expect(v.schemeOf(await sign(Ed25519Keypair.generate()))).toBe('ED25519');
  });
});
