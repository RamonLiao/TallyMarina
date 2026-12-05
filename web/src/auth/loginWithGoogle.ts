import { getSession, isEnokiWallet, isGoogleWallet } from '@mysten/enoki';
import type { UiWallet } from '@mysten/dapp-kit-core';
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

  await dAppKit.connectWallet({ wallet });
  const jwt = await readIdToken(wallet);
  if (!jwt) throw new ApiClientError('NO_ID_TOKEN', 'The wallet session has no ID token', 0);

  const { nonce, statement } = await postLoginChallenge();
  const { signature } = await dAppKit.signPersonalMessage({ message: new TextEncoder().encode(statement) });
  return postLogin({ jwt, nonce, signature });
}
