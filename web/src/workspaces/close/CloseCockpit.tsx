// web/src/workspaces/close/CloseCockpit.tsx
import { useState } from 'react';
import { useCloseCockpit } from '../../data/useCloseCockpit';
import { useWorkspace } from '../../app/WorkspaceContext';
import { useEntityCtx } from '../../app/EntityContext';
import { isWorkspaceId } from '../../app/workspaces';
import { LightCard } from './LightCard';
import { sortLights, dispatchTarget, isBlocking } from './lightMeta';
import { LockPanel } from './LockPanel';
import { RevaluationCard } from './RevaluationCard';
import { ReopenSection, REOPEN_HEADING_ID } from './ReopenSection';
import { Button } from '../../components/ui';
import './close.css';

export function CloseCockpit({ entityId }: { entityId: string }) {
  const { setWorkspace } = useWorkspace();
  const { setStep, periodId } = useEntityCtx();
  const { data, loading, error, refetch } = useCloseCockpit(entityId, periodId);
  const [reopenRequested, setReopenRequested] = useState(false);

  if (loading && !data) return <p>Loading close cockpit…</p>;
  const readFailed = error !== undefined && (
    <div className="cockpit-read-error" role="alert">
      <p className="st-error">Could not refresh the close status ({error}).{data ? ' Showing the last known state.' : ''}</p>
      <Button type="button" variant="ghost" size="sm" onClick={() => void refetch()}>Try again</Button>
    </div>
  );
  if (!data) return <div className="close-cockpit"><p>No cockpit data.</p>{readFailed}</div>;

  // red OR stale blocks close (spec D12/D13) — semantics live in lightMeta.isBlocking,
  // shared with LockPanel's blockers filter so the two can't drift.
  const blocking = data.lights.filter((l) => isBlocking(l.status)).length;
  const verdict = data.closeable
    ? 'All controls ready to lock.'
    : `${blocking} light${blocking === 1 ? '' : 's'} blocking close.`;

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
      {readFailed}
      <div className={`period-ribbon${data.status === 'LOCKED' ? ' period-ribbon--locked' : ''}`}>
        <span className={`status-chip status-chip--${data.status.toLowerCase()}`}>{data.status}</span>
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
      <p role="status" aria-live="polite" className="cockpit-verdict">{verdict}</p>
      <div className="lights-grid">
        {sortLights(data.lights).map((l) => (
          <LightCard key={l.key} light={l} onDispatch={onDispatch} />
        ))}
      </div>
      <RevaluationCard entityId={entityId} periodId={periodId} periodStatus={data.status} onCockpitRefetch={refetch} />
      <LockPanel data={data} entityId={entityId} periodId={periodId} onChanged={refetch} />
      {(data.status === 'LOCKED' || data.reopenCount > 0) && (
        <ReopenSection
          key={`${entityId}|${periodId}`}
          entityId={entityId}
          periodId={periodId}
          status={data.status}
          reopenCount={data.reopenCount}
          onChanged={refetch}
          onOpenRequestChange={setReopenRequested}
        />
      )}
    </div>
  );
}
