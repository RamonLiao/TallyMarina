// web/src/workspaces/close/ReopenDialog.tsx
import { useState } from 'react';
import { REOPEN_REASON_CODES, type ReopenReasonCode } from '../../api/types';
import { describeApprovalError } from '../../api/client';
import { reopenPeriod } from '../../api/endpoints';
import { Button } from '../../components/ui';
import './close.css';

export function ReopenDialog({ entityId, periodId, onChanged, onClose }: { entityId: string; periodId: string; onChanged: () => void; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [code, setCode] = useState<ReopenReasonCode>('ERROR_CORRECTION');
  const [amount, setAmount] = useState('');
  const [requested, setRequested] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const reasonOk = reason.trim().length > 0;

  const approve = async () => {
    setBusy(true); setErr(undefined);
    try {
      // WHY periodId is explicit: the server still falls back to DEFAULT_PERIOD when it is
      // absent, so an omitted periodId would silently reopen a period the operator never chose.
      await reopenPeriod(entityId, { periodId, restatementReason: reason.trim(), reasonCode: code, affectedAmountEstimate: amount.trim() || undefined });
      onChanged(); onClose();
    } catch (e) {
      setErr(describeApprovalError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="reopen-dialog" role="dialog" aria-label="Reopen period">
      {/* True for as long as the server records the signed-in person as both requester and approver. */}
      <div className="reopen-ribbon">⚠ Separation of duties is not enforced: the person who requests a reopen also approves it.</div>
      <ol className="reopen-steps">
        <li className={requested ? 'step--done' : 'step--active'}>
          <strong>1 · Request</strong>
          <label>Reason code
            <select value={code} onChange={(e) => setCode(e.target.value as ReopenReasonCode)}>
              {REOPEN_REASON_CODES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <textarea placeholder="Restatement reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={512} />
          {/* WHY: optional restatement magnitude is an audit-nice-to-have (ASC 250/IAS 8 disclosure);
              kept as a string (integer-minor-unit) — never coerced to a JS number. Must reach the backend
              when provided but NEVER gates the SoD ritual (optional field). */}
          <label>Affected amount estimate (optional)
            <input type="text" placeholder="e.g. 150000 (minor units)" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <Button type="button" variant="ghost" size="sm" disabled={!reasonOk} onClick={() => setRequested(true)}>Request reopen</Button>
        </li>
        <li className={requested ? 'step--active' : 'step--idle'}>
          <strong>2 · Approve</strong>
          <Button type="button" variant="primary" disabled={!requested || !reasonOk || busy} onClick={approve}>Approve &amp; reopen</Button>
        </li>
      </ol>
      {err && <p role="alert" className="lock-err">{err}</p>}
      <Button type="button" variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
    </div>
  );
}
