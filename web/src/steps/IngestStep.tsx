import { useEffect } from 'react';
import { useEntities, useEvents, useIngest } from '../api/hooks';
import { useEntityCtx } from '../app/EntityContext';
import { EmptyState } from '../components/chrome/EmptyState';
import { Button } from '../components/ui/Button';
import { lockedReason } from '../lib/periodLabel';

const REASON_ID = 'ingest-reason';

export function IngestStep() {
  const { data: entities, isLoading } = useEntities();
  const { entity, setEntity, periodId, period, goNext } = useEntityCtx();

  useEffect(() => {
    if (!entity && entities && entities.length > 0) setEntity(entities[0] ?? null);
  }, [entity, entities, setEntity]);

  const ingest = useIngest(entity?.id ?? '');
  const { data: events } = useEvents(entity?.id, periodId);
  const reason = period?.status === 'LOCKED' ? lockedReason(periodId) : undefined;

  if (isLoading) return <p className="font-body">Loading entity…</p>;
  if (!entity) return <p className="font-body">No demo entity seeded.</p>;

  return (
    <EmptyState
      title={entity.displayName}
      body="Load this period's on-chain transaction fixture. The AI will read each transaction, infer its commercial purpose, and route it — high confidence auto-passes, low confidence raises a hand for review."
      cta={
        <div style={{ display: 'grid', gap: 'var(--s-3)', justifyItems: 'center' }}>
          <button
            className="btn-primary"
            disabled={ingest.isPending || !!reason}
            title={reason}
            aria-describedby={reason ? REASON_ID : undefined}
            onClick={() => ingest.mutate(undefined, { onSuccess: () => goNext() })}
          >
            {ingest.isPending ? 'Ingesting…' : 'Ingest fixture'}
          </button>
          {reason && <p id={REASON_ID} className="month-reason">{reason}</p>}
          {/* A month change starts the flow here, and the step rail only goes back: the way on must not be a write. */}
          {(reason || (events ?? []).length > 0) && (
            <Button variant="ghost" onClick={() => goNext()}>Go to classification →</Button>
          )}
          {ingest.isSuccess && (
            <p className="mono" style={{ fontSize: 'var(--text-base)' }}>
              Ingested {ingest.data.ingested} events →
            </p>
          )}
          {ingest.isError && (
            <p className="mono" style={{ fontSize: 'var(--text-sm)', color: 'var(--debit)' }}>
              {(ingest.error as Error).message}
            </p>
          )}
        </div>
      }
    />
  );
}
