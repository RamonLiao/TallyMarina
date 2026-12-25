// The timezone and first-month fields, shared by Create company and the Settings block.
import { useId, type Ref } from 'react';

export type SettingsField = 'timezone' | 'firstPeriod' | 'fiscalYearStartMonth';

/** Full IANA names by region. UTC and the value held are added when the browser's list does not have them. */
function zoneGroups(current: string): Array<[string, string[]]> {
  const names = new Set([...Intl.supportedValuesOf('timeZone'), 'UTC', current]);
  const groups = new Map<string, string[]>();
  for (const name of [...names].sort()) {
    const region = name.includes('/') ? name.slice(0, name.indexOf('/')) : 'Other';
    groups.set(region, [...(groups.get(region) ?? []), name]);
  }
  return [...groups];
}

/** One labelled control with its helper text and, under that, the server's refusal of it. */
export function SettingsFieldRow({ label, help, error, children }: {
  label: string;
  help?: string;
  error?: string;
  children: (props: { id: string; 'aria-describedby': string | undefined; 'aria-invalid': true | undefined }) => React.ReactNode;
}) {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  return (
    <div className="st-field">
      <label htmlFor={id}>{label}</label>
      {children({ id, 'aria-describedby': [helpId, errorId].filter(Boolean).join(' ') || undefined, 'aria-invalid': error ? true : undefined })}
      {help && <span id={helpId} className="st-note">{help}</span>}
      {error && <span id={errorId} className="st-error">{error}</span>}
    </div>
  );
}

export function TimezoneField({ value, onChange, error, inputRef }: {
  value: string; onChange: (v: string) => void; error?: string; inputRef?: Ref<HTMLSelectElement>;
}) {
  return (
    <SettingsFieldRow label="Timezone" help="Decides which month a transaction falls in." error={error}>
      {(props) => (
        <select {...props} ref={inputRef} className="st-input st-select" value={value} onChange={(e) => onChange(e.target.value)}>
          {zoneGroups(value).map(([region, names]) => (
            <optgroup key={region} label={region}>
              {names.map((name) => <option key={name} value={name}>{name}</option>)}
            </optgroup>
          ))}
        </select>
      )}
    </SettingsFieldRow>
  );
}

/** Only the shape is checked here; whether the month is acceptable is the server's answer. */
export function FirstMonthField({ label, help, required, value, onChange, error, inputRef }: {
  label: string; help: string; required?: boolean; value: string; onChange: (v: string) => void; error?: string; inputRef?: Ref<HTMLInputElement>;
}) {
  return (
    <SettingsFieldRow label={label} help={help} error={error}>
      {(props) => (
        <input {...props} ref={inputRef} className="st-input st-input--mono" type="text" required={required}
          placeholder="YYYY-MM" pattern="\d{4}-\d{2}" title="YYYY-MM, for example 2026-04"
          value={value} onChange={(e) => onChange(e.target.value)} />
      )}
    </SettingsFieldRow>
  );
}
