import type { ClientWithCoreApi } from '@mysten/sui/client';
import { parseSerializedSignature } from '@mysten/sui/cryptography';
import { isValidPersonalMessageSignature } from '@mysten/sui/verify';
import type { SignatureVerifier } from '../ports.js';

/**
 * isValid: false for malformed / invalid / wrong-address signatures (the SDK never throws for those);
 * throws only on environmental failure (e.g. zkLogin check with the chain client down or absent).
 * Without a client, signature kinds that need a chain lookup throw.
 */
export function makeSuiSignatureVerifier(client?: ClientWithCoreApi): SignatureVerifier {
  return {
    isValid(message, signature, address) {
      return isValidPersonalMessageSignature(message, signature, { client, address });
    },
    schemeOf(signature) {
      return parseSerializedSignature(signature).signatureScheme;
    },
  };
}
