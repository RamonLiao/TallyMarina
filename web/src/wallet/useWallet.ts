import { useCallback } from 'react';
import { useDAppKit, useCurrentAccount, useCurrentWallet } from '@mysten/dapp-kit-react';
import { isEnokiWallet } from '@mysten/enoki';
import { Transaction } from '@mysten/sui/transactions';

export interface WalletSeam {
  address: string | null;
  /** The wallet's display name, when one is connected. */
  walletName: string | null;
  /** True only when a wallet is connected and it is not an Enoki (Google sign-in) wallet. */
  external: boolean;
  signAndExecute(txKind: string): Promise<{ digest: string }>;
}

export function useWallet(): WalletSeam {
  const dAppKit = useDAppKit();
  const account = useCurrentAccount();
  const wallet = useCurrentWallet();

  const signAndExecute = useCallback(
    async (txKind: string): Promise<{ digest: string }> => {
      const transaction = Transaction.from(txKind);
      const result = await dAppKit.signAndExecuteTransaction({ transaction });
      if ('FailedTransaction' in result && result.FailedTransaction) {
        const msg =
          (result.FailedTransaction as { status?: { error?: { message?: string } } })
            ?.status?.error?.message ?? 'Transaction failed';
        throw new Error(msg);
      }
      return { digest: (result as { Transaction: { digest: string } }).Transaction.digest };
    },
    [dAppKit],
  );

  return {
    address: account?.address ?? null,
    walletName: wallet?.name ?? null,
    external: wallet !== null && wallet !== undefined && !isEnokiWallet(wallet),
    signAndExecute,
  };
}
