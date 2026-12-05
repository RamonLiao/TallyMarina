import { useEffect, useState } from 'react';
import { useEntityCtx } from '../../app/EntityContext';
import { useInviteMember, useMembers, useRemoveMember, useRevokeInvitation } from '../../api/hooks';
import type { InvitationDTO, MemberDTO } from '../../api/types';
import { Button, Card, Table } from '../../components/ui';
import { ConfirmAction } from './ConfirmAction';
import { describeSettingsError, isCompanyGone } from './settingsErrors';
import { useCompanyGone } from './useCompanyGone';
import './settings.css';

export function MembersPanel({ entityId, selfAccountId }: { entityId: string; selfAccountId: string | null }) {
  const { setEntity } = useEntityCtx();
  const gone = useCompanyGone();
  const { data, error: loadError } = useMembers(entityId);
  const invite = useInviteMember(entityId);
  const revoke = useRevokeInvitation(entityId);
  const remove = useRemoveMember(entityId);
  const [email, setEmail] = useState('');
  const [invited, setInvited] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const companyLost = isCompanyGone(loadError);
  useEffect(() => { if (companyLost) void gone(); }, [companyLost, gone]);

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    setError(null);
    try { await action(); return true; } catch (e) {
      if (isCompanyGone(e)) void gone(); else setError(describeSettingsError(e));
      return false;
    }
  }

  async function onInvite(ev: React.FormEvent) {
    ev.preventDefault();
    setInvited(false);
    if (await run(() => invite.mutateAsync(email.trim()))) { setInvited(true); setEmail(''); }
  }

  async function onRemove(accountId: string) {
    setInvited(false);
    // Leaving: the hook already refreshed the company list, so deselecting now lets the gate pick the next view.
    if (await run(() => remove.mutateAsync(accountId)) && accountId === selfAccountId) setEntity(null);
  }

  return (
    <Card className="st-panel">
      <h2 className="st-title">Members</h2>
      <p className="st-note">No email is sent. Ask your colleague to sign in with the Google account for this address.</p>

      <Table<MemberDTO>
        label="Members"
        rows={data?.members ?? []}
        getKey={(m) => m.accountId}
        columns={[
          { key: 'email', header: 'Email', render: (m) => <span>{m.email}</span> },
          { key: 'joined', header: 'Joined', render: (m) => <span>{m.joinedAt.slice(0, 10)}</span> },
          {
            key: 'action', header: '',
            render: (m) => m.accountId === selfAccountId
              ? <ConfirmAction label="Leave company" busy={remove.isPending} onConfirm={() => { void onRemove(m.accountId); }} />
              : <ConfirmAction label="Remove" ariaLabel={`Remove ${m.email}`} busy={remove.isPending} onConfirm={() => { void onRemove(m.accountId); }} />,
          },
        ]}
      />

      {(data?.invitations.length ?? 0) > 0 && (
        <>
          <h3 className="st-subtitle">Open invitations</h3>
          <Table<InvitationDTO>
            label="Open invitations"
            rows={data!.invitations}
            getKey={(i) => i.id}
            columns={[
              { key: 'email', header: 'Email', render: (i) => <span>{i.email}</span> },
              { key: 'by', header: 'Invited by', render: (i) => <span>{i.invitedBy}</span> },
              {
                key: 'action', header: '',
                render: (i) => (
                  <ConfirmAction label="Revoke" ariaLabel={`Revoke ${i.email}`} busy={revoke.isPending}
                    onConfirm={() => { setInvited(false); void run(() => revoke.mutateAsync(i.id)); }} />
                ),
              },
            ]}
          />
        </>
      )}

      <form className="st-form" onSubmit={(ev) => { void onInvite(ev); }}>
        <label className="st-field">
          <span>Email</span>
          <input className="st-input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <Button type="submit" disabled={email.trim() === '' || invite.isPending}>Invite</Button>
      </form>
      {invited && <p className="st-ok" role="status">Invitation recorded. They will join the next time they sign in.</p>}
      {(error ?? (loadError && !companyLost ? describeSettingsError(loadError) : null)) && (
        <p className="st-error" role="alert">{error ?? describeSettingsError(loadError)}</p>
      )}
    </Card>
  );
}
