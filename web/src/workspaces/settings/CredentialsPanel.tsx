import { useState } from 'react';
import { useCurrentAccount, useCurrentWallet, useDAppKit, useWallets } from '@mysten/dapp-kit-react';
import type { UiWallet } from '@mysten/dapp-kit-core';
import { isEnokiWallet } from '@mysten/enoki';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { useLinkWallet, useMe, useRevokeCredential } from '../../api/hooks';
import type { CredentialDTO } from '../../api/types';
import { Button, Card, Table } from '../../components/ui';
import { ConfirmAction } from './ConfirmAction';
import { describeSettingsError } from './settingsErrors';
import './settings.css';

const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const KIND_LABEL: Record<CredentialDTO['kind'], string> = { zklogin: 'Google sign-in', wallet: 'External wallet' };

export function CredentialsPanel() {
  const dAppKit = useDAppKit();
  const account = useCurrentAccount();
  const wallet = useCurrentWallet();
  const { data, error: loadError } = useMe();
  const link = useLinkWallet();
  const revoke = useRevokeCredential();
  const [error, setError] = useState<string | null>(null);
  const wallets = useWallets();
  const [picking, setPicking] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState(false);

  const credentials = data?.credentials ?? [];
  // Only a non-Enoki wallet can be linked; the Google (Enoki) address is already listed as the sign-in credential.
  const linkable = account !== null && wallet !== null && !isEnokiWallet(wallet)
    && !credentials.some((c) => normalizeSuiAddress(c.address) === normalizeSuiAddress(account.address));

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

  async function run(action: () => Promise<unknown>) {
    setError(null);
    try { await action(); } catch (e) { setError(describeSettingsError(e)); }
  }

  function onLink() {
    if (!account) return;
    // The account is captured now and passed explicitly: the statement names THIS address, so it must be signed by it.
    void run(() => link.mutateAsync({
      address: account.address,
      sign: async (statement) => (await dAppKit.signPersonalMessage({ message: new TextEncoder().encode(statement), account })).signature,
    }));
  }

  const signer = account === null || wallet === null
    ? 'No wallet connected — sign in again with Google to approve actions.'
    : isEnokiWallet(wallet)
      ? 'Currently connected: Google sign-in'
      : `Currently connected: ${wallet.name} (${shortAddress(account.address)})`;

  const shownError = error ?? (loadError ? describeSettingsError(loadError) : null);

  return (
    <Card className="st-panel">
      <h2 className="st-title">Signing credentials</h2>
      <p className="st-note">Approvals are signed with the wallet that is currently connected. An external wallet must be linked here before it can sign.</p>

      <Table<CredentialDTO>
        label="Signing credentials"
        rows={credentials}
        getKey={(c) => c.address}
        columns={[
          { key: 'kind', header: 'Kind', render: (c) => <span>{KIND_LABEL[c.kind]}</span> },
          { key: 'address', header: 'Address', type: 'mono', render: (c) => <span>{c.address}</span> },
          {
            key: 'action', header: '',
            render: (c) => c.kind === 'wallet'
              ? <ConfirmAction label="Remove" ariaLabel={`Remove ${c.address}`} busy={revoke.isPending}
                  onConfirm={() => { void run(() => revoke.mutateAsync(c.address)); }} />
              : null,
          },
        ]}
      />

      <div className="st-form">
        <Button variant="ghost" aria-expanded={picking} onClick={() => setPicking((v) => !v)}>Add external wallet</Button>
        {linkable && <Button disabled={link.isPending} onClick={onLink}>Link this wallet</Button>}
      </div>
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
      <p className="st-note">{signer}</p>
      {shownError && <p className="st-error" role="alert">{shownError}</p>}
    </Card>
  );
}
