import { useEffect, useRef, useState } from 'react';
import { ApiClientError } from '../../api/client';
import { useUpdatePeriodSettings } from '../../api/hooks';
import type { PeriodSettingsChange } from '../../api/types';
import { useEntityCtx } from '../../app/EntityContext';
import { FirstMonthField, SettingsFieldRow, TimezoneField, type SettingsField } from '../../app/PeriodFields';
import { Button, Card } from '../../components/ui';
import { describeSettingsError } from './settingsErrors';
import './settings.css';

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const FIELDS: readonly string[] = ['timezone', 'firstPeriod', 'fiscalYearStartMonth'];
const BECAME_FIXED = 'Not saved. These settings became fixed while this page was open.';

type Refusal = { field: SettingsField | null; message: string };

export function PeriodSettingsPanel({ entityId }: { entityId: string }) {
  const { periodSettings: saved, refetchPeriods } = useEntityCtx();
  const update = useUpdatePeriodSettings(entityId);
  // Only what was edited: an untouched field follows the saved value when the list is read again.
  const [draft, setDraft] = useState<PeriodSettingsChange>({});
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const timezoneRef = useRef<HTMLSelectElement>(null);
  const firstPeriodRef = useRef<HTMLInputElement>(null);
  const fiscalRef = useRef<HTMLSelectElement>(null);

  // After the render that enables the fields again: a disabled field cannot take focus.
  useEffect(() => {
    if (!refusal?.field) return;
    ({ timezone: timezoneRef, firstPeriod: firstPeriodRef, fiscalYearStartMonth: fiscalRef })[refusal.field].current?.focus();
  }, [refusal]);

  if (!saved) return null;
  const value = { ...saved, ...draft };
  const change = Object.fromEntries(
    Object.entries(draft).filter(([k, v]) => v !== saved[k as SettingsField]),
  ) as PeriodSettingsChange;
  const errorFor = (field: SettingsField) => (refusal?.field === field ? refusal.message : undefined);

  function edit(field: SettingsField, next: string | number) {
    setDraft((d) => ({ ...d, [field]: next }));
    setDone(false);
    setRefusal((r) => (r?.field === field ? null : r));
  }

  async function onSubmit(ev: React.FormEvent) {
    ev.preventDefault();
    setRefusal(null);
    setDone(false);
    setSending(true);
    try {
      await update.mutateAsync(change);
      await refetchPeriods();
      setDraft({});
      setDone(true);
    } catch (e) {
      if (e instanceof ApiClientError && e.code === 'PERIOD_SETTINGS_FIXED') {
        await refetchPeriods();
        setDraft({});
        setRefusal({ field: null, message: BECAME_FIXED });
      } else {
        const field = e instanceof ApiClientError && e.field && FIELDS.includes(e.field) ? e.field as SettingsField : null;
        setRefusal({ field, message: field ? (e as ApiClientError).message : describeSettingsError(e) });
      }
    }
    setSending(false);
  }

  const formError = refusal && refusal.field === null ? <p className="st-error" role="alert">{refusal.message}</p> : null;

  return (
    <Card className="st-panel">
      <h2 className="st-title">Accounting periods</h2>
      {saved.editable ? (
        <form onSubmit={(ev) => { void onSubmit(ev); }}>
          <fieldset className="st-bare" disabled={sending}>
            <div className="st-fields">
              <TimezoneField value={value.timezone} inputRef={timezoneRef} error={errorFor('timezone')}
                onChange={(v) => edit('timezone', v)} />
              <FirstMonthField label="First month" help="Earlier transactions are refused." required
                value={value.firstPeriod} inputRef={firstPeriodRef} error={errorFor('firstPeriod')}
                onChange={(v) => edit('firstPeriod', v)} />
              <SettingsFieldRow label="Fiscal year starts in" error={errorFor('fiscalYearStartMonth')}>
                {(props) => (
                  <select {...props} ref={fiscalRef} className="st-input st-select" value={value.fiscalYearStartMonth}
                    onChange={(e) => edit('fiscalYearStartMonth', Number(e.target.value))}>
                    {MONTH_NAMES.map((name, i) => <option key={name} value={i + 1}>{name}</option>)}
                  </select>
                )}
              </SettingsFieldRow>
            </div>
            <p className="st-note">Changing the timezone or the first month sorts every stored transaction into months again.</p>
            <div>
              <Button type="submit" disabled={Object.keys(change).length === 0}>{sending ? 'Saving…' : 'Save settings'}</Button>
            </div>
          </fieldset>
        </form>
      ) : (
        <>
          <dl className="st-kv">
            <dt>Timezone</dt><dd>{saved.timezone}</dd>
            <dt>First month</dt><dd>{saved.firstPeriod}</dd>
            <dt>Fiscal year starts in</dt><dd>{MONTH_NAMES[saved.fiscalYearStartMonth - 1]}</dd>
          </dl>
          <p className="st-note">These settings are fixed once anything is posted, revalued or locked.</p>
        </>
      )}
      {formError}
      {done && <p className="st-ok" role="status">Settings saved.</p>}
    </Card>
  );
}
