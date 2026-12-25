import { useState } from 'react';
import { useAddresses, useBindAddress, useUnbindAddress } from '../../api/hooks';
import type { AddressRowDTO } from '../../api/types';
import { AddressText, Badge, Button, Card, Table } from '../../components/ui';
import { ConfirmAction } from './ConfirmAction';
import { describeSettingsError, isCompanyGone } from './settingsErrors';
import './settings.css';

// Rows the demo seed bound verbatim can fail this; they are shown as is and can never be ownership-verified.
const CANONICAL = /^0x[0-9a-f]{64}$/;

export function AddressesPanel({ entityId }: { entityId: string }) {
  const { data, error: loadError } = useAddresses(entityId);
  const bind = useBindAddress(entityId);
  const unbind = useUnbindAddress(entityId);
  const [address, setAddress] = useState('');
  const [label, setLabel] = useState('');
  const [error, setError] = useState<string | null>(null);

  const companyLost = isCompanyGone(loadError);

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    setError(null);
    try { await action(); return true; } catch (e) {
      // Company gone: the app-wide handler refreshes the list and the gate deselects; nothing to show here.
      if (!isCompanyGone(e)) setError(describeSettingsError(e));
      return false;
    }
  }

  async function onAdd(ev: React.FormEvent) {
    ev.preventDefault();
    const trimmed = label.trim();
    const ok = await run(() => bind.mutateAsync({ address: address.trim(), ...(trimmed ? { label: trimmed } : {}) }));
    if (ok) { setAddress(''); setLabel(''); }
  }

  const shownError = error ?? (loadError && !companyLost ? describeSettingsError(loadError) : null);

  return (
    <Card className="st-panel">
      <h2 className="st-title">Bookkeeping addresses</h2>
      <Table<AddressRowDTO>
        label="Bookkeeping addresses"
        stack="lg"
        rows={data ?? []}
        getKey={(a) => a.id}
        columns={[
          {
            key: 'address', header: 'Address', label: 'Address', type: 'mono', nowrap: true,
            render: (a) => (
              <div>
                <AddressText address={a.address} />
                {!CANONICAL.test(a.address) && <small className="st-legacy">Legacy demo address — cannot be verified.</small>}
              </div>
            ),
          },
          { key: 'label', header: 'Label', label: 'Label', clip: true, render: (a) => <span title={a.label ?? undefined}>{a.label ?? '—'}</span> },
          {
            key: 'ownership', header: 'Ownership', label: 'Ownership', type: 'badge', nowrap: true,
            render: (a) => a.ownership.verified
              ? <Badge status="AUTO" label="Verified" />
              : <Badge status="DRAFT" label="Unverified" />,
          },
          { key: 'by', header: 'Added by', label: 'Added by', clip: true, render: (a) => <span title={a.addedBy}>{a.addedBy}</span> },
          {
            key: 'action', header: '', action: true,
            render: (a) => (
              <ConfirmAction label="Remove" ariaLabel={`Remove ${a.label ?? a.address}`} busy={unbind.isPending}
                onConfirm={() => { void run(() => unbind.mutateAsync(a.id)); }} />
            ),
          },
        ]}
      />

      <form className="st-form" onSubmit={(ev) => { void onAdd(ev); }}>
        <label className="st-field st-field--grow">
          <span>Address</span>
          <input className="st-input st-input--mono" value={address} onChange={(e) => setAddress(e.target.value)} />
        </label>
        <label className="st-field">
          <span>Label</span>
          <input className="st-input" value={label} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <Button type="submit" disabled={address.trim() === '' || bind.isPending}>Add address</Button>
      </form>
      {shownError && <p className="st-error" role="alert">{shownError}</p>}
    </Card>
  );
}
