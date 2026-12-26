// web/src/workspaces/close/CloseCockpit.tsx
import { useCallback, useEffect, useRef, useState } from 'react';
import { useCloseCockpit } from '../../data/useCloseCockpit';
import { useWorkspace } from '../../app/WorkspaceContext';
import { useEntityCtx } from '../../app/EntityContext';
import { isWorkspaceId } from '../../app/workspaces';
import { LightCard } from './LightCard';
import { sortLights, dispatchTarget, isBlocking } from './lightMeta';
import { LockPanel, type LockOffer } from './LockPanel';
import { RevaluationCard } from './RevaluationCard';
import { ReopenSection, REOPEN_HEADING_ID } from './ReopenSection';
import { Button } from '../../components/ui';
import { PeriodNotice } from '../../components/chrome/PeriodNotice';
import { focusTitle } from '../../components/chrome/WorkspaceHeader';
import { STATUS_WORDS, monthKind } from '../../lib/periodLabel';
import './close.css';

export function CloseCockpit({ entityId }: { entityId: string }) {
  const { setWorkspace } = useWorkspace();
  const { setStep, periodId, period, activePeriodId, setPeriodId, refetchPeriods } = useEntityCtx();
  const { data, loading, error, refetch } = useCloseCockpit(entityId, periodId);
  const [reopenRequested, setReopenRequested] = useState(false);
  // Set by a successful lock; gone with this component when the month, company or workspace changes.
  const [offer, setOffer] = useState<LockOffer | null>(null);

  // The cockpit and the month list are two reads. When they disagree about the lock, both are read once more.
  const cockpitLocked = data?.status === 'LOCKED';
  const listLocked = period?.status === 'LOCKED';
  const locked = cockpitLocked || listLocked;
  const disagreement = data && period && cockpitLocked !== listLocked ? `${cockpitLocked}|${listLocked}` : null;
  const reread = useRef<string | null>(null);
  // A lock or a reopen made here is already reading both. A second read would replace the one being waited for: the
  // cockpit's earlier answer is then ignored, and whoever awaits it goes on with the old status still on screen.
  const [reopenReading, setReopenReading] = useState(false);
  const alreadyReading = reopenReading || (offer !== null && !listLocked);
  useEffect(() => {
    if (alreadyReading || disagreement === reread.current) return;
    reread.current = disagreement;
    if (disagreement) { void refetch(); void refetchPeriods(); }
  }, [disagreement, alreadyReading, refetch, refetchPeriods]);

  // The reopen card stays busy until this settles, so it cannot offer to reopen the month it has just reopened.
  const readAfterReopen = useCallback(async () => {
    setReopenReading(true);
    try {
      await Promise.all([refetch(), refetchPeriods()]);
    } finally {
      setReopenReading(false);
    }
  }, [refetch, refetchPeriods]);

  const readList = async () => { if (!(await refetchPeriods())) setOffer('failed'); };
  const onLocked = () => { setOffer('waiting'); void readList(); };

  // Shown in every state of the cockpit: the notice comes from the month list, not from the cockpit's answer.
  const notice = <PeriodNotice locked={cockpitLocked} withGo={offer === null} />;

  if (loading && !data) return <>{notice}<p>Loading close cockpit…</p></>;
  const readFailed = error !== undefined && (
    <div className="cockpit-read-error" role="alert">
      <p className="st-error">Could not refresh the close status ({error}).{data ? ' Showing the last known state.' : ''}</p>
      <Button type="button" variant="ghost" size="sm" onClick={() => void refetch()}>Try again</Button>
    </div>
  );
  if (!data) return <div className="close-cockpit">{notice}<p>No cockpit data.</p>{readFailed}</div>;

  // red OR stale blocks close (spec D12/D13) — semantics live in lightMeta.isBlocking,
  // shared with LockPanel's blockers filter so the two can't drift.
  const blocking = data.lights.filter((l) => isBlocking(l.status)).length;
  const ready = period?.status === 'ACTIVE' && !period.ended
    ? `All controls ready. ${periodId} can be locked after ${period.endDate}.`
    : 'All controls ready to lock.';
  const verdict = data.closeable ? ready : `${blocking} light${blocking === 1 ? '' : 's'} blocking close.`;
  const kind = locked
    ? monthKind({ status: 'LOCKED', anchored: data.anchored || (period?.anchored ?? false) })
    : monthKind({ status: period?.status === 'FUTURE' ? 'FUTURE' : 'ACTIVE', anchored: false });
  const chip = kind === 'active' ? 'open' : kind === 'upcoming' ? 'upcoming' : 'locked';
  const status = locked ? 'LOCKED' as const : data.status;

  const onDispatch = (key: string) => {
    // The revaluation light's target is IN this workspace: scroll to the card instead of
    // switching workspace/step (dispatchTarget returns 'close' only as the actionable marker).
    if (key === 'revaluation') {
      document.getElementById('revaluation-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const target = dispatchTarget(key);
    if (!target) return;
    if (isWorkspaceId(target)) setWorkspace(target);
    else setStep(target);
  };

  const goToReopen = () => {
    const heading = document.getElementById(REOPEN_HEADING_ID);
    heading?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    heading?.focus({ preventScroll: true });
  };

  return (
    <div className="close-cockpit">
      {notice}
      {readFailed}
      <div className={`period-ribbon${locked ? ' period-ribbon--locked' : ''}`}>
        <span className={`status-chip status-chip--${chip}`}>{STATUS_WORDS[kind]}</span>
        {data.pendingReview && <span className="review-chip">Awaiting review</span>}
        {reopenRequested && (
          <button type="button" className="review-chip reopen-chip" onClick={goToReopen}>Reopen requested</button>
        )}
        {data.reopenCount > 0 && <span className="reopen-badge">reopened ×{data.reopenCount}</span>}
        {data.anchorStaleness?.stale && (
          <span className="stale-anchor-chip" role="alert">
            ⚠ Books changed since anchor (v{data.anchorStaleness.anchoredSeq})
          </span>
        )}
      </div>
      {!locked && period?.status !== 'FUTURE' && <p role="status" aria-live="polite" className="cockpit-verdict">{verdict}</p>}
      <div className="lights-grid">
        {sortLights(data.lights).map((l) => (
          <LightCard key={l.key} light={l} onDispatch={onDispatch} />
        ))}
      </div>
      <RevaluationCard entityId={entityId} periodId={periodId} periodStatus={status} period={period} activePeriodId={activePeriodId} onCockpitRefetch={refetch} />
      <LockPanel
        data={data}
        entityId={entityId}
        periodId={periodId}
        period={period}
        activePeriodId={activePeriodId}
        onChanged={refetch}
        onLocked={onLocked}
        offer={offer}
        onGo={() => { setPeriodId(activePeriodId); focusTitle(); document.documentElement.scrollTop = 0; }}
        onDismiss={() => { setOffer(null); focusTitle(); }}
        onRetry={() => { void readList(); }}
      />
      {period?.status !== 'FUTURE' && (locked || data.reopenCount > 0) && (
        <ReopenSection
          key={`${entityId}|${periodId}`}
          entityId={entityId}
          periodId={periodId}
          status={status}
          reopenCount={data.reopenCount}
          onChanged={readAfterReopen}
          onOpenRequestChange={setReopenRequested}
        />
      )}
    </div>
  );
}
