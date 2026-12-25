import { useEffect, useRef, useState } from 'react';
import { useChainView } from '../../api/chain';
import type { ChainProposalDTO, ChainViewDTO } from '../../api/types';
import { useEntityCtx } from '../../app/EntityContext';
import { useGoTo } from '../../app/useGoTo';
import { useSigningCredential } from '../../signing/SigningCredentialContext';
import { UNKNOWN_MEMBER, relativeFuture, shortAddress } from '../../workspaces/settings/chainFormat';
import { same } from '../../workspaces/settings/ProposalRow';

const inFuture = (iso: string | null) => (iso === null ? null : relativeFuture(Date.parse(iso) - Date.now()));

/** First line of an item: the action word comes first, then what it is about. */
function headline(p: ChainProposalDTO, view: ChainViewDTO): string {
  const a = p.action;
  if (p.iCanVeto && a.kind === 'removeSigner') return `Veto window: removal of your address ${shortAddress(a.address)}`;
  switch (a.kind) {
    case 'anchor': return `Approve: anchor ${a.periodId}, prepared by ${p.proposer.memberEmail ?? UNKNOWN_MEMBER}`;
    case 'addSigner': return `Approve: add ${a.memberEmail ?? 'unknown member'} as a signer`;
    case 'removeSigner': {
      const email = view.signers.find((s) => same(s.address, a.address))?.memberEmail;
      return `Approve: remove ${shortAddress(a.address)}${email ? ` (${email})` : ''} from the signers`;
    }
    case 'setThresholds': return `Approve: change approvals needed — list changes ${a.admin}, anchoring ${a.anchor}`;
  }
}

function subline(p: ChainProposalDTO): string {
  if (p.iCanVeto) {
    const rel = inFuture(p.delayEndsAt);
    if (p.delayEndsAt !== null && rel === null) return 'Waiting period over — can be applied at any time';
    return rel ? `Takes effect ${rel} unless you veto it` : 'Takes effect once it has enough approvals unless you veto it';
  }
  return `${p.votesHave} of ${p.votesNeeded} · expires ${inFuture(p.expiresAt) ?? 'now'}`;
}

/**
 * The proposals waiting for this viewer, in the top bar: approve, or the veto only the member being removed can cast.
 * Absent from the page (not hidden) while there is nothing to act on, the company is not enabled, or the chain view
 * is loading or unreadable: a control that is always there, or an error in the bar, would train people to ignore it.
 */
export function PendingApprovals() {
  const { entity, periods, setPeriodId, setStep } = useEntityCtx();
  const goTo = useGoTo();
  const { data: view } = useChainView(entity?.id ?? '');
  const { credential } = useSigningCredential();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  // A click anywhere outside closes the list.
  useEffect(() => {
    if (!open) return;
    const onDown = (ev: MouseEvent) => { if (!root.current?.contains(ev.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  if (!entity || !view?.enabled) return null;
  const items = view.proposals.filter((p) => p.iCanApprove || p.iCanVeto);
  const n = items.length;
  if (n === 0) return null;
  const onList = !!credential && view.signers.some((s) => same(s.address, credential.address));

  function go(p: ChainProposalDTO) {
    setOpen(false);
    const month = p.action.kind === 'anchor' && !p.iCanVeto ? p.action.periodId : null;
    if (month !== null && periods.some((x) => x.periodId === month)) {
      // In this order: changing the month puts the close flow back to its first step.
      setPeriodId(month);
      setStep('anchor');
      goTo('close', 'anchor-step-title');
    } else goTo('settings', `proposal-${p.id}`);
  }

  return (
    <div
      className="topbar-approvals"
      ref={root}
      onKeyDown={(ev) => { if (ev.key === 'Escape' && open) { setOpen(false); toggle.current?.focus(); } }}
      onBlur={(ev) => { const to = ev.relatedTarget as Node | null; if (open && to && !root.current?.contains(to)) setOpen(false); }}
    >
      <button
        type="button"
        ref={toggle}
        className="approvals-toggle"
        aria-expanded={open}
        aria-controls="approvals-list"
        aria-label={`${n} proposal${n === 1 ? '' : 's'} waiting for you`}
        onClick={() => setOpen(!open)}
      >
        <span>Waiting for you</span>
        <span className="approvals-count" aria-hidden="true">{n > 9 ? '9+' : n}</span>
      </button>
      {open && (
        <div id="approvals-list" className="approvals-pop">
          <h2 className="sr-only">Waiting for you</h2>
          <ul>
            {items.map((p) => (
              <li key={p.id}>
                <button type="button" className={`approvals-item${p.iCanVeto ? ' approvals-item--veto' : ''}`} onClick={() => go(p)}>
                  <span>{headline(p, view)}</span>
                  <span className="approvals-sub">{subline(p)}</span>
                  {!onList && <span className="approvals-sub">Switch your signing credential to act on this.</span>}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
