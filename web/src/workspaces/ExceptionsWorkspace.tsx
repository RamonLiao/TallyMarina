import { useState } from 'react';
import { useEntityCtx } from '../app/EntityContext';
import { useExceptions, useTriageProposals } from '../api/hooks';
import { ExceptionList } from '../components/data/ExceptionList';
import { ExceptionDetail } from '../components/data/ExceptionDetail';
import { EmptyState } from '../components/chrome/EmptyState';
import { LoadFailed } from '../components/chrome/LoadFailed';
import { PeriodNotice } from '../components/chrome/PeriodNotice';
import { closeFirstReason, lockedReason, readOnlyForDecisions } from '../lib/periodLabel';

export function ExceptionsWorkspace() {
  const { entity, periodId, period, activePeriodId } = useEntityCtx();
  const { data, isPending, isError, refetch } = useExceptions(entity?.id, periodId);
  const { data: triage } = useTriageProposals(entity?.id);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const anchored = readOnlyForDecisions(period);
  const exceptions = (data?.exceptions ?? []).map((e) => (anchored ? { ...e, anchoredReadOnly: true } : e));
  const selected = exceptions.find((e) => e.exceptionId === selectedId) ?? null;
  // The list of proposals is the company's; this screen is one month's.
  const proposals = (triage?.proposals ?? []).filter((p) => p.status === 'proposed' && p.periodId === periodId);
  const proposalIds = new Set(proposals.map((p) => p.exceptionId));
  const selectedProposal = selected ? proposals.find((p) => p.exceptionId === selected.exceptionId) ?? null : null;

  if (isError && !data) return <LoadFailed what="exceptions" onRetry={() => void refetch()} />;
  if (isPending) return <p className="font-body" role="status">Loading exceptions…</p>;

  const future = period?.status === 'FUTURE';
  const notice = future ? <PeriodNotice /> : null;
  if (exceptions.length === 0) {
    if (future) {
      return <>{notice}<EmptyState title={`No exceptions in ${periodId} so far`} body={`They can be decided once ${periodId} is the active month.`} /></>;
    }
    if (period?.status === 'LOCKED') {
      return <EmptyState title={`No exceptions in ${periodId}`} body="The month is locked and nothing in it needs a decision." />;
    }
    return <EmptyState variant="clear-seas" />;
  }

  return (
    <>
    {notice}
    <div
      className={`exceptions-layout${selectedId ? ' has-selection' : ''}`}
      style={{ display: 'flex', gap: 'var(--s-6)', alignItems: 'flex-start' }}
    >
      <div
        className="card exceptions-list-pane"
        style={{ flex: '0 0 320px', padding: 0, overflow: 'hidden' }}
      >
        <div style={{ padding: 'var(--s-3)', fontSize: 'var(--text-sm)' }}>
          {data?.summary.open ?? 0} open · {data?.summary.blocking ?? 0} blocking close
          {proposals.length > 0 && (
            <span className="mono" style={{
              display: 'inline-block', marginLeft: 'var(--s-2)', fontSize: 'var(--text-xs)', padding: '1px 8px',
              borderRadius: 'var(--radius-pill)',
              background: 'color-mix(in srgb, var(--brass) 12%, transparent)', color: 'var(--brass)',
            }}>
              {proposals.length} agent proposal{proposals.length === 1 ? '' : 's'} pending
            </span>
          )}
        </div>
        <ExceptionList
          exceptions={exceptions}
          selectedId={selectedId}
          onSelect={setSelectedId}
          proposalIds={proposalIds}
        />
      </div>
      <div className="exceptions-detail-pane" style={{ flex: '1 1 360px', minWidth: 0 }}>
        {/* Back affordance — visible only on narrow viewports via CSS */}
        {selected && (
          <button
            className="exceptions-back-btn"
            onClick={() => setSelectedId(null)}
            style={{
              marginBottom: 'var(--s-3)',
              background: 'none',
              border: 'none',
              color: 'var(--brass)',
              fontWeight: 600,
              fontSize: 'var(--text-sm)',
              cursor: 'pointer',
              padding: '4px 0',
            }}
          >
            ‹ Queue · {exceptions.filter((e) => e.disposition?.state !== 'dismissed' && e.disposition?.state !== 'resolved').length} left
          </button>
        )}
        {selected ? (
          <ExceptionDetail
            exception={selected}
            entityId={entity!.id}
            periodId={periodId}
            closedReason={future ? closeFirstReason(activePeriodId) : undefined}
            approveReason={period?.status === 'LOCKED' ? lockedReason(periodId) : undefined}
            proposal={selectedProposal}
          />
        ) : (
          <EmptyState variant="pick-one" />
        )}
      </div>
    </div>
    </>
  );
}
