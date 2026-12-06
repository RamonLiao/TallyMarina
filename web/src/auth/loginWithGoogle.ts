import { getSession, isEnokiWallet, isGoogleWallet } from '@mysten/enoki';
import type { UiWallet } from '@mysten/dapp-kit-core';
import { getWalletFeature } from '@wallet-standard/ui';
import { ApiClientError } from '../api/client';
import { postLogin, postLoginChallenge } from '../api/endpoints';
import type { AccountDTO } from '../api/types';

/** The slice of dApp Kit this flow needs (the real `dAppKit` satisfies it). */
export interface LoginKit {
  stores: { $wallets: { get(): readonly UiWallet[] } };
  connectWallet(args: { wallet: UiWallet }): Promise<unknown>;
  signPersonalMessage(args: { message: Uint8Array }): Promise<{ signature: string }>;
}

// Everything Enoki-specific lives in these two functions.

export function findGoogleWallet(wallets: readonly UiWallet[]): UiWallet | undefined {
  return wallets.find((w) => isEnokiWallet(w) && isGoogleWallet(w));
}

/**
 * Disconnects the Enoki Google wallet ITSELF through its own wallet-standard `standard:disconnect`
 * feature (Enoki clears its stored session and ephemeral key). `dAppKit.disconnectWallet()` cannot be
 * used for this: it only disconnects whichever wallet dApp Kit currently has selected.
 */
export async function disconnectGoogleWallet(dAppKit: Pick<LoginKit, 'stores'>): Promise<void> {
  const wallet = findGoogleWallet(dAppKit.stores.$wallets.get());
  if (!wallet) return;
  const { disconnect } = getWalletFeature(wallet, 'standard:disconnect') as { disconnect(): Promise<void> };
  await disconnect();
}

/** The Google ID token of the connected Enoki wallet, or null when the wallet holds none. */
export async function readIdToken(wallet: UiWallet): Promise<string | null> {
  const session = await getSession(wallet);
  return session?.jwt ?? null;
}

/**
 * Google sign-in: connect the Enoki wallet (opens the OAuth popup), take its ID token, then prove
 * control of the derived address by signing the server-issued statement. The token and signature
 * go straight to POST /auth/login; nothing is kept in web storage (the server sets an httpOnly cookie).
 */
export async function loginWithGoogle(dAppKit: LoginKit): Promise<AccountDTO> {
  const wallet = findGoogleWallet(dAppKit.stores.$wallets.get());
  if (!wallet) throw new ApiClientError('NO_GOOGLE_WALLET', 'Google sign-in is not available', 0);

  // Every sign-in goes through Google. Enoki's connect() returns at once when it still holds accounts and
  // getSession() then returns the stored (possibly someone else's, possibly expired) token, so drop any
  // existing session first. A failure here aborts the login rather than risk posting a stale token.
  await disconnectGoogleWallet(dAppKit);
  await dAppKit.connectWallet({ wallet });
  const jwt = await readIdToken(wallet);
  if (!jwt) throw new ApiClientError('NO_ID_TOKEN', 'The wallet session has no ID token', 0);

  const { nonce, statement } = await postLoginChallenge();
  const { signature } = await dAppKit.signPersonalMessage({ message: new TextEncoder().encode(statement) });
  return postLogin({ jwt, nonce, signature });
}
