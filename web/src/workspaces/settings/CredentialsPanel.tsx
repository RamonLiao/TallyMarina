import { useState } from 'react';
import { useCurrentAccount, useCurrentWallet, useDAppKit } from '@mysten/dapp-kit-react';
import { isEnokiWallet } from '@mysten/enoki';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { useLinkWallet, useMe, useRevokeCredential } from '../../api/hooks';
import type { CredentialDTO } from '../../api/types';
import { AddressText, Button, Card, Table } from '../../components/ui';
import { KIND_LABEL } from '../../signing/labels';
import { useSigningCredential } from '../../signing/SigningCredentialContext';
import { SigningCredentialPicker, SigningRestore } from '../../signing/SigningCredentialPicker';
import { ExternalWalletPicker } from '../../wallet/ExternalWalletPicker';
import { ConfirmAction } from './ConfirmAction';
import { describeSettingsError } from './settingsErrors';
import './settings.css';

export function CredentialsPanel() {
  const dAppKit = useDAppKit();
  const account = useCurrentAccount();
  const wallet = useCurrentWallet();
  const { data, error: loadError } = useMe();
  const link = useLinkWallet();
  const revoke = useRevokeCredential();
  const { credential: signing, available } = useSigningCredential();
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const credentials = data?.credentials ?? [];
  // Only a non-Enoki wallet can be linked; the Google (Enoki) address is already listed as the sign-in credential.
  const linkable = account !== null && wallet !== null && !isEnokiWallet(wallet)
    && !credentials.some((c) => normalizeSuiAddress(c.address) === normalizeSuiAddress(account.address));

  async function run(action: () => Promise<unknown>) {
    setError(null); setOk(null);
    try { await action(); } catch (e) { setError(describeSettingsError(e)); }
  }

  /** Removing the credential that is used for signing moves signing to the default one; say so. */
  async function onRemove(c: CredentialDTO) {
    const wasSigning = signing !== null && normalizeSuiAddress(signing.address) === normalizeSuiAddress(c.address);
    const rest = available.filter((a) => normalizeSuiAddress(a.address) !== normalizeSuiAddress(c.address));
    await run(async () => {
      await revoke.mutateAsync(c.address);
      if (!wasSigning || rest.length === 0) return;
      const next = rest.find((a) => a.kind === 'zklogin') ?? rest[0]!;
      setOk(next.kind === 'zklogin' ? `Removed. Signing switched back to ${KIND_LABEL.zklogin}.` : `Removed. Now signing with ${next.label}.`);
    });
  }

  function onLink() {
    if (!account) return;
    // The account is captured now and passed explicitly: the statement names THIS address, so it must be signed by it.
    void run(() => link.mutateAsync({
      address: account.address,
      sign: async (statement) => (await dAppKit.signPersonalMessage({ message: new TextEncoder().encode(statement), account })).signature,
    }));
  }

  const shownError = error ?? (loadError ? describeSettingsError(loadError) : null);

  return (
    <Card className="st-panel" id="signing-credentials">
      <h2 className="st-title">Signing credentials</h2>
      <p className="st-note">Sign-offs and on-chain actions are signed with the credential marked &quot;Used for signing&quot;. Connecting a wallet elsewhere in the app does not change it.</p>
      <SigningRestore />

      <Table<CredentialDTO>
        label="Signing credentials"
        stack="sm"
        rows={credentials}
        getKey={(c) => c.address}
        columns={[
          { key: 'kind', header: 'Kind', label: 'Kind', nowrap: true, render: (c) => (
            <span>
              {KIND_LABEL[c.kind]}
              {signing !== null && normalizeSuiAddress(signing.address) === normalizeSuiAddress(c.address) && <span className="st-mark"> Used for signing</span>}
            </span>
          ) },
          { key: 'address', header: 'Address', label: 'Address', type: 'mono', nowrap: true, render: (c) => <AddressText address={c.address} /> },
          {
            key: 'action', header: '', action: true,
            render: (c) => c.kind === 'wallet'
              ? <ConfirmAction label="Remove" ariaLabel={`Remove ${c.address}`} busy={revoke.isPending}
                  onConfirm={() => { void onRemove(c); }} />
              : null,
          },
        ]}
      />

      <SigningCredentialPicker onSelected={(c) => { setError(null); setOk(`Now signing with ${c.label}.`); }} />
      {ok && <p className="st-ok" role="status">{ok}</p>}

      <div className="st-form">
        <ExternalWalletPicker label="Add external wallet" />
        {linkable && <Button disabled={link.isPending} onClick={onLink}>Link this wallet</Button>}
      </div>
      {shownError && <p className="st-error" role="alert">{shownError}</p>}
    </Card>
  );
}
