// web/src/workspaces/close/LockPanel.tsx
import { useEffect, useRef, useState } from 'react';
import type { CloseCockpitResponse, PeriodDTO } from '../../api/types';
import { describeApprovalError } from '../../api/client';
import { lockPeriod } from '../../api/endpoints';
import { refreshOnMonthRefusal } from '../../data/cockpitSignal';
import { closeFirstReason } from '../../lib/periodLabel';
import { Button } from '../../components/ui/Button';
import { isBlocking } from './lightMeta';
import './close.css';

/** After a lock: waiting for the new month list, or that list could not be read. */
export type LockOffer = 'waiting' | 'failed';

const REASON_ID = 'lock-reason';

export function LockPanel({ data, entityId, periodId, period, activePeriodId = '', onChanged, onLocked, offer = null, onGo, onDismiss, onRetry }: {
  data: CloseCockpitResponse;
  entityId: string;
  periodId: string;
  period?: PeriodDTO | null;
  activePeriodId?: string;
  onChanged: () => void;
  onLocked?: () => void;
  offer?: LockOffer | null;
  onGo?: () => void;
  onDismiss?: () => void;
  onRetry?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  // red OR stale blocks close (spec D12/D13) — semantics live in lightMeta.isBlocking.
  const blockers = data.lights.filter((l) => isBlocking(l.status)).map((l) => l.key);
  const locked = data.status === 'LOCKED' || period?.status === 'LOCKED';
  const future = !locked && period?.status === 'FUTURE';
  // The month the server will not lock yet, whatever the lights say (PERIOD_NOT_ENDED).
  const unended = !locked && period?.status === 'ACTIVE' && !period.ended ? `${periodId} can be locked after ${period.endDate}.` : null;
  const reason = future ? closeFirstReason(activePeriodId) : unended;
  const canLock = data.closeable && !locked && reason === null;

  // The offer is shown once the month list says the month is locked, or says it could not be read.
  const offered = offer === null ? null : period?.status === 'LOCKED' ? 'next' : offer === 'failed' ? 'failed' : null;
  const offerText = useRef<HTMLParagraphElement>(null);
  const wasOffered = useRef(false);
  useEffect(() => {
    // The lock button has just become disabled. Not onto "Go to": a second Enter would leave the month.
    if (offered && !wasOffered.current) offerText.current?.focus();
    wasOffered.current = offered !== null;
  }, [offered]);

  const lock = async () => {
    setBusy(true); setErr(undefined);
    try {
      await lockPeriod(entityId, periodId);
      onChanged();
      onLocked?.();
    } catch (e) {
      refreshOnMonthRefusal(e, entityId);
      setErr(describeApprovalError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lock-panel">
      <button
        type="button"
        className="btn-primary"
        disabled={!canLock || busy}
        title={reason ?? undefined}
        aria-describedby={reason ? REASON_ID : undefined}
        onClick={lock}
      >
        {locked ? 'Period locked' : 'Lock the period'}
      </button>
      {!canLock && !locked && !future && (!unended || blockers.length > 0) && (
        <p role="status" className="lock-blockers"><span aria-hidden="true" className="lock-blockers__icon">⚠</span>Locked out by: {blockers.join(', ') || '—'}</p>
      )}
      {reason && <p id={REASON_ID} className="month-reason">{reason}</p>}
      {offered && (
        <div className="lock-offer">
          <p ref={offerText} role="status" tabIndex={-1} className="lock-offer__text">
            {periodId} is locked.{offered === 'failed' && ' The month list could not be refreshed.'}
          </p>
          {offered === 'failed' ? (
            <Button type="button" variant="ghost" size="sm" onClick={onRetry}>Try again</Button>
          ) : (
            <>
              {activePeriodId !== periodId && (
                <Button type="button" variant="primary" size="sm" onClick={onGo}>Go to {activePeriodId}</Button>
              )}
              <Button type="button" variant="ghost" size="sm" onClick={onDismiss}>Dismiss</Button>
            </>
          )}
        </div>
      )}
      {err && <p className="lock-err" role="alert">{err}</p>}
    </div>
  );
}
