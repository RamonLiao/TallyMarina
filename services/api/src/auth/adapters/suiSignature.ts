import type { ClientWithCoreApi } from '@mysten/sui/client';
import { parseSerializedSignature } from '@mysten/sui/cryptography';
import { isValidPersonalMessageSignature } from '@mysten/sui/verify';
import type { SignatureVerifier } from '../ports.js';

/**
 * isValid: false for malformed / invalid / wrong-address signatures (the SDK throws for some wrong-length bodies, caught here);
 * throws only on environmental failure (e.g. zkLogin check with the chain client down or absent).
 * Without a client, signature kinds that need a chain lookup throw.
 */
export function makeSuiSignatureVerifier(client?: ClientWithCoreApi): SignatureVerifier {
  return {
    async isValid(message, signature, address) {
      let scheme: string;
      try { scheme = parseSerializedSignature(signature).signatureScheme; } catch { return false; }
      // The SDK throws (RangeError) for a wrong-length ed25519 / secp256k1 / secp256r1 body: that is a bad signature,
      // not an environment fault. Only schemes that may need a chain lookup keep their throws.
      if (scheme === 'ZkLogin' || scheme === 'MultiSig') return isValidPersonalMessageSignature(message, signature, { client, address });
      try { return await isValidPersonalMessageSignature(message, signature, { client, address }); } catch { return false; }
    },
    schemeOf(signature) {
      return parseSerializedSignature(signature).signatureScheme;
    },
  };
}
