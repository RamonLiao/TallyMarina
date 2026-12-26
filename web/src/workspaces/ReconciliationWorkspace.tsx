import { useEffect, useMemo, useState } from 'react';
import { useReconciliation } from '../data/useReconciliation';
import { useJournal, useEvents } from '../api/hooks';
import { recomputeMovements } from '../lib/reconMovements';
import { ReconTable } from './recon/ReconTable';
import { ReconDetail } from './recon/ReconDetail';
import { EmptyState } from '../components/chrome/EmptyState';
import { LoadFailed } from '../components/chrome/LoadFailed';
import { PeriodNotice } from '../components/chrome/PeriodNotice';
import { closeFirstReason, readOnlyForDecisions } from '../lib/periodLabel';
import type { PeriodDTO } from '../api/types';
import './recon/recon.css';

const NONE: never[] = [];

export function ReconciliationWorkspace({ entityId, periodId, period, activePeriodId = '' }: {
  entityId: string;
  periodId: string;
  period?: PeriodDTO | null;
  activePeriodId?: string;
}) {
  const { data, loading, error, refetch } = useReconciliation(entityId, periodId);
  // The browser's own recompute is of the same month the server's rows are.
  const journalRead = useJournal(entityId, periodId);
  const eventsRead = useEvents(entityId, periodId);
  const journal = journalRead.data ?? NONE;
  const events = eventsRead.data ?? NONE;
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // Reset selection on entity switch (selection-leak guard).
  useEffect(() => { setSelectedKey(null); }, [entityId]);

  const clientMovements = useMemo(() => {
    if (!journal.length || !events.length) return {};
    try {
      return recomputeMovements(journal, events);
    } catch (err) {
      // Integrity gap — log visibly so the error isn't fully swallowed;
      // returning {} with the 0n fallback in ReconTable/ReconDetail means every
      // non-zero-movement row will now drift loudly (fail-loud behavior).
      console.error('recon recompute integrity gap:', err);
      return {};
    }
  }, [journal, events]);

  if (journalRead.isError && !journalRead.data) return <LoadFailed what="the journal" onRetry={() => void journalRead.refetch()} />;
  if (eventsRead.isError && !eventsRead.data) return <LoadFailed what="events" onRetry={() => void eventsRead.refetch()} />;
  if (loading || journalRead.isPending || eventsRead.isPending) return <div className="recon-loading">Loading reconciliation…</div>;
  if (error) return <div className="recon-err" role="alert">Failed to load reconciliation: {error}</div>;
  if (!data) return null;

  const future = period?.status === 'FUTURE';
  const notice = future ? <PeriodNotice /> : null;

  if (data.rows.length === 0) {
    return <>{notice}<EmptyState title={`Nothing to reconcile in ${periodId}`} body="There are no balances or statements for this month." /></>;
  }
  // Whether a row needs a decision is the server's answer: without a statement, also a coin that nets to zero does.
  // breakMinor is raw minor units (scale-independent); a zero break does NOT mean the scale is
  // known. An unregistered asset blocks close on the backend regardless of its numeric break, so
  // it must never be swallowed by the balanced empty state (spec §6.3.1 + §6.5.4).
  const allBalanced = data.summary.unregistered === 0
    && data.rows.every((r) => !r.material && BigInt(r.breakMinor) === 0n);
  if (allBalanced) {
    return <>{notice}<EmptyState title="Books balanced ⚖" body="All accounts reconciled — books tie to statements ⚖" /></>;
  }

  const selected = selectedKey ? data.rows.find((r) => `${r.wallet}|${r.coinType}` === selectedKey) ?? null : null;
  const anchored = readOnlyForDecisions(period);

  return (
    <>
    {notice}
    <div className={`recon-workspace${selected ? ' has-selection' : ''}`}>
      <header className="recon-summary">
        {data.summary.unregistered > 0
          ? <span className="recon-summary__badge recon-summary__badge--material">⛔ {data.summary.unregistered} unregistered asset{data.summary.unregistered === 1 ? '' : 's'} — blocks close</span>
          : data.summary.blockingMaterial > 0
          ? <span className="recon-summary__badge recon-summary__badge--material">⛔ {data.summary.blockingMaterial} material break{data.summary.blockingMaterial === 1 ? '' : 's'} block close</span>
          : <span className="recon-summary__badge recon-summary__badge--ok">✓ All accounts reconciled</span>}
      </header>
      <ReconTable rows={data.rows} selectedKey={selectedKey} onSelect={setSelectedKey} clientMovements={clientMovements} />
      {selected && (
        <>
          <button className="exceptions-back-btn" onClick={() => setSelectedKey(null)}>‹ Accounts · {data.rows.length}</button>
          <ReconDetail
            entityId={entityId}
            periodId={periodId}
            closedReason={future ? closeFirstReason(activePeriodId) : undefined}
            row={selected}
            realWallet={data.realWallet}
            anchored={anchored}
            onDisposed={refetch}
            clientMovements={clientMovements}
          />
        </>
      )}
    </div>
    </>
  );
}
