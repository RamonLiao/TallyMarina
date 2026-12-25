// DATA ZONE (spec §8.4) — NEVER import Mascot here (right pane is all data surfaces).
import { useState, useEffect } from 'react';
import { useEntityCtx } from '../app/EntityContext';
import { useEvents, useJournal } from '../api/hooks';
import { EventList } from '../components/data/EventList';
import { EmptyState } from '../components/chrome/EmptyState';
import { LoadFailed } from '../components/chrome/LoadFailed';
import { EventLineage } from '../components/data/EventLineage';
import { EventCompare } from '../components/data/EventCompare';
import { deriveMode, lineageTarget } from '../lib/auditSelection';
import type { EventStatus } from '../api/types';

export function AuditWorkspace() {
  const { entity, periodId, period } = useEntityCtx();
  const eventsRead = useEvents(entity?.id, periodId);
  const journalRead = useJournal(entity?.id, periodId);
  const { data: events } = eventsRead;
  const { data: journal } = journalRead;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState<EventStatus | 'ALL'>('ALL');

  useEffect(() => {
    setSelectedId(null);
    setCompareIds([]);
  }, [entity?.id]);

  if (eventsRead.isError && !events) return <LoadFailed what="events" onRetry={() => void eventsRead.refetch()} />;
  if (journalRead.isError && !journal) return <LoadFailed what="the journal" onRetry={() => void journalRead.refetch()} />;
  if (eventsRead.isPending || journalRead.isPending) return <p className="font-body" role="status">Loading events…</p>;

  const list = events ?? [];
  if (list.length === 0) {
    return (
      <EmptyState
        title={`No transactions in ${periodId}`}
        body={period?.status === 'LOCKED' ? 'The month was locked without any.' : 'They appear here once they are ingested.'}
      />
    );
  }

  const mode = deriveMode({ selectedId, compareIds });
  const toggleCompare = (id: string) =>
    setCompareIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const targetId = lineageTarget({ selectedId, compareIds });
  const target = list.find((e) => e.id === targetId) ?? null;
  const hasSel = mode !== 'pick';

  return (
    <div
      className={`exceptions-layout audit-layout${hasSel ? ' has-selection' : ''}`}
      style={{ display: 'flex', gap: 'var(--s-6)', alignItems: 'flex-start' }}
    >
      <div className="card exceptions-list-pane" style={{ flex: '0 0 320px', padding: 0, overflow: 'hidden' }}>
        <EventList
          events={list}
          selectedId={selectedId}
          compareIds={compareIds}
          onSelect={(id) => { setSelectedId(id); setCompareIds([]); }}
          onToggleCompare={toggleCompare}
          statusFilter={statusFilter}
          onStatusFilter={setStatusFilter}
        />
      </div>
      <div className="exceptions-detail-pane" style={{ flex: '1 1 360px', minWidth: 0, containerType: 'inline-size' }}>
        {hasSel && (
          <button
            className="exceptions-back-btn"
            onClick={() => { setSelectedId(null); setCompareIds([]); }}
            style={{ marginBottom: 'var(--s-3)', background: 'none', border: 'none', color: 'var(--brass)', fontWeight: 600, fontSize: 'var(--text-sm)', cursor: 'pointer', padding: '4px 0' }}
          >
            ‹ Events · {list.length}
          </button>
        )}
        {mode === 'pick' && <EmptyState variant="pick-one" />}
        {mode === 'lineage' && target && (
          <EventLineage event={target} entityId={entity!.id} journal={journal ?? []} />
        )}
        {mode === 'compare' && (
          <EventCompare
            events={list.filter((e) => compareIds.includes(e.id))}
            journal={journal ?? []}
            onOpenLineage={(id) => { setCompareIds([]); setSelectedId(id); }}
          />
        )}
      </div>
    </div>
  );
}
