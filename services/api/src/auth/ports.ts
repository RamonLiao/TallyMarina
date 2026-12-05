export interface IdentityClaims { provider: 'google'; subject: string; email: string }
/** Invalid token -> throws ApiError(401, 'INVALID_ID_TOKEN'). */
export interface IdTokenVerifier { verify(jwt: string): Promise<IdentityClaims> }
export interface ZkAddressResolver { resolve(jwt: string): Promise<string> }
export interface SignatureVerifier {
  /** false for malformed / invalid / wrong-address signatures; throws only on environmental failure. */
  isValid(message: Uint8Array, signature: string, address: string): Promise<boolean>;
  schemeOf(signature: string): string;
}
export interface AuthDeps { idToken: IdTokenVerifier; zkAddress: ZkAddressResolver; signatures: SignatureVerifier; now: () => number }
