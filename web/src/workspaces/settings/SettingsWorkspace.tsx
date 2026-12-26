import { useEntityCtx } from '../../app/EntityContext';
import { useAuth } from '../../auth/AuthContext';
import { MembersPanel } from './MembersPanel';
import { SignersPanel } from './SignersPanel';
import { AddressesPanel } from './AddressesPanel';
import { CredentialsPanel } from './CredentialsPanel';
import { PeriodSettingsPanel } from './PeriodSettingsPanel';
import './settings.css';

export function SettingsWorkspace() {
  const { entity } = useEntityCtx();
  const { account } = useAuth();
  if (!entity) return null;
  return (
    <div className="st-workspace">
      <p className="st-note">Company: <strong>{entity.displayName}</strong></p>
      <MembersPanel entityId={entity.id} selfAccountId={account?.id ?? null} />
      {/* Keyed by company: an open confirm box, a message or a 202 hold never carries over to another company's proposal with the same id. */}
      <SignersPanel key={entity.id} entityId={entity.id} selfEmail={account?.email ?? null} />
      <AddressesPanel entityId={entity.id} />
      <PeriodSettingsPanel key={`periods-${entity.id}`} entityId={entity.id} />
      <CredentialsPanel />
    </div>
  );
}
