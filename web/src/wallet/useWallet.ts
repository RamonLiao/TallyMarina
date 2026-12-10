import { useCurrentAccount, useCurrentWallet } from '@mysten/dapp-kit-react';
import { isEnokiWallet } from '@mysten/enoki';

export interface WalletSeam {
  address: string | null;
  /** The wallet's display name, when one is connected. */
  walletName: string | null;
  /** True only when a wallet is connected and it is not an Enoki (Google sign-in) wallet. */
  external: boolean;
}

/**
 * Which wallet dApp Kit currently has connected. Read-only: nothing in the app signs a transaction through the
 * connected account any more; on-chain actions are signed by the explicitly selected signing credential (src/signing).
 */
export function useWallet(): WalletSeam {
  const account = useCurrentAccount();
  const wallet = useCurrentWallet();

  return {
    address: account?.address ?? null,
    walletName: wallet?.name ?? null,
    external: wallet !== null && wallet !== undefined && !isEnokiWallet(wallet),
  };
}
