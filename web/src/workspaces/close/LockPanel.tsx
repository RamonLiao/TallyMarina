// web/src/workspaces/close/LockPanel.tsx
import { useState } from 'react';
import type { CloseCockpitResponse } from '../../api/types';
import { describeApprovalError } from '../../api/client';
import { lockPeriod } from '../../api/endpoints';
import { isBlocking } from './lightMeta';
import './close.css';

export function LockPanel({ data, entityId, periodId, onChanged }: { data: CloseCockpitResponse; entityId: string; periodId: string; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  // red OR stale blocks close (spec D12/D13) — semantics live in lightMeta.isBlocking.
  const blockers = data.lights.filter((l) => isBlocking(l.status)).map((l) => l.key);
  const canLock = data.closeable && data.status === 'OPEN';

  const lock = async () => {
    setBusy(true); setErr(undefined);
    try {
      await lockPeriod(entityId, periodId);
      onChanged();
    } catch (e) {
      setErr(describeApprovalError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lock-panel">
      <button type="button" className="btn-primary" disabled={!canLock || busy} onClick={lock}>
        {data.status === 'LOCKED' ? 'Period locked' : 'Lock the period'}
      </button>
      {!canLock && data.status === 'OPEN' && (
        <p role="status" className="lock-blockers"><span aria-hidden="true" className="lock-blockers__icon">⚠</span>Locked out by: {blockers.join(', ') || '—'}</p>
      )}
      {err && <p className="lock-err" role="alert">{err}</p>}
    </div>
  );
}
