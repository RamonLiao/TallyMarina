import { normalizeSuiAddress } from '@mysten/sui/utils';
import { Badge, Button } from '../../components/ui';
import type { BadgeStatus, ButtonVariant } from '../../components/ui';
import type { ChainPhase } from '../../api/chain';
import type { ChainProposalDTO, ChainViewDTO } from '../../api/types';
import { SignConfirm } from '../../signing/SignConfirm';
import { UNKNOWN_MEMBER, When, shortAddress } from './chainFormat';
import './settings.css';

export type RowVerb = 'approve' | 'executeMatured' | 'veto' | 'withdraw' | 'prune';

interface VerbSpec {
  flag: 'iCanApprove' | 'iCanExecute' | 'iCanVeto' | 'iCanWithdraw' | 'iCanPrune';
  button: string; variant: ButtonVariant; confirm: string; confirmVariant: 'primary' | 'danger';
  detail(title: string): string;
}
// Order is the order of the buttons in a row.
export const ROW_VERBS: Record<RowVerb, VerbSpec> = {
  approve: { flag: 'iCanApprove', button: 'Approve', variant: 'primary', confirm: 'Sign and approve', confirmVariant: 'primary', detail: (t) => `Approving: ${t}.` },
  executeMatured: { flag: 'iCanExecute', button: 'Apply', variant: 'primary', confirm: 'Sign and apply', confirmVariant: 'primary', detail: (t) => `Applying: ${t}.` },
  veto: { flag: 'iCanVeto', button: 'Veto', variant: 'danger', confirm: 'Sign and veto', confirmVariant: 'danger', detail: () => 'Vetoing stops this removal. The proposal is cancelled for everyone.' },
  withdraw: { flag: 'iCanWithdraw', button: 'Withdraw', variant: 'ghost', confirm: 'Sign and withdraw', confirmVariant: 'danger', detail: () => 'Withdrawing cancels your proposal.' },
  prune: { flag: 'iCanPrune', button: 'Clear', variant: 'ghost', confirm: 'Sign and clear', confirmVariant: 'primary', detail: () => 'Clearing removes this expired proposal from the chain.' },
};
const VERB_ORDER = Object.keys(ROW_VERBS) as RowVerb[];
export const OK_TEXT: Record<RowVerb, string> = {
  approve: 'Approved.', executeMatured: 'Applied.', veto: 'Vetoed.', withdraw: 'Withdrawn.', prune: 'Cleared.',
};

/** Do these two addresses name the same account? (Both normalised.) */
export const same = (a: string, b: string) => normalizeSuiAddress(a) === normalizeSuiAddress(b);

export function proposalTitle(p: ChainProposalDTO, view: ChainViewDTO, mine: (address: string) => boolean): string {
  const a = p.action;
  switch (a.kind) {
    case 'addSigner': return `Add ${a.memberEmail ?? 'unknown member'} · ${shortAddress(a.address)}`;
    case 'removeSigner': {
      const email = view.signers.find((s) => same(s.address, a.address))?.memberEmail;
      return `Remove ${shortAddress(a.address)}${email ? ` (${email})` : ''}${mine(a.address) ? ' (you)' : ''}`;
    }
    case 'setThresholds':
      return `Change approvals needed: list changes ${view.adminThreshold} → ${a.admin}, anchoring ${view.anchorThreshold} → ${a.anchor}`;
    case 'anchor': return `Anchor ${a.periodId}`;
  }
}

export const STALE_BADGE = { expired: 'Expired', seqMoved: 'Out of date', superseded: 'Superseded' } as const;
export const STALE_LINE = {
  expired: 'This proposal expired before it had enough approvals.',
  seqMoved: 'Another anchor was recorded first, so this one can no longer be applied.',
  superseded: 'A newer snapshot of this period was frozen after this was submitted. It can no longer be approved.',
} as const;

export interface ProposalRowProps {
  p: ChainProposalDTO;
  view: ChainViewDTO;
  /** Is this address one of the viewer's own credentials? */
  mine(address: string): boolean;
  /** Is any of the viewer's credentials on the signer list? */
  viewerIsSigner: boolean;
  /** The credential used for signing is on the list and can sign. */
  onList: boolean;
  /** The credential used for signing is ready but not on the list: the panel's blocked notice explains it. */
  blocked: boolean;
  /** Another action is running, or a submission is still unconfirmed: every chain button waits. */
  held: boolean;
  open: RowVerb | null;
  phase: ChainPhase;
  onOpen(verb: RowVerb): void;
  onCancel(): void;
  onConfirm(): void;
  /** Error line under the row. */
  error: string | null;
  /** The 202 line of this row's action, if it was the one submitted. */
  note?: React.ReactNode;
}

export function ProposalRow({ p, view, mine, viewerIsSigner, onList, blocked, held, open, phase, onOpen, onCancel, onConfirm, error, note }: ProposalRowProps) {
  const a = p.action;
  const title = proposalTitle(p, view, mine);
  const stale = p.staleReason;
  const proposerEmail = p.proposer.memberEmail ?? UNKNOWN_MEMBER;
  const delayEnds = p.delayEndsAt !== null ? Date.parse(p.delayEndsAt) : null;
  const delayOver = delayEnds !== null && delayEnds <= Date.now();
  const flags = VERB_ORDER.filter((v) => p[ROW_VERBS[v].flag]);
  const removesMine = a.kind === 'removeSigner' && mine(a.address);
  const proposedByMe = mine(p.proposer.address);
  // A superseded anchor cannot be approved (the server says iCanApprove false); other signers still see why.
  const supersededApprove = stale === 'superseded' && a.kind === 'anchor' && viewerIsSigner && !proposedByMe && !p.iCanApprove;
  const showBlockedLine = blocked && flags.length > 0;
  const blockedId = `proposal-${p.id}-blocked`;
  const staleId = `proposal-${p.id}-stale`;
  const describedBy = (extra?: string) => [blocked ? 'signers-blocked' : '', showBlockedLine ? blockedId : '', extra ?? ''].filter(Boolean).join(' ') || undefined;

  let badge: { status: BadgeStatus; label: string };
  if (stale) badge = { status: 'DRAFT', label: STALE_BADGE[stale] };
  else if (delayEnds !== null) badge = { status: 'NEEDS_REVIEW', label: delayOver ? 'Ready to apply' : 'Waiting period' };
  else badge = { status: 'NEEDS_REVIEW', label: 'Awaiting approval' };

  const approvedBy = p.approvals;
  const spec = open ? ROW_VERBS[open] : null;

  function button(v: RowVerb, extraDescribed?: string) {
    const s = ROW_VERBS[v];
    const enabled = onList && !held;
    return (
      <Button
        key={v}
        variant={s.variant}
        size="sm"
        data-trigger={`row:${p.id}:${v}`}
        aria-label={`${s.button} proposal: ${title}`}
        aria-disabled={!enabled || undefined}
        aria-describedby={describedBy(extraDescribed)}
        onClick={() => { if (enabled) onOpen(v); }}
      >
        {s.button}
      </Button>
    );
  }

  return (
    <li className={`st-proposal${stale ? ' st-proposal--stale' : ''}`} id={`proposal-${p.id}`} tabIndex={-1}>
      <div className="st-proposal__body">
        <p className="st-proposal__head">
          <span className="st-proposal__what">{title}</span>
          <Badge status={badge.status} label={badge.label} className="st-badge-ink" />
        </p>
        {a.kind === 'anchor' && (
          <dl className="st-kv">
            <dt>Manifest hash</dt><dd>{a.manifestHash}</dd>
            <dt>Prepared by</dt><dd>{proposerEmail}</dd>
          </dl>
        )}
        <p className="st-note">
          Proposed by {proposerEmail} · {p.votesHave} of {p.votesNeeded} approvals · Expires <When iso={p.expiresAt} />
        </p>
        {approvedBy.length > 0 && (
          <p className="st-note">
            Approved by {approvedBy.map((x) => `${x.memberEmail ?? UNKNOWN_MEMBER}${x.counted ? '' : ' (no longer counts)'}`).join(', ')}
          </p>
        )}
        {!stale && delayEnds !== null && (
          p.iCanVeto ? (
            <p className="st-note st-blocked">
              {delayOver
                ? 'The waiting period is over. Your address will be removed when any signer applies it. You can still veto it until then.'
                : <>This would remove your address from the signer list after <When iso={p.delayEndsAt!} />. Only you can stop it: veto it if you did not expect this.</>}
            </p>
          ) : (
            <p className="st-note">
              {delayOver
                ? 'The waiting period is over. Any signer can apply it.'
                : <>Only one other member could decide this, so it takes effect after a 72-hour waiting period, on <When iso={p.delayEndsAt!} />. Until it is applied, the member being removed can veto it.</>}
            </p>
          )
        )}
        {!stale && removesMine && !p.iCanApprove && !proposedByMe && (
          <p className="st-note">You cannot approve a proposal to remove your own address.</p>
        )}
        {stale && (
          <p className="st-note" id={staleId}>
            {STALE_LINE[stale]}{stale === 'superseded' && p.iCanWithdraw ? ' Withdraw it, then submit the new snapshot.' : ''}
          </p>
        )}
        {showBlockedLine && <p className="st-note" id={blockedId}>Your signing credential is not on the list — see the note above.</p>}
      </div>

      {open === null && (flags.length > 0 || supersededApprove) && (
        <div className="st-proposal__actions">
          {supersededApprove && (
            <Button
              variant="primary" size="sm" aria-label={`Approve proposal: ${title}`} aria-disabled="true"
              aria-describedby={staleId} onClick={() => { /* disabled with a reason: nothing to do */ }}
            >
              Approve
            </Button>
          )}
          {flags.map((v) => button(v))}
        </div>
      )}

      {open !== null && spec && (
        <div className="st-proposal__confirm">
          <SignConfirm
            detail={spec.detail(title)}
            confirmLabel={spec.confirm}
            confirmVariant={spec.confirmVariant}
            phase={phase}
            onConfirm={onConfirm}
            onCancel={onCancel}
          />
        </div>
      )}
      {note}
      {error && <p className="st-error st-proposal__msg" role="alert">{error}</p>}
    </li>
  );
}
