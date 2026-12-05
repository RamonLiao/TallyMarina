import { useState } from 'react';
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
  const name = ariaLabel ?? label;
  if (!armed) {
    return <Button variant="ghost" size="sm" aria-label={name} onClick={() => setArmed(true)}>{label}</Button>;
  }
  return (
    <span className="st-confirm">
      <Button variant="danger" size="sm" disabled={busy} aria-label={`Confirm ${name}`}
        onClick={() => { setArmed(false); onConfirm(); }}>Confirm</Button>
      <Button variant="ghost" size="sm" onClick={() => setArmed(false)}>Cancel</Button>
    </span>
  );
}
