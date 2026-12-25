import { useEntityCtx } from '../app/EntityContext';
import { useEvents, useExceptions, useJournal, useRunRules } from '../api/hooks';
import { LoadFailed } from '../components/chrome/LoadFailed';
import { JournalTable } from '../components/data/JournalTable';
import { Button } from '../components/ui/Button';
import { closeFirstReason, lockedReason } from '../lib/periodLabel';

const REASON_ID = 'post-reason';

export function JournalStep() {
  const { entity, periodId, period, activePeriodId, goNext } = useEntityCtx();
  const journalRead = useJournal(entity?.id, periodId);
  const eventsRead = useEvents(entity?.id, periodId);
  const exceptionsRead = useExceptions(entity?.id, periodId);
  const runRules = useRunRules(entity?.id ?? '');

  const journal = journalRead.data;
  if (journalRead.isError && !journal) return <LoadFailed what="the journal" onRetry={() => void journalRead.refetch()} />;
  if (journalRead.isPending || eventsRead.isPending || exceptionsRead.isPending) return <p className="font-body" role="status">Loading journal…</p>;

  const hasJournal = (journal ?? []).length > 0;
  const events = eventsRead.data;
  // An event whose "rules failed" item was resolved or dismissed will not be posted and holds nothing back
  // (the server's lock check leaves it out the same way). Deferred still counts.
  const settled = new Set((exceptionsRead.data?.exceptions ?? [])
    .filter((x) => x.category === 'RULES_FAILED' && (x.disposition?.state === 'resolved' || x.disposition?.state === 'dismissed'))
    .map((x) => x.eventId));
  // null = the events could not be read: how many are left is unknown.
  const unposted = events
    ? events.filter((e) => (e.status === 'AUTO' || e.status === 'APPROVED') && !settled.has(e.id)).length
    : null;

  const monthReason = period?.status === 'LOCKED' ? lockedReason(periodId)
    : period?.status === 'FUTURE' ? closeFirstReason(activePeriodId)
    : null;
  const offerPost = unposted === null ? monthReason === null : unposted > 0;
  const postLabel = !hasJournal ? 'Run rules → post journal'
    : unposted === null ? 'Run rules → post remaining events'
    : unposted === 1 ? 'Run rules → post 1 more event'
    : `Run rules → post ${unposted} more events`;

  const emptyText = period?.status === 'FUTURE' ? `Nothing is posted in ${periodId} yet.`
    : period?.status === 'LOCKED' ? `No journal entries in ${periodId}.`
    : unposted === null || unposted > 0 ? 'No journal yet — run the deterministic rules engine.'
    : events!.length === 0 ? `No transactions in ${periodId}, so there is nothing to post.`
    : events!.some((e) => e.status === 'INGESTED' || e.status === 'NEEDS_REVIEW') ? `Nothing to post yet. Events in ${periodId} still need classification or review.`
    : `No journal entries in ${periodId}.`;

  return (
    <div className="card" style={{ padding: 'var(--s-6)' }}>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 'var(--s-2)',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 'var(--s-4)',
        }}
      >
        <h2 style={{ margin: 0 }}>Journal</h2>
        {offerPost && (
          <button
            className="btn-primary"
            disabled={runRules.isPending || monthReason !== null}
            title={monthReason ?? undefined}
            aria-describedby={monthReason ? REASON_ID : undefined}
            onClick={() => runRules.mutate(periodId)}
          >
            {runRules.isPending ? 'Posting…' : postLabel}
          </button>
        )}
      </div>
      {offerPost && monthReason && <p id={REASON_ID} className="month-reason">{monthReason}</p>}

      {runRules.isSuccess && (
        <p className="mono" style={{ fontSize: 'var(--text-base)' }}>
          Posted {runRules.data.posted} · skipped {runRules.data.skipped}
          {runRules.data.skipped > 0 && '. Skipped events are listed under Exceptions.'}
        </p>
      )}
      {runRules.isError && (
        <p role="alert" style={{ fontSize: 'var(--text-sm)', color: 'var(--debit)' }}>{(runRules.error as Error).message}</p>
      )}

      {hasJournal ? (
        <JournalTable journal={journal!} />
      ) : (
        <p className="font-body" style={{ color: 'var(--ink-soft)' }}>{emptyText}</p>
      )}

      {hasJournal && (
        <div style={{ marginTop: 'var(--s-6)', textAlign: 'right' }}>
          {offerPost
            ? <Button variant="ghost" onClick={() => goNext()}>Snapshot &amp; anchor →</Button>
            : <button className="btn-primary" onClick={() => goNext()}>Snapshot &amp; anchor →</button>}
        </div>
      )}
    </div>
  );
}
