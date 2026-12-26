import { useEffect, useRef, useState } from 'react';
import { useEntities, useReviewQueue, useCopilot, useDecide } from '../api/hooks';
import { ApiClientError, describeApprovalError } from '../api/client';
import { useEntityCtx } from '../app/EntityContext';
import { CopilotDock } from '../components/chrome/CopilotDock';
import { Button } from '../components/ui/Button';
import { LoadFailed } from '../components/chrome/LoadFailed';
import { lockedReason } from '../lib/periodLabel';
import { DecideForm } from '../components/data/DecideForm';
import { useSigningContext } from '../signing/SigningCredentialContext';
import { SigningRestore } from '../signing/SigningCredentialPicker';
import type { CopilotAdvice } from '../api/types';
import type { MascotPose } from '../components/chrome/Mascot';

// The approval errors a signing credential that cannot sign produces; SigningRestore says it and offers the fix.
const SIGNER_ERRORS = new Set(['NO_SIGNER', 'SIGNING_FAILED', 'INVALID_SIGNATURE']);

// Derive avatar pose from copilot hook state — must be driven by hook, not random.
function derivePose(isPending: boolean, advice: CopilotAdvice | null): MascotPose {
  if (isPending) return 'thinking';           // aqua pulse — AI working
  if (advice) return 'confident';             // advice available — high signal
  return 'raising-hand';                      // waiting for human — NEEDS_REVIEW default
}

export function ReviewStep() {
  const { data: entities } = useEntities();
  const { entity, setEntity, periodId, period, goNext } = useEntityCtx();
  useEffect(() => { if (!entity && entities?.[0]) setEntity(entities[0]); }, [entity, entities, setEntity]);

  const { data: queue, isPending, isError, refetch } = useReviewQueue(entity?.id, periodId);
  const copilot = useCopilot();
  const decide = useDecide(entity?.id ?? '');
  const [advice, setAdvice] = useState<CopilotAdvice | null>(null);
  const { status: signingStatus, loaded: signingLoaded } = useSigningContext();
  const approveArea = useRef<HTMLDivElement>(null);
  // A signer error is replaced by the restore action, and only while that action is actually shown (SigningRestore
  // renders nothing until the account's credentials are loaded; hiding the error then would leave Approve silent).
  const restoreShown = signingStatus !== 'ready' && signingLoaded;
  const signerError = decide.isError && decide.error instanceof ApiClientError && SIGNER_ERRORS.has(decide.error.code);
  // When the credential becomes ready, a signer error that was hidden must not appear as a stale red line.
  // Only that error: a running approval or a real error is left alone.
  const resetDecide = decide.reset;
  const wasReady = useRef(signingStatus === 'ready');
  useEffect(() => {
    if (signingStatus === 'ready' && !wasReady.current && signerError) resetDecide();
    wasReady.current = signingStatus === 'ready';
  }, [signingStatus, signerError, resetDecide]);

  const current = (queue ?? [])[0];
  const empty = (queue ?? []).length === 0;

  // Derive draft for DecideForm adopt button
  const draft = advice?.suggestedEntry
    ? {
        eventType: current?.ai?.eventType,
        purpose: current?.ai?.purpose,
      }
    : null;

  const pose = derivePose(copilot.isPending, advice);

  if (isError && !queue) return <LoadFailed what="the review queue" onRetry={() => void refetch()} />;
  if (isPending) return <p className="font-body" role="status">Loading review queue…</p>;

  if (empty && (period?.status === 'LOCKED' || period?.status === 'FUTURE')) {
    return (
      <div className="card" style={{ padding: 'var(--s-6)' }}>
        <p className="font-body">Nothing to review in {periodId}.</p>
        {/* A locked month is anchored from the last step, and the step rail only goes back. */}
        <div style={{ textAlign: 'right' }}>
          <Button variant="ghost" onClick={() => goNext()}>Go to journal →</Button>
        </div>
      </div>
    );
  }
  if (empty) {
    return (
      <div className="card" style={{ padding: 'var(--s-6)' }}>
        <p className="font-body">Review queue clear — all events approved or auto-routed.</p>
        <div style={{ textAlign: 'right' }}>
          <button className="btn-primary" onClick={() => goNext()}>Post the journal →</button>
        </div>
      </div>
    );
  }

  return (
    <div className="review-layout" style={{ display: 'flex', gap: 'var(--s-6)', alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <div className="card" style={{ padding: 'var(--s-6)', flex: '1 1 320px' }}>
        <h2 style={{ marginTop: 0 }}>Review</h2>
        <p className="mono" style={{ fontSize: 'var(--text-base)' }}>{current!.id}</p>
        <div style={{ display: 'flex', gap: 'var(--s-3)', margin: 'var(--s-3) 0 var(--s-6)' }}>
          <button
            className="btn-primary"
            disabled={copilot.isPending}
            onClick={() => copilot.mutate(current!.id, { onSuccess: (a) => setAdvice(a) })}
          >
            {copilot.isPending ? 'Asking…' : 'Ask copilot'}
          </button>
        </div>
        <SigningRestore focusTarget={() => approveArea.current?.querySelector<HTMLElement>('button[type="submit"]:not(:disabled)')} />
        <div ref={approveArea}>
        <DecideForm
          event={current!}
          draft={draft}
          pending={decide.isPending}
          // Approving would change what a locked month posted. A future month takes it.
          blockedReason={period?.status === 'LOCKED' ? lockedReason(periodId) : undefined}
          onDecide={(finalEventType, finalPurpose) =>
            decide.mutate({ eventId: current!.id, finalEventType, finalPurpose }, { onSuccess: () => setAdvice(null) })
          }
        />
        </div>
        {decide.isError && !(restoreShown && signerError) && (
          <p role="alert" style={{ margin: 0, fontSize: 'var(--text-sm)', color: 'var(--debit)' }}>{describeApprovalError(decide.error)}</p>
        )}
      </div>
      <CopilotDock advice={advice} loading={copilot.isPending} pose={pose} />
    </div>
  );
}
