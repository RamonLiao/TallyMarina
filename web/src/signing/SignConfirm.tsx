import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Button } from '../components/ui';
import type { ChainPhase } from '../api/chain';
import { useSigningCredential } from './SigningCredentialContext';
import '../workspaces/settings/settings.css';

export interface SignConfirmProps {
  /** Second line (`p.st-note`): what exactly is about to be signed. */
  detail?: ReactNode;
  confirmLabel: string;
  confirmVariant?: 'primary' | 'danger';
  /** From `useChainAction`: while not idle the confirm button reads Signing… / Submitting… and ignores clicks. */
  phase: ChainPhase;
  onConfirm(): void;
  onCancel(): void;
  /** For the trigger's `aria-controls`. */
  id?: string;
}

const BUSY_TEXT: Record<Exclude<ChainPhase, 'idle'>, string> = { signing: 'Signing…', submitting: 'Submitting…' };

/**
 * Names the credential that is about to sign, before every signature. A block under the control that opened it, never
 * inside a table cell. One use per opening: the parent closes it when the action ends. The confirm button is
 * `aria-disabled` while it works (a disabled focused button drops focus to <body>) and a click is counted once through
 * a ref set synchronously, so rapid clicks make one prepare.
 */
export function SignConfirm({ detail, confirmLabel, confirmVariant = 'primary', phase, onConfirm, onCancel, id }: SignConfirmProps) {
  const { credential } = useSigningCredential();
  const titleId = useId();
  const box = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  const busy = phase !== 'idle';

  useEffect(() => { box.current?.querySelector<HTMLButtonElement>('[data-confirm="cancel"]')?.focus(); }, []);

  return (
    <div
      id={id}
      ref={box}
      className="st-signconfirm"
      role="group"
      aria-labelledby={titleId}
      onKeyDown={(ev) => { if (ev.key === 'Escape' && !busy && !pressed.current) { ev.stopPropagation(); onCancel(); } }}
    >
      <p id={titleId} className="st-signconfirm__title">Sign with {credential?.label ?? 'your signing credential'}?</p>
      {detail !== undefined && <p className="st-note">{detail}</p>}
      <div className="st-signconfirm__actions">
        <Button variant="ghost" size="sm" data-confirm="cancel" aria-disabled={busy} onClick={() => { if (!busy && !pressed.current) onCancel(); }}>Cancel</Button>
        <Button
          variant={confirmVariant}
          size="sm"
          aria-disabled={busy}
          onClick={() => {
            if (pressed.current || busy) return;
            pressed.current = true;
            onConfirm();
          }}
        >
          {busy ? BUSY_TEXT[phase as Exclude<ChainPhase, 'idle'>] : confirmLabel}
        </Button>
      </div>
      <span className="sr-only" role="status">{busy ? BUSY_TEXT[phase as Exclude<ChainPhase, 'idle'>] : ''}</span>
    </div>
  );
}
