import { useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui';

/** Destructive action behind an inline second click (no window.confirm). */
export function ConfirmAction({ label, ariaLabel, busy, onConfirm }: {
  label: string;
  /** Accessible name; also names the confirm button, so rows stay distinguishable. */
  ariaLabel?: string;
  busy?: boolean;
  onConfirm: () => void;
}) {
  const [armed, setArmed] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const restoreFocus = useRef(false);
  const name = ariaLabel ?? label;

  // Keyboard flow: arming moves focus to Cancel; disarming (Cancel, Escape, Confirm) returns it to the trigger.
  useEffect(() => {
    if (armed) wrap.current?.querySelector<HTMLButtonElement>('[data-confirm="cancel"]')?.focus();
    else if (restoreFocus.current) {
      restoreFocus.current = false;
      wrap.current?.querySelector<HTMLButtonElement>('[data-confirm="trigger"]')?.focus();
    }
  }, [armed]);

  function disarm() { restoreFocus.current = true; setArmed(false); }

  // The invisible pair holds the width of the armed state, so arming never moves a column or pushes out of the card.
  return (
    <span
      ref={wrap}
      className="st-confirm"
      onKeyDown={(ev) => { if (armed && ev.key === 'Escape') { ev.stopPropagation(); disarm(); } }}
    >
      <span className="st-confirm__reserve" aria-hidden="true">
        <Button variant="danger" size="sm" tabIndex={-1}>Confirm</Button>
        <Button variant="ghost" size="sm" tabIndex={-1}>Cancel</Button>
      </span>
      {armed ? (
        <span className="st-confirm__live">
          <Button variant="danger" size="sm" disabled={busy} aria-label={`Confirm ${name}`} data-confirm="confirm"
            onClick={() => { disarm(); onConfirm(); }}>Confirm</Button>
          <Button variant="ghost" size="sm" data-confirm="cancel" onClick={disarm}>Cancel</Button>
        </span>
      ) : (
        <span className="st-confirm__live">
          <Button variant="ghost" size="sm" aria-label={name} data-confirm="trigger" onClick={() => setArmed(true)}>{label}</Button>
        </span>
      )}
    </span>
  );
}
