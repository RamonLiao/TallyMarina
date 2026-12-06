import { useState } from 'react';
import { useDAppKit, useWallets } from '@mysten/dapp-kit-react';
import type { UiWallet } from '@mysten/dapp-kit-core';
import { isEnokiWallet } from '@mysten/enoki';
import { Button } from '../components/ui';
import '../workspaces/settings/settings.css';

/**
 * Toggle + list of the registered non-Enoki wallets. dApp Kit's ConnectModal is not used: its React wrapper does not
 * forward refs under React 18, so opening it programmatically is a silent no-op.
 */
export function ExternalWalletPicker({ label }: { label: string }) {
  const dAppKit = useDAppKit();
  const wallets = useWallets();
  const [picking, setPicking] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState(false);

  // The Google (Enoki) wallet is the sign-in wallet; this picker is only for adding another one.
  const externalWallets = wallets.filter((w: UiWallet) => !isEnokiWallet(w));

  async function onConnect(w: UiWallet) {
    setConnecting(true); setConnectError(false);
    try {
      await dAppKit.connectWallet({ wallet: w });
      setPicking(false);
    } catch {
      setConnectError(true);
    } finally {
      setConnecting(false);
    }
  }

  return (
    <div className="st-ext">
      <Button variant="ghost" aria-expanded={picking} onClick={() => setPicking((v) => !v)}>{label}</Button>
      {picking && (
        <div className="st-picker" role="group" aria-label="External wallets">
          {externalWallets.length === 0
            ? <p className="st-note">No wallet extension detected in this browser.</p>
            : externalWallets.map((w: UiWallet) => (
              <Button key={w.name} variant="ghost" disabled={connecting} onClick={() => { void onConnect(w); }}>
                {w.icon ? <img src={w.icon} alt="" width={16} height={16} /> : null}
                {w.name}
              </Button>
            ))}
          {connectError && <p className="st-error" role="alert">Could not connect that wallet.</p>}
        </div>
      )}
    </div>
  );
}
