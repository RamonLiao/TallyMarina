// web/src/workspaces/close/ReopenDialog.tsx
import { useEffect, useRef, useState } from 'react';
import { REOPEN_REASON_CODES, type ReopenReasonCode } from '../../api/types';
import { requestReopen } from '../../api/endpoints';
import { Button } from '../../components/ui';
import { REASON_WORDS } from './reopenWords';
import './close.css';

export interface ReopenDialogProps {
  entityId: string;
  periodId: string;
  /** The requests cannot be read just now: keep what was typed, send nothing. */
  blocked?: boolean;
  onStart(): void;
  /** The request was sent (no argument) or failed. The parent shows the outcome and decides whether to close. */
  onSettled(failure?: { error: unknown }): Promise<void>;
  onClose(): void;
}

/** The form that files a reopen request. Approving is a separate act on the request it creates. */
export function ReopenDialog({ entityId, periodId, blocked = false, onStart, onSettled, onClose }: ReopenDialogProps) {
  const [reason, setReason] = useState('');
  const [code, setCode] = useState<ReopenReasonCode>('ERROR_CORRECTION');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const first = useRef<HTMLSelectElement>(null);
  const reasonOk = reason.trim().length > 0;

  useEffect(() => { first.current?.focus(); }, []);

  const close = () => { if (!sending.current) onClose(); };

  const send = async () => {
    if (sending.current || !reasonOk || blocked) return;
    sending.current = true;
    setBusy(true); onStart();
    let failure: { error: unknown } | undefined;
    try {
      await requestReopen(entityId, { periodId, restatementReason: reason.trim(), reasonCode: code, affectedAmountEstimate: amount.trim() || undefined });
    } catch (error) {
      failure = { error };
    }
    await onSettled(failure);
    sending.current = false;
    setBusy(false);
  };

  return (
    <div
      className="reopen-form"
      role="dialog"
      aria-label="Reopen period"
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}
    >
      <label>Reason code
        <select ref={first} value={code} onChange={(e) => setCode(e.target.value as ReopenReasonCode)}>
          {REOPEN_REASON_CODES.map((c) => <option key={c} value={c}>{REASON_WORDS[c]}</option>)}
        </select>
      </label>
      <label>Restatement reason (required)
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={512} />
      </label>
      {/* Kept as a string (integer minor units), never coerced to a JS number. */}
      <label>Affected amount estimate, minor units (optional)
        <input type="text" value={amount} onChange={(e) => setAmount(e.target.value)} maxLength={64} />
      </label>
      <div className="reopen-actions">
        {/* aria-disabled while sending: a disabled focused button drops focus to <body>. */}
        <Button type="button" variant="primary" size="sm" disabled={!reasonOk || blocked} aria-disabled={busy} onClick={send}>Request reopen</Button>
        <Button type="button" variant="ghost" size="sm" aria-disabled={busy} onClick={close}>Cancel</Button>
      </div>
    </div>
  );
}
