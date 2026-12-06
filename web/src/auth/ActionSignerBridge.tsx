import { useEffect } from 'react';
import { useCurrentAccount, useDAppKit } from '@mysten/dapp-kit-react';
import { setActionSigner } from '../api/client';

/**
 * Registers the approval signer while a wallet account is connected. The signer is bound to the
 * account captured by the effect, so signature and reported address always come from the same account;
 * the effect re-runs (and re-registers) when the account changes and clears the signer otherwise.
 */
export function ActionSignerBridge() {
  const dAppKit = useDAppKit();
  const account = useCurrentAccount();

  useEffect(() => {
    if (!account) { setActionSigner(null); return; }
    setActionSigner(async (statement) => {
      const { signature } = await dAppKit.signPersonalMessage({
        message: new TextEncoder().encode(statement),
        account,
      });
      return { signature, address: account.address };
    });
    return () => setActionSigner(null);
  }, [dAppKit, account]);

  return null;
}
