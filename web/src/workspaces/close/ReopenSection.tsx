// web/src/workspaces/close/ReopenSection.tsx
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReopenRequestDTO, ReopenViewer } from '../../api/types';
import { ApiClientError, describeApprovalError } from '../../api/client';
import { approveReopen, closeReopen } from '../../api/endpoints';
import { useReopenRequests } from '../../data/useReopenRequests';
import { SignConfirm } from '../../signing/SignConfirm';
import { Button } from '../../components/ui';
import { When } from '../settings/chainFormat';
import { ReopenDialog } from './ReopenDialog';
import { REASON_WORDS } from './reopenWords';
import '../policy/policy.css';
import '../settings/settings.css';
import './close.css';

export const REOPEN_HEADING_ID = 'reopen-heading';
const HISTORY_SHOWN = 5;
const SINGLE_MARK = 'Single member, not separated';

type Verb = 'approve' | 'decline' | 'withdraw';
const VERBS: Record<Verb, { button: string; confirm: string; ok: string; detail(who: string, period: string): string }> = {
  approve: {
    button: 'Approve & reopen', confirm: 'Sign and approve', ok: 'Period reopened.',
    detail: (who, period) => `Approving the request by ${who} to reopen period ${period}. The period reopens at once.`,
  },
  decline: {
    button: 'Decline', confirm: 'Sign and decline', ok: 'Request declined.',
    detail: (who, period) => `Declining the request by ${who} to reopen period ${period}. The period stays locked.`,
  },
  withdraw: {
    button: 'Withdraw request', confirm: 'Sign and withdraw', ok: 'Request withdrawn.',
    detail: (who, period) => `Withdrawing the request by ${who} to reopen period ${period}. The period stays locked.`,
  },
};
/** What this viewer may do with the open request, primary first. The server says who may approve. */
const verbsFor = (v: ReopenViewer): Verb[] => {
  const end: Verb = v.isRequester ? 'withdraw' : 'decline';
  return v.approvalWouldBe === null ? [end] : ['approve', end];
};

const iso = (ms: number) => new Date(ms).toISOString();

export interface ReopenSectionProps {
  entityId: string;
  periodId: string;
  status: 'OPEN' | 'LOCKED';
  reopenCount: number;
  /** Re-reads the cockpit. */
  onChanged(): void | Promise<void>;
  /** Tells the period ribbon whether a request is waiting. */
  onOpenRequestChange?(open: boolean): void;
}

export function ReopenSection({ entityId, periodId, status, reopenCount, onChanged, onOpenRequestChange }: ReopenSectionProps) {
  const { data, error: readError, refetch } = useReopenRequests(entityId, periodId);
  const [formOpen, setFormOpen] = useState(false);
  const [confirm, setConfirm] = useState<{ id: string; verb: Verb } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [ok, setOk] = useState('');

  const open = status === 'LOCKED' ? data?.requests.find((r) => r.status === 'OPEN') : undefined;
  const verbs = data && open ? verbsFor(data.viewer) : [];
  // The box belongs to the request it was opened for; it is shown only while that request and that act still hold.
  const confirming = confirm && open?.id === confirm.id && verbs.includes(confirm.verb) && (busy || !readError)
    ? confirm.verb : null;
  const showForm = formOpen && status === 'LOCKED' && !!data && !open;

  useEffect(() => {
    if (busy) return;
    if (confirm && !confirming) setConfirm(null);
    if (formOpen && !showForm) setFormOpen(false);
  }, [busy, confirm, confirming, formOpen, showForm]);

  const hasOpen = !!open;
  useEffect(() => {
    onOpenRequestChange?.(hasOpen);
    return () => onOpenRequestChange?.(false);
  }, [hasOpen, onOpenRequestChange]);

  // After the period or company changes this instance is gone; its cockpit re-read would then load the old period.
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // Requests first: between the two answers the screen then never claims an untracked earlier reopen.
  // The cockpit follows only a read that came through: offline, one error on this card is enough.
  const reread = useCallback(async () => {
    if (await refetch() && alive.current) await onChanged();
  }, [refetch, onChanged]);

  // The other member acts on another computer. Not while something is half typed or being signed.
  const holding = useRef(false);
  holding.current = formOpen || confirm !== null || busy;
  useEffect(() => {
    const onFocus = () => { if (!holding.current) void reread(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [reread]);

  const heading = useRef<HTMLHeadingElement>(null);
  const card = useRef<HTMLElement>(null);
  /** The button focus goes back to once it is on screen again. */
  const returnTo = useRef<'trigger' | Verb | null>(null);
  useEffect(() => {
    const to = returnTo.current;
    if (!to) return;
    returnTo.current = null;
    card.current?.querySelector<HTMLButtonElement>(`[data-verb="${to}"]`)?.focus();
  });

  const start = () => { setBusy(true); setError(undefined); setOk(''); };
  const settle = async (failure: { error: unknown } | undefined, okText: string) => {
    setError(failure ? describeApprovalError(failure.error) : undefined);
    setOk(failure ? '' : okText);
    await reread();
    setBusy(false);
    heading.current?.focus();
  };

  const act = async (id: string, verb: Verb) => {
    start();
    let failure: { error: unknown } | undefined;
    try {
      await (verb === 'approve' ? approveReopen(entityId, id) : closeReopen(entityId, id));
    } catch (e) {
      failure = { error: e };
    }
    await settle(failure, VERBS[verb].ok);
    setConfirm(null);
  };

  const requestSettled = async (failure?: { error: unknown }) => {
    const exists = failure?.error instanceof ApiClientError && failure.error.code === 'REOPEN_REQUEST_EXISTS';
    await settle(failure, 'Reopen requested.');
    if (!failure || exists) setFormOpen(false);
  };

  if (!data && !readError) return null;

  const decided = data?.requests.filter((r) => r.status !== 'OPEN') ?? [];
  const untracked = !!data && reopenCount > data.requests.filter((r) => r.status === 'APPROVED').length;
  const mayAct = !readError && !busy;

  return (
    <section ref={card} className="card reopen-card">
      <h3 id={REOPEN_HEADING_ID} ref={heading} className="policy-card-title" tabIndex={-1}>Reopen</h3>
      <p role="status" className="st-ok">{ok}</p>
      {error && <p role="alert" className="st-error">{error}</p>}
      {readError && (
        <div className="reopen-actions">
          <p role="alert" className="st-error">{readError}</p>
          <Button type="button" variant="ghost" size="sm" onClick={() => void reread()}>Try again</Button>
        </div>
      )}

      {status === 'LOCKED' && data && !open && !formOpen && mayAct && (
        <Button type="button" variant="ghost" size="sm" className="reopen-trigger" data-verb="trigger" onClick={() => { setError(undefined); setOk(''); setFormOpen(true); }}>Reopen…</Button>
      )}
      {showForm && (
        <ReopenDialog
          entityId={entityId}
          periodId={periodId}
          blocked={!!readError}
          onStart={start}
          onSettled={requestSettled}
          onClose={() => { returnTo.current = 'trigger'; setError(undefined); setFormOpen(false); }}
        />
      )}

      {data && open && (
        <div className="reopen-block">
          <div className="reopen-body">
            <p className="reopen-title">Reopen requested</p>
            <p className="reopen-meta">{open.requestedBy} · <When iso={iso(open.requestedAt)} /> · {REASON_WORDS[open.reasonCode] ?? open.reasonCode}</p>
            <p className="reopen-reason">{open.restatementReason}</p>
            {open.affectedAmountEstimate !== null && <p className="reopen-text">Affected amount estimate: {open.affectedAmountEstimate}</p>}
            {data.viewer.approvalWouldBe === null && <p className="reopen-text">Waiting for another member to approve.</p>}
            {data.viewer.approvalWouldBe === 'SINGLE_MEMBER' && (
              <p className="reopen-single">
                <span aria-hidden="true">⚠ </span>This company has one member. The approval will be recorded as &quot;{SINGLE_MARK}&quot;.
              </p>
            )}
          </div>
          {confirming === null && mayAct && (
            <div className="reopen-actions">
              {verbs.map((v) => (
                <Button
                  key={v}
                  type="button"
                  variant={v === 'approve' ? 'primary' : 'ghost'}
                  size="sm"
                  data-verb={v}
                  onClick={() => { setError(undefined); setOk(''); setConfirm({ id: open.id, verb: v }); }}
                >
                  {VERBS[v].button}
                </Button>
              ))}
            </div>
          )}
          {confirming !== null && (
            <div className="reopen-confirm">
              <SignConfirm
                detail={VERBS[confirming].detail(open.requestedBy, periodId) + (
                  confirming === 'approve' && data.viewer.joinedSinceLock.length
                    ? ` The record will show who joined after the lock: ${data.viewer.joinedSinceLock.join(', ')}.` : ''
                )}
                confirmLabel={VERBS[confirming].confirm}
                confirmVariant={confirming === 'approve' ? 'primary' : 'danger'}
                phase={busy ? 'signing' : 'idle'}
                onConfirm={() => void act(open.id, confirming)}
                onCancel={() => { returnTo.current = confirming; setConfirm(null); }}
              />
            </div>
          )}
        </div>
      )}

      {(decided.length > 0 || untracked) && (
        <div className="reopen-history">
          <h4 className="reopen-history__head">Reopen history</h4>
          {decided.length > 0 && <HistoryList rows={decided.slice(0, HISTORY_SHOWN)} />}
          {decided.length > HISTORY_SHOWN && (
            <details>
              <summary>Show {decided.length - HISTORY_SHOWN} earlier</summary>
              <HistoryList rows={decided.slice(HISTORY_SHOWN)} />
            </details>
          )}
          {untracked && <p className="reopen-text">Earlier reopens were recorded before approvals were tracked.</p>}
        </div>
      )}
    </section>
  );
}

const OUTCOME = { APPROVED: 'Approved', DECLINED: 'Declined', WITHDRAWN: 'Withdrawn' } as const;

function HistoryList({ rows }: { rows: ReopenRequestDTO[] }) {
  return (
    <ul className="reopen-rows">
      {rows.map((r) => (
        <li key={r.id}>
          <p className="reopen-text">
            {r.decidedAt !== null && <><When iso={iso(r.decidedAt)} /> · </>}
            {OUTCOME[r.status as keyof typeof OUTCOME]} · {r.requestedBy}
            {r.status !== 'WITHDRAWN' && ` → ${r.decidedBy ?? ''}`}
          </p>
          <p className="reopen-meta">{REASON_WORDS[r.reasonCode] ?? r.reasonCode}</p>
          <p className="reopen-meta reopen-meta--pre">{r.restatementReason}</p>
          {r.separation === 'SEPARATED' && <p className="reopen-meta">Separated</p>}
          {r.separation === 'SINGLE_MEMBER' && <p className="reopen-single">{SINGLE_MARK}</p>}
          {!!r.membersJoinedSinceLock?.length && (
            <p className="reopen-text">Joined after the lock: {r.membersJoinedSinceLock.join(', ')}</p>
          )}
          {r.status === 'APPROVED' && r.membersJoinedSinceLock === null && (
            <p className="reopen-text">Joins after the lock were not recorded</p>
          )}
          {!!r.membersRemovedSinceLock?.length && (
            <p className="reopen-text">Members removed since the lock: {r.membersRemovedSinceLock.join(', ')}</p>
          )}
        </li>
      ))}
    </ul>
  );
}
