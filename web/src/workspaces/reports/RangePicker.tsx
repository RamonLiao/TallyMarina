// Month, quarter or year. Ranges and their labels are the server's (`rollups`); nothing is computed from a month id.
import { useId } from 'react';
import type { PeriodDTO, PeriodRollupDTO } from '../../api/types';
import '../settings/settings.css';
import './reports.css';

export type RangeKind = 'MONTH' | PeriodRollupDTO['kind'];

const KINDS: Array<[RangeKind, string]> = [['MONTH', 'Month'], ['QUARTER', 'Quarter'], ['YEAR', 'Year']];

/** Whether `month` lies in the range, by position in the server's list. */
export function holds(periods: PeriodDTO[], range: PeriodRollupDTO, month: string): boolean {
  const index = (id: string) => periods.findIndex((p) => p.periodId === id);
  const at = index(month);
  return at >= 0 && index(range.from) <= at && at <= index(range.to);
}

export function RangePicker({ kind, onKind, monthText, options, selected, onSelect, hasOpen }: {
  kind: RangeKind;
  onKind: (k: RangeKind) => void;
  /** The chosen month and its status: the top bar is where a month is chosen. */
  monthText: string | null;
  /** The ranges of this kind, newest first. */
  options: PeriodRollupDTO[];
  selected: PeriodRollupDTO | undefined;
  onSelect: (from: string) => void;
  /** The report on screen includes a month that is not locked. */
  hasOpen: boolean;
}) {
  const name = useId();
  return (
    <div className="reports-range">
      <div className="reports-range__row">
        <fieldset className="reports-kind">
          <legend className="sr-only">Report range</legend>
          {KINDS.map(([id, label]) => (
            <label key={id}>
              <input type="radio" name={name} checked={kind === id} onChange={() => onKind(id)} />
              {label}
            </label>
          ))}
        </fieldset>
        {kind === 'MONTH' ? (
          monthText && <p className="month-reason reports-range__month">{monthText}</p>
        ) : (
          <>
            <label className="st-field reports-range__select">
              <span>{kind === 'QUARTER' ? 'Quarter' : 'Year'}</span>
              <select className="st-input st-select" value={selected?.from ?? ''} onChange={(e) => onSelect(e.target.value)}>
                {options.map((r) => <option key={r.from} value={r.from}>{r.label}</option>)}
              </select>
            </label>
            {selected && (
              <p className="reports-covers">
                {selected.from === selected.to ? `Covers ${selected.from}` : `Covers ${selected.from} to ${selected.to}`}
              </p>
            )}
          </>
        )}
      </div>
      {kind !== 'MONTH' && hasOpen && (
        <p className="reports-open" role="note"><span aria-hidden="true">ℹ </span>Includes months that are not locked</p>
      )}
    </div>
  );
}
