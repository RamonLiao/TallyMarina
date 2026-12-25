import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { Badge, Button, Card, Table, AddressText } from '../../components/ui';
import { ApiClientError } from '../../api/client';
import { ChainActionError, describeChainError, useChainAction, useChainView, useSubmittedHold } from '../../api/chain';
import { qk } from '../../api/hooks';
import type { ChainSignerDTO, ChainViewDTO, ClientIntent } from '../../api/types';
import { SignConfirm } from '../../signing/SignConfirm';
import { SigningRestore } from '../../signing/SigningCredentialPicker';
import { KIND_LABEL } from '../../signing/labels';
import { useSigningCredential } from '../../signing/SigningCredentialContext';
import { ProposalRow, OK_TEXT, type RowVerb } from './ProposalRow';
import { UNKNOWN_MEMBER, shortAddress } from './chainFormat';
import './settings.css';

const same = (a: string, b: string) => normalizeSuiAddress(a) === normalizeSuiAddress(b);
const THRESHOLD_ERROR = 'Use whole numbers: 2 to 32 for list changes, 1 to 32 for anchoring.';

/** What is open: which control opened it, the intent it would sign, and the line to show when it is done. */
interface Pending { key: string; intent: ClientIntent; ok: string }
/** Where a message belongs: under the control group that caused it. */
interface Msg { group: string; text: string }

function parseThreshold(s: string, min: number): number | null {
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return n >= min && n <= 32 ? n : null;
}

export function SignersPanel({ entityId, selfEmail }: { entityId: string; selfEmail: string | null }) {
  const qc = useQueryClient();
  const { data: view, error: loadError, isPending, refetch } = useChainView(entityId);
  const action = useChainAction(entityId);
  const hold = useSubmittedHold(entityId);
  const { credential, status, available, select } = useSigningCredential();

  const [open, setOpen] = useState<Pending | null>(null);
  const [error, setError] = useState<Msg | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [heldGroup, setHeldGroup] = useState<string | null>(null);
  const [showThresholds, setShowThresholds] = useState(false);
  const [adminStr, setAdminStr] = useState('');
  const [anchorStr, setAnchorStr] = useState('');
  const [addChoice, setAddChoice] = useState('');
  const title = useRef<HTMLHeadingElement>(null);
  const addSelect = useRef<HTMLSelectElement>(null);
  const focusKey = useRef<string | null>(null);
  const focusAdd = useRef(false);

  // After the surface changes by the user's own act: focus goes to the control that opened it, else to the panel title.
  useEffect(() => {
    if (focusAdd.current && addSelect.current) { focusAdd.current = false; addSelect.current.focus(); }
    if (focusKey.current === null) return;
    const key = focusKey.current;
    focusKey.current = null;
    const trigger = [...document.querySelectorAll<HTMLElement>('#signers-panel [data-trigger]')].find((el) => el.dataset['trigger'] === key);
    (trigger ?? title.current)?.focus();
  });

  const ready = status === 'ready' && credential !== null;
  const signers = view?.signers ?? [];
  const onList = !!credential && signers.some((s) => same(s.address, credential.address));
  const mine = (address: string) => available.some((c) => same(c.address, address));
  const viewerIsSigner = signers.some((s) => mine(s.address));
  const held = action.pending || hold.state === 'waiting';
  // Every chain button needs all three: the selected credential is on the list and can sign, and nothing is running.
  const canAct = ready && onList && !held;
  const canEnable = ready && !held; // nobody is on the list yet
  const blocked = view?.enabled === true && ready && !onList;
  const describedBy = blocked ? 'signers-blocked' : undefined;

  function begin(p: Pending) { setError(null); setOk(null); setOpen(p); }
  const close = () => setOpen(null);
  const cancel = (key: string) => { focusKey.current = key; close(); };

  async function perform() {
    if (!open) return;
    const { key, intent, ok: okText } = open;
    const group = key.startsWith('row:') ? key.split(':').slice(0, 2).join(':') : key.split(':')[0]!;
    setError(null); setOk(null); hold.clear(); setHeldGroup(null);
    try {
      const result = await action.run(intent);
      focusKey.current = key;
      close();
      if (result.status === 'SUBMITTED') { setHeldGroup(group); hold.mark(); } else setOk(okText);
    } catch (e) {
      focusKey.current = key;
      close();
      const code = e instanceof ChainActionError ? e.code : '';
      // Two approvers at once: the proposal is gone after the refetch (action.run awaited it), so this is not an error.
      const proposalGone = intent.kind === 'approve'
        && (code === 'INTENT_STATE_MISMATCH' || (code === 'CHAIN_TX_ABORTED' && /EProposalNotFound/.test((e as Error).message)))
        && !qc.getQueryData<ChainViewDTO>(qk.chain(entityId))?.proposals.some((p) => p.id === intent.proposalId);
      if (intent.kind === 'createChain' && code === 'CHAIN_ALREADY_PROVISIONED') setOk('On-chain anchoring is enabled.');
      else if (proposalGone) setOk('Already approved by someone else.');
      else setError({ group, text: describeChainError(e) });
    }
  }

  const frame = (children: React.ReactNode) => (
    <Card className="st-panel" id="signers-panel" aria-labelledby="signers-title">
      <h2 className="st-title" id="signers-title" ref={title} tabIndex={-1}>On-chain signers</h2>
      {children}
    </Card>
  );

  // ---- loading, failure ----

  if (isPending) return frame(<p className="st-note" role="status">Loading the signer list…</p>);
  if (!view) {
    const unreachable = loadError instanceof ApiClientError && loadError.code === 'CHAIN_UNREACHABLE';
    return frame(
      <>
        <p className="st-error" role="alert">{describeChainError(loadError)}</p>
        <div><Button variant="ghost" size="sm" onClick={() => { void refetch(); }}>{unreachable ? 'Check again' : 'Retry'}</Button></div>
      </>,
    );
  }

  const errorOf = (group: string) => (error?.group === group ? <p className="st-error" role="alert">{error.text}</p> : null);
  const noteOf = (group: string) => {
    if (heldGroup !== group || hold.state === 'none') return null;
    return (
      <div className="st-submitted">
        <p className="st-note" role="status">
          {hold.state === 'late'
            ? 'Still not confirmed. Check again before retrying; submitting twice can create two proposals.'
            : 'Submitted. The chain has not confirmed it yet.'}
        </p>
        <Button variant="ghost" size="sm" onClick={() => { void refetch(); }}>Check again</Button>
      </div>
    );
  };

  // ---- not enabled ----

  if (!view.enabled) {
    const key = 'enable';
    const enableOpen = open?.key === key;
    return frame(
      <>
        <p className="st-note">Period anchors are recorded on the Sui network. Enabling sets up this company&apos;s signer list with you as its first signer.</p>
        <SigningRestore focusTarget={() => document.querySelector<HTMLElement>('#signers-panel [data-trigger="enable"]')} />
        <div>
          <Button
            data-trigger={key}
            aria-disabled={!canEnable || undefined}
            aria-expanded={enableOpen || undefined}
            aria-controls={enableOpen ? 'signers-confirm' : undefined}
            onClick={() => { if (canEnable) begin({ key, intent: { kind: 'createChain' }, ok: 'On-chain anchoring is enabled.' }); }}
          >
            Enable on-chain anchoring
          </Button>
        </div>
        {enableOpen && (
          <SignConfirm
            id="signers-confirm"
            detail="This creates the company's signer list on the Sui network and cannot be undone. You become its only signer until you add others."
            confirmLabel="Sign and enable"
            phase={action.phase}
            onConfirm={() => { void perform(); }}
            onCancel={() => cancel(key)}
          />
        )}
        {errorOf('enable')}
        {noteOf('enable')}
        {ok && <p className="st-ok" role="status">{ok}</p>}
      </>,
    );
  }

  // ---- enabled ----

  const rows: ChainSignerDTO[] = [...signers.filter((s) => mine(s.address)), ...signers.filter((s) => !mine(s.address))];
  const removalOpenFor = (address: string) => view.proposals.some((p) => p.action.kind === 'removeSigner' && same(p.action.address, address));
  const emailOf = (s: ChainSignerDTO) => s.memberEmail ?? 'unknown member';

  const selected = credential ? view.addCandidates.find((c) => same(c.address, credential.address)) : undefined;
  const listed = available.find((c) => signers.some((s) => same(s.address, c.address)));
  const addOpenFor = credential ? view.proposals.some((p) => p.action.kind === 'addSigner' && same(p.action.address, credential.address)) : false;

  function blockedNotice() {
    if (!blocked || !credential) return null;
    let detail: React.ReactNode;
    if (selected && listed) {
      detail = (
        <>
          <p className="st-note">Your {listed.label} is on the list. Switch to it, then propose adding {credential.label} below.</p>
          <div>
            <Button variant="ghost" size="sm" onClick={() => {
              const from = credential.address;
              select(listed.address);
              setAddChoice(from);
              focusAdd.current = true;
            }}>Switch to {listed.label}</Button>
          </div>
        </>
      );
    } else if (selected) {
      detail = (
        <>
          <p className="st-note">Ask another signer to propose adding it. They will find it under Add a signer as {selfEmail ?? 'your email'} — {credential.label}.</p>
          <AddressText address={credential.address} />
        </>
      );
    } else if (addOpenFor) {
      detail = <p className="st-note">A proposal to add it is open. It is added once enough signers approve.</p>;
    } else {
      detail = (
        <>
          <p className="st-note">Ask another signer to propose adding it.</p>
          <AddressText address={credential.address} />
        </>
      );
    }
    return (
      <div className="st-blocked" id="signers-blocked" role="note">
        <p className="st-note">You sign with {credential.label}, which is not on this company&apos;s signer list. On-chain actions are off until it is added. Sign-offs are not affected.</p>
        {detail}
      </div>
    );
  }

  // thresholds form
  const admin = parseThreshold(adminStr, 2);
  const anchor = parseThreshold(anchorStr, 1);
  const thresholdsValid = admin !== null && anchor !== null;
  const thresholdsChanged = thresholdsValid && (admin !== view.adminThreshold || anchor !== view.anchorThreshold);
  const thresholdsOpen = open?.key === 'thresholds';
  // add form
  const chosen = view.addCandidates.find((c) => c.address === addChoice);
  const addOpen = open?.key === 'add';

  const removeKey = open?.key.startsWith('remove:') ? open.key : null;
  const removeSigner = removeKey ? signers.find((s) => s.address === removeKey.slice('remove:'.length)) : undefined;

  return frame(
    <>
      <p className="st-note">Changes to this list need approval from other signers. Anchoring a period needs the approvals set below.</p>
      <SigningRestore />
      {blockedNotice()}

      <h3 className="st-subtitle">Signers</h3>
      <Table<ChainSignerDTO>
        label="On-chain signers"
        stack="sm"
        rows={rows}
        getKey={(s) => s.address}
        columns={[
          {
            key: 'member', header: 'Member', label: 'Member', clip: true,
            render: (s) => (s.memberAccountId === null
              ? <span className="st-soft" title={UNKNOWN_MEMBER}>{UNKNOWN_MEMBER}</span>
              : <span title={`${s.memberEmail ?? ''}${mine(s.address) ? ' (you)' : ''}`}>{s.memberEmail}{mine(s.address) ? ' (you)' : ''}</span>),
          },
          { key: 'address', header: 'Address', label: 'Address', nowrap: true, render: (s) => <AddressText address={s.address} /> },
          {
            key: 'kind', header: 'Kind', label: 'Kind', nowrap: true,
            render: (s) => (
              <>
                <span>{s.credentialKind ? KIND_LABEL[s.credentialKind] : '—'}</span>
                {s.credentialRevoked && <div><Badge status="REJECTED" label="Credential removed" /></div>}
              </>
            ),
          },
          {
            key: 'action', header: '', action: true,
            render: (s) => {
              if (!viewerIsSigner || signers.length < 2 || removalOpenFor(s.address)) return null;
              const key = `remove:${s.address}`;
              const isOpen = open?.key === key;
              return (
                <Button
                  variant="ghost" size="sm" data-trigger={key}
                  aria-label={`Propose removing ${emailOf(s)} ${shortAddress(s.address)}`}
                  aria-disabled={!canAct || undefined}
                  aria-describedby={describedBy}
                  aria-expanded={isOpen || undefined}
                  aria-controls={isOpen ? 'signers-confirm' : undefined}
                  onClick={() => { if (canAct) begin({ key, intent: { kind: 'proposeRemoveSigner', address: s.address }, ok: 'Proposed.' }); }}
                >
                  Remove…
                </Button>
              );
            },
          },
        ]}
      />
      {signers.length === 1 && <p className="st-note">The only address on the list cannot be removed. Add another signer first.</p>}
      {removeKey && removeSigner && (
        <SignConfirm
          id="signers-confirm"
          detail={`Proposal: remove ${shortAddress(removeSigner.address)} (${emailOf(removeSigner)}) from the signer list. If this leaves only one other member able to decide, it takes effect after a 72-hour waiting period, during which ${removeSigner.memberEmail ?? 'that member'} can veto it.`}
          confirmLabel="Sign and propose"
          confirmVariant="danger"
          phase={action.phase}
          onConfirm={() => { void perform(); }}
          onCancel={() => cancel(removeKey)}
        />
      )}
      {errorOf('remove')}
      {noteOf('remove')}

      <h3 className="st-subtitle">Approvals needed</h3>
      <dl className="st-kv">
        <dt>Approvals to change the signer list or thresholds</dt><dd>{view.adminThreshold}</dd>
        <dt>Approvals to anchor a period</dt><dd>{view.anchorThreshold}</dd>
      </dl>
      <p className="st-note">Fewer are needed while fewer members are on the list.</p>
      {viewerIsSigner && (
        <div>
          <Button
            variant="ghost" size="sm"
            aria-expanded={showThresholds}
            aria-controls="signers-thresholds"
            onClick={() => {
              if (!showThresholds) { setAdminStr(String(view.adminThreshold)); setAnchorStr(String(view.anchorThreshold)); }
              if (showThresholds && thresholdsOpen) close();
              setShowThresholds(!showThresholds);
            }}
          >
            Change approvals needed
          </Button>
        </div>
      )}
      {viewerIsSigner && showThresholds && (
        <>
          <div className="st-form" id="signers-thresholds">
            <label className="st-field">
              <span>Approvals to change the signer list or thresholds (2–32)</span>
              <input className="st-input" type="number" min={2} max={32} value={adminStr}
                onChange={(e) => { setAdminStr(e.target.value); if (thresholdsOpen) close(); }} />
            </label>
            <label className="st-field">
              <span>Approvals to anchor a period (1–32)</span>
              <input className="st-input" type="number" min={1} max={32} value={anchorStr}
                onChange={(e) => { setAnchorStr(e.target.value); if (thresholdsOpen) close(); }} />
            </label>
            <Button
              data-trigger="thresholds"
              aria-disabled={!(thresholdsChanged && canAct) || undefined}
              aria-describedby={describedBy}
              aria-expanded={thresholdsOpen || undefined}
              aria-controls={thresholdsOpen ? 'signers-confirm' : undefined}
              onClick={() => {
                if (!(thresholdsChanged && canAct) || admin === null || anchor === null) return;
                begin({ key: 'thresholds', intent: { kind: 'proposeSetThresholds', admin, anchor }, ok: 'Proposed.' });
              }}
            >
              Propose
            </Button>
          </div>
          {!thresholdsValid && <p className="st-error">{THRESHOLD_ERROR}</p>}
          {thresholdsOpen && admin !== null && anchor !== null && (
            <SignConfirm
              id="signers-confirm"
              detail={`Proposal: change approvals needed — list changes ${view.adminThreshold} → ${admin}, anchoring ${view.anchorThreshold} → ${anchor}.`}
              confirmLabel="Sign and propose"
              phase={action.phase}
              onConfirm={() => { void perform(); }}
              onCancel={() => cancel('thresholds')}
            />
          )}
        </>
      )}
      {errorOf('thresholds')}
      {noteOf('thresholds')}

      <h3 className="st-subtitle">Open proposals</h3>
      {view.proposals.length === 0 ? <p className="st-note">No open proposals.</p> : (
        <ul className="st-proposals" aria-label="Open proposals">
          {view.proposals.map((p) => {
            const group = `row:${p.id}`;
            const openVerb = open?.key.startsWith(`${group}:`) ? (open.key.split(':')[2] as RowVerb) : null;
            return (
              <ProposalRow
                key={p.id}
                p={p}
                view={view}
                mine={mine}
                viewerIsSigner={viewerIsSigner}
                onList={ready && onList}
                blocked={blocked}
                held={held}
                open={openVerb}
                phase={action.phase}
                onOpen={(verb) => begin({ key: `${group}:${verb}`, intent: { kind: verb, proposalId: p.id }, ok: OK_TEXT[verb] })}
                onCancel={() => cancel(`${group}:${openVerb}`)}
                onConfirm={() => { void perform(); }}
                error={error?.group === group ? error.text : null}
                note={noteOf(group)}
              />
            );
          })}
        </ul>
      )}

      {viewerIsSigner && (
        <>
          <h3 className="st-subtitle">Add a signer</h3>
          {view.addCandidates.length === 0 ? (
            <p className="st-note">No credentials to add. A colleague must be a member and sign in once before their credential can be added.</p>
          ) : (
            <>
              <div className="st-form">
                <label className="st-field st-field--grow">
                  <span>Credential</span>
                  <select
                    ref={addSelect}
                    className="st-input st-select"
                    value={chosen ? addChoice : ''}
                    onChange={(e) => { setAddChoice(e.target.value); if (addOpen) close(); }}
                  >
                    <option value="">Choose a credential…</option>
                    {view.addCandidates.map((c) => (
                      <option key={c.address} value={c.address}>{c.memberEmail} — {KIND_LABEL[c.credentialKind]} · {shortAddress(c.address)}</option>
                    ))}
                  </select>
                </label>
                <Button
                  data-trigger="add"
                  aria-disabled={!(chosen && canAct) || undefined}
                  aria-describedby={describedBy}
                  aria-expanded={addOpen || undefined}
                  aria-controls={addOpen ? 'signers-confirm' : undefined}
                  onClick={() => {
                    if (!chosen || !canAct) return;
                    begin({ key: 'add', intent: { kind: 'proposeAddSigner', credentialAddress: chosen.address }, ok: 'Proposed.' });
                  }}
                >
                  Propose adding
                </Button>
              </div>
              {addOpen && chosen && (
                <SignConfirm
                  id="signers-confirm"
                  detail={`Proposal: add ${chosen.memberEmail}'s ${KIND_LABEL[chosen.credentialKind]} · ${shortAddress(chosen.address)} to the signer list.`}
                  confirmLabel="Sign and propose"
                  phase={action.phase}
                  onConfirm={() => { void perform(); }}
                  onCancel={() => cancel('add')}
                />
              )}
            </>
          )}
          {errorOf('add')}
          {noteOf('add')}
        </>
      )}

      {view.unrecordedAnchors && <p className="st-note">The chain holds anchors this app has not recorded yet. The anchor history may be incomplete.</p>}
      {ok && <p className="st-ok" role="status">{ok}</p>}
    </>,
  );
}
