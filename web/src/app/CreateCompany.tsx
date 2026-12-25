import { useEffect, useRef, useState } from 'react';
import { useCreateEntity } from '../api/hooks';
import { ApiClientError } from '../api/client';
import { Button, Card } from '../components/ui';
import { describeSettingsError } from '../workspaces/settings/settingsErrors';
import '../workspaces/settings/settings.css';
import { useEntityCtx } from './EntityContext';
import { FirstMonthField, TimezoneField } from './PeriodFields';

// Mirrors the server's 1-80 code points after trim; the server also rejects control characters and is the authority.
const MAX_CODE_POINTS = 80;

type Refusal = { field: 'timezone' | 'firstPeriod' | null; message: string };

export function CreateCompany() {
  const { setEntity } = useEntityCtx();
  const create = useCreateEntity();
  const [name, setName] = useState('');
  const [timezone, setTimezone] = useState('Asia/Taipei');
  const [firstPeriod, setFirstPeriod] = useState('');
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const timezoneRef = useRef<HTMLSelectElement>(null);
  const firstPeriodRef = useRef<HTMLInputElement>(null);
  const trimmed = name.trim();
  const length = [...trimmed].length;
  const valid = length >= 1 && length <= MAX_CODE_POINTS;

  // After the render that enables the fields again: a disabled field cannot take focus.
  useEffect(() => {
    if (refusal?.field) (refusal.field === 'timezone' ? timezoneRef : firstPeriodRef).current?.focus();
  }, [refusal]);

  const edited = (field: Refusal['field']) => setRefusal((r) => (r?.field === field ? null : r));
  const errorFor = (field: Refusal['field']) => (refusal?.field === field ? refusal.message : undefined);

  async function onSubmit(ev: React.FormEvent) {
    ev.preventDefault();
    if (!valid) return;
    setRefusal(null);
    setSending(true);
    try {
      setEntity(await create.mutateAsync({ displayName: trimmed, timezone, ...(firstPeriod ? { firstPeriod } : {}) }));
    } catch (e) {
      const field = e instanceof ApiClientError && (e.field === 'timezone' || e.field === 'firstPeriod') ? e.field : null;
      setRefusal({ field, message: field ? (e as ApiClientError).message : describeSettingsError(e) });
      setSending(false);
    }
  }

  return (
    <Card className="st-panel st-create">
      <h1 className="st-title">Create your company</h1>
      <form className="st-form st-form--column" onSubmit={(ev) => { void onSubmit(ev); }}>
        <fieldset className="st-bare" disabled={sending}>
          <label className="st-field">
            <span>Company name</span>
            <input className="st-input" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <TimezoneField value={timezone} inputRef={timezoneRef} error={errorFor('timezone')}
            onChange={(v) => { setTimezone(v); edited('timezone'); }} />
          <FirstMonthField label="First month (optional)"
            help="Leave it empty to start the books in the current month. Earlier transactions are refused."
            value={firstPeriod} inputRef={firstPeriodRef} error={errorFor('firstPeriod')}
            onChange={(v) => { setFirstPeriod(v); edited('firstPeriod'); }} />
        </fieldset>
        <p className="st-note">You can change these in Settings until something is posted.</p>
        <Button type="submit" disabled={!valid || sending}>{sending ? 'Creating…' : 'Create company'}</Button>
      </form>
      {refusal && refusal.field === null && <p className="st-error" role="alert">{refusal.message}</p>}
    </Card>
  );
}
