import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useEntityCtx } from '../../app/EntityContext';
import { STATUS_WORDS, monthKind, monthLabel } from '../../lib/periodLabel';
import { PeriodStatusMark } from './PeriodStatusMark';

const LIST_ID = 'period-list';
const TYPE_RESET_MS = 500;
const optionId = (periodId: string) => `period-${periodId}`;

/**
 * The accounting month in the top bar: a button that opens a listbox. Not a <select>: a closed one changes value on
 * each arrow key on Windows and Linux, and here every change clears unsent forms. Only Enter, Space or a click switch.
 */
export function PeriodSwitcher() {
  const { entity, period, periods, periodsFailed, setPeriodId } = useEntityCtx();
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const typed = useRef({ text: '', at: 0 });
  const shownBefore = useRef('');
  // Newest first.
  const rows = [...periods].reverse();
  const current = period?.periodId ?? '';

  useEffect(() => {
    if (shownBefore.current && current && shownBefore.current !== current && period) {
      setAnnouncement(`Showing ${monthLabel(period)}`);
    }
    shownBefore.current = current;
  }, [current, period]);

  useLayoutEffect(() => { if (open) list.current?.focus(); }, [open]);
  useEffect(() => {
    if (open && highlight) document.getElementById(optionId(highlight))?.scrollIntoView?.({ block: 'nearest' });
  }, [open, highlight]);

  useEffect(() => {
    if (!open) return;
    const onDown = (ev: MouseEvent) => { if (!root.current?.contains(ev.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  if (!entity) return null;
  if (!period) return periodsFailed ? null : <span className="period-loading">Loading…</span>;

  const openList = () => { setHighlight(current); typed.current = { text: '', at: 0 }; setOpen(true); };
  const close = () => { setOpen(false); toggle.current?.focus(); };
  const choose = (periodId: string) => { setPeriodId(periodId); close(); };
  // The highlighted month can leave the list while it is open (a re-read).
  const highlighted = rows.some((r) => r.periodId === highlight) ? highlight : current;

  function onListKey(ev: React.KeyboardEvent) {
    const at = rows.findIndex((r) => r.periodId === highlighted);
    const move = (i: number) => setHighlight(rows[Math.max(0, Math.min(rows.length - 1, i))]!.periodId);
    switch (ev.key) {
      case 'ArrowDown': ev.preventDefault(); move(at + 1); return;
      case 'ArrowUp': ev.preventDefault(); move(at - 1); return;
      case 'Home': ev.preventDefault(); move(0); return;
      case 'End': ev.preventDefault(); move(rows.length - 1); return;
      case 'Enter':
      case ' ': ev.preventDefault(); choose(highlighted); return;
      case 'Escape': ev.preventDefault(); ev.stopPropagation(); close(); return;
      // Not prevented: the browser then moves on from the button, to the control after or before it.
      case 'Tab': close(); return;
    }
    if (/^[0-9-]$/.test(ev.key)) {
      const now = Date.now();
      const text = (now - typed.current.at > TYPE_RESET_MS ? '' : typed.current.text) + ev.key;
      typed.current = { text, at: now };
      const hit = rows.find((r) => r.periodId.includes(text));
      if (hit) setHighlight(hit.periodId);
    }
  }

  const kind = monthKind(period);
  const [word, ...rest] = STATUS_WORDS[kind].split(' · ');

  return (
    <div className="period-switcher" ref={root}>
      <button
        type="button"
        ref={toggle}
        className="period-toggle"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? LIST_ID : undefined}
        aria-label={`Accounting month: ${monthLabel(period)}`}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={(ev) => {
          if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
          ev.preventDefault();
          openList();
        }}
      >
        <PeriodStatusMark kind={kind} />
        <span className="period-text">
          <span className="period-month">{period.periodId}</span>
          <span className="period-status"> · {word}</span>
          {rest.length > 0 && <span className="period-anchored"> · {rest.join(' · ')}</span>}
        </span>
        <svg aria-hidden="true" className="period-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      {open && (
        <ul
          id={LIST_ID}
          ref={list}
          className="period-pop"
          role="listbox"
          tabIndex={-1}
          aria-label="Accounting month"
          aria-activedescendant={optionId(highlighted)}
          onKeyDown={onListKey}
        >
          {rows.map((r) => (
            <li
              key={r.periodId}
              id={optionId(r.periodId)}
              role="option"
              aria-selected={r.periodId === current}
              className={`period-option${r.periodId === highlighted ? ' is-active' : ''}`}
              onClick={() => choose(r.periodId)}
            >
              <PeriodStatusMark kind={monthKind(r)} />
              <span className="period-option-month">{r.periodId}</span>
              <span className="period-option-status">{STATUS_WORDS[monthKind(r)]}</span>
            </li>
          ))}
        </ul>
      )}
      <span className="sr-only" role="status">{announcement}</span>
    </div>
  );
}
