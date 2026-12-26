import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useEntities, useSnapshot, useAnchors, useJournal, qk } from '../api/hooks';
import * as api from '../api/endpoints';
import { ApiClientError } from '../api/client';
import { ChainActionError, describeChainError, useChainAction, useChainView, useSubmittedHold } from '../api/chain';
import { useEntityCtx } from '../app/EntityContext';
import { useGoTo } from '../app/useGoTo';
import { notifyChainActionDone } from '../data/cockpitSignal';
import { HashChain } from '../components/data/HashChain';
import { Celebration } from '../components/chrome/Celebration';
import { Mascot } from '../components/chrome/Mascot';
import { Badge, Button } from '../components/ui';
import { SignConfirm } from '../signing/SignConfirm';
import { SigningAsLine, SigningRestore } from '../signing/SigningCredentialPicker';
import { useSigningCredential } from '../signing/SigningCredentialContext';
import { UNKNOWN_MEMBER, When } from '../workspaces/settings/chainFormat';
import { ROW_VERBS, STALE_BADGE, STALE_LINE, same } from '../workspaces/settings/ProposalRow';
import type { AnchorDTO, AnchorStaleness, ChainActionDTO, ChainAnchorResultDTO, ChainProposalDTO, ChainSignerDTO, ClientIntent, SnapshotDTO } from '../api/types';
import { shortHash } from '../lib/shortId';
import '../workspaces/settings/settings.css';
import './anchorStep.css';

function describeFreezeError(e: unknown, periodId: string): string {
  if (e instanceof ApiClientError && e.code === 'EMPTY_SNAPSHOT') {
    return `${periodId} has no entries, so there is nothing to anchor. This does not hold up the next month.`;
  }
  if (e instanceof ApiClientError && e.code === 'PERIOD_NOT_LOCKED') return 'Lock the period before freezing a snapshot.';
  return (e instanceof Error && e.message) || 'The snapshot could not be frozen. Try again.';
}

type Verb = 'anchor' | 'submit' | 'approve' | 'withdraw' | 'prune';
/** How the period ended up anchored, as far as this viewer is concerned. */
type Done = { by: 'me' | 'other'; anchor: AnchorDTO | null };

const anchorOf = (p: ChainProposalDTO) => p.action as Extract<ChainActionDTO, { kind: 'anchor' }>;
const memberKey = (m: { memberAccountId: string | null; address: string }) => m.memberAccountId ?? `addr:${m.address.toLowerCase()}`;

/** Signers who still have to approve: no counted approval, not the viewer's own member; unknown members once. */
function waitingFor(p: ChainProposalDTO, signers: ChainSignerDTO[], mine: (a: string) => boolean): string | null {
  const approved = new Set(p.approvals.filter((a) => a.counted).map(memberKey));
  const me = new Set(signers.filter((s) => mine(s.address)).map(memberKey));
  const names: string[] = [];
  const seen = new Set<string>();
  let unknown = false;
  for (const s of signers) {
    const key = memberKey(s);
    if (approved.has(key) || me.has(key) || seen.has(key)) continue;
    seen.add(key);
    if (s.memberAccountId === null || s.memberEmail === null) {
      if (!unknown) { unknown = true; names.push(UNKNOWN_MEMBER); }
    } else names.push(s.memberEmail);
  }
  if (names.length === 0) return null;
  const n = p.votesNeeded - p.votesHave;
  return n >= 1 && n < names.length ? `Any ${n} of: ${names.join(', ')}` : names.join(', ');
}

type AnchorStepProps = { anchorStaleness?: AnchorStaleness | null };

/**
 * Keyed by company: the frozen snapshot, an open confirm, a 202 hold and the anchored state belong to one company only,
 * so any switch of company remounts the step. The first company chosen while it is mounted (the step picks one itself
 * when none is chosen yet) is not a switch.
 */
export function AnchorStep(props: AnchorStepProps = {}) {
  const { entity } = useEntityCtx();
  const id = entity?.id ?? null;
  const first = useRef(id);
  if (first.current === null) first.current = id;
  return <AnchorStepFor key={id === first.current ? 'first' : `company:${id ?? ''}`} {...props} />;
}

function AnchorStepFor({ anchorStaleness }: AnchorStepProps) {
  const qc = useQueryClient();
  const { data: entities } = useEntities();
  const { entity, setEntity, periodId, setStep } = useEntityCtx();
  useEffect(() => { if (!entity && entities?.[0]) setEntity(entities[0]); }, [entity, entities, setEntity]);
  const entityId = entity?.id ?? '';

  const goTo = useGoTo();
  const snap = useSnapshot(entityId);
  const { data: chain, error: chainError, isPending: chainPending, refetch: refetchChain } = useChainView(entityId);
  const action = useChainAction(entityId);
  const hold = useSubmittedHold(entityId);
  const { credential, status, available } = useSigningCredential();
  const { data: journal } = useJournal(entity?.id, periodId);
  const firstIdempotencyKey = journal?.[0]?.idempotencyKey;
  const { data: anchorData } = useAnchors(entity?.id, firstIdempotencyKey);

  // Soft-force restatement copy (§W-F2): once anchorStaleness.stale, the Freeze CTA
  // names the concrete NEXT version (latestSnapshotSeq + 1) so the user knows exactly
  // which snapshot they're about to produce. This never blocks — it's a label only.
  const freezeLabel = anchorStaleness?.stale
    ? `Freeze restatement (v${anchorStaleness.latestSnapshotSeq + 1})`
    : 'Freeze snapshot';

  const [frozen, setFrozen] = useState<SnapshotDTO | null>(null);
  const [open, setOpen] = useState<Verb | null>(null);
  // What the open confirm is about, fixed when it opens: the view is re-read under it and may show another proposal by
  // then. `votes` is part of it: the same proposeAnchor is a submission for review or an immediate anchor depending on it.
  const [target, setTarget] = useState<{ intent: ClientIntent; votes: number | null } | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const doneBox = useRef<HTMLDivElement>(null);
  const focusKey = useRef<Verb | null>(null);
  const focusPending = useRef(false);
  const waiting202 = useRef<{ ids: string[]; signer: string | null } | null>(null);
  // True from the confirm click until perform() has closed the box: the view it changes must not look like a moved target.
  const acting = useRef(false);

  // After the step changes by the user's own act: focus goes back to the button that opened it, else to the card's title.
  useEffect(() => {
    if (!focusPending.current) return;
    focusPending.current = false;
    const key = focusKey.current;
    focusKey.current = null;
    const trigger = key ? document.querySelector<HTMLElement>(`[data-as-trigger="${key}"]`) : null;
    (trigger ?? title.current ?? doneBox.current)?.focus();
  });

  const ready = status === 'ready' && credential !== null;
  const signers = chain?.signers ?? [];
  const onList = !!credential && signers.some((s) => same(s.address, credential.address));
  const mine = (address: string) => available.some((c) => same(c.address, address));
  const viewerIsSigner = signers.some((s) => mine(s.address));
  const held = action.pending || hold.state === 'waiting';
  // Every chain button here needs all three: the selected credential is on the list and can sign, and nothing is running.
  const canAct = ready && onList && !held;
  const votes = chain?.enabled ? chain.anchorVotesNeeded : null;
  const blocked = votes !== null && ready && !onList;
  const describedBy = blocked ? 'as-blocked' : !ready && credential !== null ? 'as-restore' : undefined;

  // This period's live proposal: the one for the snapshot frozen in this visit, else the one that can still be approved.
  const live = (chain?.proposals ?? []).filter((p) => p.action.kind === 'anchor' && anchorOf(p).periodId === periodId
    && p.staleReason !== 'expired' && p.staleReason !== 'seqMoved');
  const forFrozen = frozen ? live.find((p) => anchorOf(p).snapshotId === frozen.id) : undefined;
  const main = forFrozen ?? (frozen ? undefined : live.find((p) => p.staleReason !== 'superseded'));
  const superseded = main ? undefined : live.find((p) => p.staleReason === 'superseded');
  // The frozen snapshot is still pending on the server, but its proposal is not live: Submit would only be refused.
  const pendingNotLive = votes !== null && frozen?.status === 'PENDING_REVIEW' && !forFrozen;
  // Its proposal expired or went out of date: it stays pending until somebody clears (prunes) that proposal.
  const staleFor = pendingNotLive
    ? (chain?.proposals ?? []).find((p) => p.action.kind === 'anchor' && anchorOf(p).snapshotId === frozen.id
      && (p.staleReason === 'expired' || p.staleReason === 'seqMoved'))
    : undefined;
  // Its proposal is not in the view at all (already cleared, or the view lags): re-read before offering anything.
  const checkingId = pendingNotLive && !staleFor && !held ? frozen.id : null;

  // Settled from the re-read view: the proposal is back (shown) or gone (the server put the snapshot back to FROZEN, so
  // Freeze is offered again and reads its current state).
  useEffect(() => {
    if (!checkingId) return;
    let stop = false;
    void refetchChain().then((r) => {
      if (stop) return;
      const back = (r.data?.proposals ?? []).some((p) => p.action.kind === 'anchor' && anchorOf(p).snapshotId === checkingId);
      if (!back) setFrozen((f) => (f?.id === checkingId ? null : f));
    });
    return () => { stop = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkingId]);

  /** The period's anchor, if the list holds one for any of these snapshots. */
  async function recorded(ids: string[]): Promise<AnchorDTO | null> {
    const { anchors } = await api.getAnchors(entityId);
    return anchors.find((a) => ids.includes(a.snapshotId)) ?? null;
  }
  function finished(anchor: AnchorDTO | null, signer: string | null) {
    const byMe = !!anchor && !!signer && anchor.approvers.some((a) => same(a, signer));
    focusPending.current = true;
    setDone({ by: byMe ? 'me' : 'other', anchor });
  }

  // A 202 is settled from what the chain and the records say once the view changes, never from a guess.
  useEffect(() => {
    if (hold.state !== 'none' || !waiting202.current) return;
    const { ids, signer } = waiting202.current;
    waiting202.current = null;
    notifyChainActionDone(entityId);
    void recorded(ids).then((a) => { if (a) finished(a, signer); }).catch(() => { /* the view decides what is shown */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hold.state]);

  function intentFor(verb: Verb): ClientIntent | null {
    if (verb === 'anchor' || verb === 'submit') return frozen ? { kind: 'proposeAnchor', snapshotId: frozen.id } : null;
    if (verb === 'prune') return staleFor ? { kind: 'prune', proposalId: staleFor.id } : null;
    if (verb === 'approve') return main ? { kind: 'approve', proposalId: main.id } : null;
    // A superseded submission is withdrawn from its own block (there is no live proposal then).
    const mineToWithdraw = main ?? superseded;
    return mineToWithdraw ? { kind: 'withdraw', proposalId: mineToWithdraw.id } : null;
  }
  const targetFor = (verb: Verb) => {
    const intent = intentFor(verb);
    return intent ? { intent, votes } : null;
  };

  // The view moved on under an open confirm (its proposal was withdrawn, replaced, cleared, or the snapshot changed):
  // close it and say so. Never while the action runs: that one goes out as confirmed and the server decides.
  const moved = open !== null && !action.pending && !acting.current && JSON.stringify(target) !== JSON.stringify(targetFor(open));
  useEffect(() => {
    if (!moved) return;
    focusKey.current = open; focusPending.current = true;
    setOpen(null); setTarget(null);
    setErr('The proposal changed while the confirmation was open. Check it and confirm again.');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moved]);

  async function perform() {
    if (!open || !entity) return;
    const verb = open;
    if (!target) { setOpen(null); return; }
    const intent = target.intent;
    const signer = credential?.address ?? null;
    const ids = [frozen?.id, main ? anchorOf(main).snapshotId : null].filter((x): x is string => !!x);
    setErr(null); hold.clear(); waiting202.current = null;
    focusKey.current = verb;
    acting.current = true;
    try {
      const result = await action.run(intent);
      focusPending.current = true;
      setOpen(null);
      if (result.status === 'SUBMITTED') { waiting202.current = { ids, signer }; hold.mark(); return; }
      if (result.anchor) finished(toListed(result.anchor), signer);
    } catch (e) {
      focusPending.current = true;
      setOpen(null);
      const code = e instanceof ChainActionError ? e.code : '';
      // A newer snapshot exists: this one can never be submitted. Offer a fresh Freeze (the explanation stays shown).
      // The snapshot is not FROZEN any more (e.g. still pending a stale proposal): Freeze again reads its current state.
      if (code === 'ANCHOR_SUPERSEDED' || code === 'ILLEGAL_TRANSITION') setFrozen(null);
      try {
        // Somebody else got there first: the period is anchored, which is not an error for this viewer.
        if (code === 'ALREADY_ANCHORED') { finished(await recorded(ids), signer); return; }
        const gone = intent.kind === 'approve'
          && (code === 'INTENT_STATE_MISMATCH' || (code === 'CHAIN_TX_ABORTED' && /EProposalNotFound/.test((e as Error).message)))
          && !qc.getQueryData<{ proposals: ChainProposalDTO[] }>(qk.chain(entityId))?.proposals.some((p) => p.id === intent.proposalId);
        if (gone) {
          const a = await recorded(ids);
          if (a) { finished(a, signer); return; }
        }
      } catch { /* fall through to the message */ }
      setErr(describeChainError(e));
    } finally {
      acting.current = false;
    }
  }

  function toListed(a: ChainAnchorResultDTO): AnchorDTO {
    return { ...a, merkleRoot: null, periodId, leafCount: frozen?.leafCount ?? 0 };
  }

  const anchorsWith = (extra: AnchorDTO | null) => {
    // Render what was just recorded immediately; once useAnchors refetches it also appears in the fetched list (same
    // id): merge by id (the fresh copy wins) so React never sees a duplicate key and never shows a staler copy.
    const fetched = anchorData?.anchors ?? [];
    if (!extra) return fetched;
    return fetched.some((a) => a.id === extra.id) ? fetched.map((a) => (a.id === extra.id ? extra : a)) : [...fetched, extra];
  };

  if (done?.by === 'me' && done.anchor) {
    return (
      <div ref={doneBox} tabIndex={-1} style={{ display: 'grid', gap: 'var(--s-6)' }}>
        <Celebration digest={done.anchor.digest} explorerUrl={done.anchor.explorerUrl} />
        <HashChain anchors={anchorsWith(done.anchor)} inclusionProof={anchorData?.inclusionProof ?? null} />
      </div>
    );
  }
  if (done) {
    return (
      <div style={{ display: 'grid', gap: 'var(--s-6)' }}>
        <div className="card as-card" style={{ padding: 'var(--s-6)', display: 'grid', gap: 'var(--s-3)' }}>
          <h2 id="anchor-step-title" ref={title} tabIndex={-1} style={{ margin: 0 }}>Snapshot & Anchor</h2>
          <Badge status="ANCHORED" className="as-badge" />
          <p className="st-ok" role="status">Already approved by someone else. This period is anchored.</p>
        </div>
        <HashChain anchors={anchorsWith(done.anchor)} inclusionProof={anchorData?.inclusionProof ?? null} />
      </div>
    );
  }

  const begin = (verb: Verb) => {
    const t = targetFor(verb);
    // Nothing to act on (the view changed between render and click): say so instead of opening a confirm that signs nothing.
    if (!t) { setErr('This can no longer be done here. Check the step and try again.'); return; }
    setErr(null); setTarget(t); setOpen(verb);
  };
  const cancel = (verb: Verb) => { focusKey.current = verb; focusPending.current = true; setOpen(null); setTarget(null); };
  const trigger = (verb: Verb, label: string, kind: 'btn-primary' | 'ghost', disabled = !canAct, describe = describedBy) => {
    const isOpen = open === verb;
    const onClick = () => { if (!disabled) begin(verb); };
    return kind === 'btn-primary' ? (
      <button
        type="button" className="btn-primary" data-as-trigger={verb}
        aria-disabled={disabled || undefined} aria-describedby={describe}
        aria-expanded={isOpen || undefined} aria-controls={isOpen ? 'as-confirm' : undefined}
        onClick={onClick}
      >
        {label}
      </button>
    ) : (
      <Button
        variant="ghost" size="sm" data-as-trigger={verb}
        aria-disabled={disabled || undefined} aria-describedby={describe}
        aria-expanded={isOpen || undefined} aria-controls={isOpen ? 'as-confirm' : undefined}
        onClick={onClick}
      >
        {label}
      </Button>
    );
  };

  const confirmBox = (verb: Verb) => {
    if (open !== verb) return null;
    const preparer = main ? (main.proposer.memberEmail ?? UNKNOWN_MEMBER) : '';
    const more = (votes ?? 2) - 1;
    const spec: Record<Verb, { detail: string; label: string; variant?: 'danger' }> = {
      anchor: { detail: `Anchoring ${periodId}. This records the snapshot on the Sui network and cannot be undone.`, label: 'Sign and anchor' },
      submit: { detail: `Submitting ${periodId} for review. It is anchored once ${more} more signer${more === 1 ? ' approves' : 's approve'}.`, label: 'Sign and submit' },
      approve: { detail: `Approving the anchor of ${periodId}, prepared by ${preparer}. If yours is the last approval needed, this records it on the Sui network and cannot be undone.`, label: 'Sign and approve' },
      withdraw: { detail: 'Withdrawing returns the snapshot to frozen. You can submit it again.', label: 'Sign and withdraw', variant: 'danger' },
      prune: { detail: ROW_VERBS.prune.detail(''), label: ROW_VERBS.prune.confirm },
    };
    return (
      <SignConfirm
        id="as-confirm" detail={spec[verb].detail} confirmLabel={spec[verb].label} confirmVariant={spec[verb].variant}
        phase={action.phase} onConfirm={() => { void perform(); }} onCancel={() => cancel(verb)}
      />
    );
  };

  const signingNotes = (
    <>
      <div id="as-restore" style={{ display: 'contents' }}><SigningRestore focusTarget={() => document.querySelector<HTMLElement>('[data-as-trigger]')} /></div>
      <SigningAsLine />
      {blocked && credential && (
        <div className="st-blocked">
          <p className="st-note" id="as-blocked">You sign with {credential.label}, which is not on this company&apos;s signer list. Sign-offs are not affected.</p>
          <div><Button variant="ghost" size="sm" onClick={() => goTo('settings', 'signers-panel', 'signers-title')}>Open signer settings</Button></div>
        </div>
      )}
    </>
  );

  const submitted = hold.state !== 'none' && (
    <div className="st-submitted">
      <p className="st-note" role="status">
        {hold.state === 'late'
          ? 'Still not confirmed. Check again before retrying; submitting twice can create two proposals.'
          : 'Submitted. The chain has not confirmed it yet.'}
      </p>
      <Button variant="ghost" size="sm" onClick={() => { void refetchChain(); }}>Check again</Button>
    </div>
  );

  const errorLine = err && <p className="st-error" role="alert">{err}</p>;

  function review(p: ChainProposalDTO) {
    const a = anchorOf(p);
    const approvedBy = p.approvals.map((x) => `${x.memberEmail ?? UNKNOWN_MEMBER}${x.counted ? '' : ' (no longer counts)'}`).join(', ');
    return (
      <div className="as-review-wrap">
        <dl className="as-review">
          <dt>Period</dt><dd>{a.periodId}</dd>
          <dt>Manifest hash</dt><dd className="as-hash">{a.manifestHash}</dd>
          <dt>Prepared by</dt><dd>{p.proposer.memberEmail ?? UNKNOWN_MEMBER}</dd>
          <dt>Approvals</dt><dd>{p.votesHave} of {p.votesNeeded}{approvedBy ? ` · Approved by ${approvedBy}` : ''}</dd>
          <dt>Expires</dt><dd><When iso={p.expiresAt} /></dd>
        </dl>
        <div style={{ marginTop: 'var(--s-2)' }}>
          <Button variant="ghost" size="sm" onClick={() => setStep('journal')}>View journal entries</Button>
        </div>
        <p className="st-note">The journal shows the books as they are now. The manifest hash above is what will be anchored.</p>
      </div>
    );
  }

  function pendingBlock(p: ChainProposalDTO) {
    const preparer = mine(p.proposer.address);
    const wait = preparer ? waitingFor(p, signers, mine) : null;
    return (
      <>
        <Badge status="NEEDS_REVIEW" label={preparer || !p.iCanApprove ? 'Awaiting review' : 'Awaiting your review'} className="as-badge st-badge-ink" />
        {review(p)}
        {wait && <p className="st-note">Waiting for: {wait}</p>}
        {signingNotes}
        <div className="as-actions">
          {!preparer && p.iCanApprove && trigger('approve', 'Approve', 'btn-primary')}
          {p.iCanWithdraw && trigger('withdraw', 'Withdraw submission', 'ghost')}
        </div>
        {confirmBox('approve')}
        {confirmBox('withdraw')}
        {submitted}
        {errorLine}
      </>
    );
  }

  function supersededBlock(p: ChainProposalDTO) {
    const preparer = mine(p.proposer.address);
    return (
      <>
        <Badge status="DRAFT" label="Superseded" className="as-badge st-badge-ink" />
        {review(p)}
        <p className="st-note" id="as-stale">{STALE_LINE.superseded}{p.iCanWithdraw ? ' Withdraw it, then submit the new snapshot.' : ''}</p>
        <div className="as-actions">
          {!preparer && viewerIsSigner && !p.iCanApprove && (
            <button
              type="button" className="btn-primary" aria-disabled="true" aria-describedby="as-stale" onClick={() => { /* disabled with a reason */ }}
            >
              Approve
            </button>
          )}
          {p.iCanWithdraw && trigger('withdraw', 'Withdraw submission', 'ghost')}
        </div>
        {confirmBox('withdraw')}
        {errorLine}
      </>
    );
  }

  const freezeButton = !frozen && (
    <>
      <button
        className="btn-primary"
        disabled={snap.isPending}
        onClick={() => snap.mutate(periodId, {
          onSuccess: (s) => {
            setFrozen(s);
            // An older proposal of this period may have just become superseded.
            void qc.invalidateQueries({ queryKey: qk.chain(entityId) });
          },
        })}
      >
        {snap.isPending ? 'Freezing…' : freezeLabel}
      </button>
      {/* The step can be reached before the period is locked; a refused freeze must say why. */}
      {snap.isError && <p className="st-error" role="alert">{describeFreezeError(snap.error, periodId)}</p>}
    </>
  );

  const frozenBlock = frozen && (
    <div style={{ display: 'grid', gap: 'var(--s-3)', marginTop: 'var(--s-3)' }}>
      <p className="mono" style={{ fontSize: 'var(--text-base)' }}>
        merkleRoot {shortHash(frozen.merkleRoot)} · {frozen.leafCount} leaves · {frozen.status === 'FROZEN' ? 'FROZEN' : 'PENDING REVIEW'}
      </p>
      {votes !== null && (
        <>
          {signingNotes}
          {staleFor ? (
            <>
              <Badge status="DRAFT" label={STALE_BADGE[staleFor.staleReason as 'expired' | 'seqMoved']} className="as-badge st-badge-ink" />
              <p className="st-note" id="as-stale">{STALE_LINE[staleFor.staleReason as 'expired' | 'seqMoved']}</p>
              {staleFor.iCanPrune && onList && ready && (
                <div className="as-actions">{trigger('prune', ROW_VERBS.prune.button, 'ghost', !canAct, 'as-stale')}</div>
              )}
            </>
          ) : pendingNotLive ? (
            <p className="st-note" role="status">Checking this company&apos;s signer list…</p>
          ) : votes === 1 ? trigger('anchor', 'Anchor on-chain', 'btn-primary') : (
            <>
              {trigger('submit', 'Submit for review', 'btn-primary')}
              <p className="st-note">{votes} signers must agree. You count as the first.</p>
            </>
          )}
          {confirmBox('anchor')}
          {confirmBox('submit')}
          {confirmBox('prune')}
          {submitted}
          {(action.phase === 'signing' || action.phase === 'submitting') && (
            <div className="austere" style={{ padding: 'var(--s-4)', display: 'flex', alignItems: 'center', gap: 'var(--s-3)' }}>
              <Mascot pose="thinking" size={32} />
              <span className="mono" style={{ color: 'var(--austere-mono)' }}>{action.phase === 'signing' ? 'Waiting for your signature…' : 'Submitting…'}</span>
            </div>
          )}
        </>
      )}
    </div>
  );

  let body: React.ReactNode;
  if (!entityId || chainPending) {
    body = <><p className="st-note" role="status">Checking this company&apos;s signer list…</p>{freezeButton}{frozenBlock}</>;
  } else if (!chain) {
    body = (
      <>
        <p className="st-error" role="alert">{describeChainError(chainError)}</p>
        <div><Button variant="ghost" size="sm" onClick={() => { void refetchChain(); }}>Retry</Button></div>
        {freezeButton}{frozenBlock}
      </>
    );
  } else if (votes === null) {
    body = (
      <>
        <p className="st-note">This company has not enabled on-chain anchoring yet.</p>
        <div><Button variant="ghost" size="sm" onClick={() => goTo('settings', 'signers-panel', 'signers-title')}>Open Settings to enable</Button></div>
        {freezeButton}{frozenBlock}
      </>
    );
  } else if (main) {
    body = pendingBlock(main);
  } else {
    body = <>{superseded && supersededBlock(superseded)}{freezeButton}{frozenBlock}{errorLine}</>;
  }

  return (
    <div style={{ display: 'grid', gap: 'var(--s-6)' }}>
      <div className="card as-card" style={{ padding: 'var(--s-6)', display: 'grid', gap: 'var(--s-2)', alignContent: 'start' }}>
        <h2 id="anchor-step-title" ref={title} tabIndex={-1} style={{ marginTop: 0 }}>Snapshot & Anchor</h2>
        {body}
      </div>

      <HashChain anchors={anchorData?.anchors ?? []} inclusionProof={anchorData?.inclusionProof ?? null} />
    </div>
  );
}
