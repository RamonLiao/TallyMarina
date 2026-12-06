import { useState } from 'react';
import { useCreateEntity } from '../api/hooks';
import { Button, Card } from '../components/ui';
import { describeSettingsError } from '../workspaces/settings/settingsErrors';
import '../workspaces/settings/settings.css';
import { useEntityCtx } from './EntityContext';

// Mirrors the server's 1-80 code points after trim; the server also rejects control characters and is the authority.
const MAX_CODE_POINTS = 80;

export function CreateCompany() {
  const { setEntity } = useEntityCtx();
  const create = useCreateEntity();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const trimmed = name.trim();
  const length = [...trimmed].length;
  const valid = length >= 1 && length <= MAX_CODE_POINTS;

  async function onSubmit(ev: React.FormEvent) {
    ev.preventDefault();
    if (!valid) return;
    setError(null);
    try {
      setEntity(await create.mutateAsync(trimmed));
    } catch (e) {
      setError(describeSettingsError(e));
    }
  }

  return (
    <Card className="st-panel st-create">
      <h1 className="st-title">Create your company</h1>
      <form className="st-form" onSubmit={(ev) => { void onSubmit(ev); }}>
        <label className="st-field st-field--grow">
          <span>Company name</span>
          <input className="st-input" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <Button type="submit" disabled={!valid || create.isPending}>Create company</Button>
      </form>
      {error && <p className="st-error" role="alert">{error}</p>}
    </Card>
  );
}
