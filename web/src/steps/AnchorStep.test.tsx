/**
 * The anchor step. WHY these behaviours matter: anchoring a period is irreversible and, with two or more signers, is a
 * two-person act. The step must (1) predict one step vs. submit-for-review from the server's `anchorVotesNeeded` but
 * show what happened from the RESULT, (2) never celebrate or error for a second approver who lost the race,
 * (3) never offer an approval the server says is dead (superseded), (4) never sign with a credential that is not on the
 * company's signer list, and (5) never turn an impatient click or a 202 into a second submission.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EntityProvider, useEntityCtx } from '../app/EntityContext';
import { WorkspaceProvider, useWorkspace } from '../app/WorkspaceContext';
import { ApiClientError } from '../api/client';
import { onChainActionDone } from '../data/cockpitSignal';
import * as endpoints from '../api/endpoints';
import type { AnchorDTO, ChainAnchorResultDTO, ChainViewDTO, SnapshotDTO } from '../api/types';

vi.mock('@mysten/dapp-kit-react', () => ({ useDAppKit: () => ({}), useWallets: () => [], useCurrentAccount: () => null }));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: () => false }));

import { AnchorStep } from './AnchorStep';
import { GOOGLE_CRED, StubSigningCredentialProvider, WALLET_CRED, type StubSigningProps } from '../signing/testUtils';
import {
  GOOGLE_ADDRESS, OTHER_ADDRESS, OTHER_ACCOUNT, OTHER_EMAIL, ME_ACCOUNT, ME_EMAIL, THIRD_ADDRESS, chainView, meSigner, notEnabledView, otherSigner,
  proposal, signer, twoSignerView, type Fn, type Spy,
} from '../test/chainFixtures';
import { periodsBody } from '../test/periodFixtures';

const LABEL = GOOGLE_CRED.label;
const ENTITY = { id: 'e1', displayName: 'Acme', chainObjectId: '0xchain', originalPackageId: '0x3' };
const FROZEN: SnapshotDTO = { id: 's1', periodId: '2026-06', manifestHash: '0xMH', merkleRoot: '0xMR', leafCount: 3, supersedesSeq: null, status: 'FROZEN' };
const NEWER: SnapshotDTO = { ...FROZEN, id: 's2', manifestHash: '0xMH2', merkleRoot: '0xMR2' };

const anchorAction = (snapshotId: string | null = 's1', manifestHash = '0xMH') =>
  ({ kind: 'anchor' as const, manifestHash, merkleRoot: '0xMR', periodId: '2026-06', baseSeq: 0, supersedesSeq: 0, snapshotId });
const anchorProposal = (over: Partial<Parameters<typeof proposal>[0]> = {}) => proposal({ id: '7', action: anchorAction(), ...over });
const byMe = { address: GOOGLE_ADDRESS, memberAccountId: ME_ACCOUNT, memberEmail: ME_EMAIL };
const anchorResult = (over: Partial<ChainAnchorResultDTO> = {}): ChainAnchorResultDTO => ({
  id: 'a1', snapshotId: 's1', seq: 1, link: '0xLINK', digest: '0xDIGEST', explorerUrl: 'https://suiscan.xyz/testnet/tx/0xDIGEST',
  anchoredAt: '2026-06-22T00:00:00Z', proposalId: '7', preparer: GOOGLE_ADDRESS, approvers: [GOOGLE_ADDRESS], legacy: false, ...over,
});
const listed = (a: ChainAnchorResultDTO): AnchorDTO => ({ ...a, merkleRoot: '0xMR', periodId: '2026-06', leafCount: 3 });

let view: ChainViewDTO;
let anchors: AnchorDTO[];
let snapshotResult: SnapshotDTO;
let getView: Spy;
let getAnchors: Spy;
let freeze: Spy;
let prepare: Spy;
let execute: Spy;
let signBytes: Fn;

const ENTITY_Y = { id: 'e2', displayName: 'Bolt', chainObjectId: '0xchainy', originalPackageId: '0x3' };
function Probe() {
  const { activeWorkspace } = useWorkspace();
  const { step, setEntity } = useEntityCtx();
  return (
    <>
      <output aria-label="where">{activeWorkspace}|{step}</output>
      <button type="button" onClick={() => setEntity(ENTITY_Y)}>switch to Bolt</button>
    </>
  );
}

function renderStep(signing: Partial<StubSigningProps> = {}, staleness?: Parameters<typeof AnchorStep>[0]) {
  signBytes = vi.fn(async () => ({ signature: 'SIG' }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <EntityProvider>
        <WorkspaceProvider>
          <StubSigningCredentialProvider available={[GOOGLE_CRED]} signSponsoredBytes={signBytes} {...signing}>
            <AnchorStep {...staleness} />
            <Probe />
          </StubSigningCredentialProvider>
        </WorkspaceProvider>
      </EntityProvider>
    </QueryClientProvider>,
  );
}
/** The chain view has been read: Freeze is also shown while it loads, so "Freeze is offered" means nothing before this. */
const loaded = () => waitFor(() => {
  expect(getView).toHaveBeenCalled();
  expect(screen.queryByText("Checking this company's signer list…")).toBeNull();
});
const reviewList = () => document.querySelector<HTMLElement>('dl.as-review')!;
const where = () => screen.getByLabelText('where').textContent;
const freezeButton = () => screen.findByRole('button', { name: /^freeze snapshot$/i });
async function freezeNow() {
  await userEvent.click(await freezeButton());
  await screen.findByText(/merkleRoot 0xMR/);
}
async function confirmWith(trigger: RegExp | string, confirm: string) {
  await userEvent.click(await screen.findByRole('button', { name: trigger }));
  await userEvent.click(within(await screen.findByRole('group', { name: `Sign with ${LABEL}?` })).getByRole('button', { name: confirm }));
}

beforeEach(() => {
  vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody());
  view = chainView();
  anchors = [];
  snapshotResult = FROZEN;
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([ENTITY]);
  vi.spyOn(endpoints, 'getJournal').mockResolvedValue([]);
  freeze = vi.spyOn(endpoints, 'snapshot').mockImplementation(async () => snapshotResult);
  getAnchors = vi.spyOn(endpoints, 'getAnchors').mockImplementation(async () => ({ anchors, inclusionProof: null }));
  getView = vi.spyOn(endpoints, 'getChainView').mockImplementation(async () => view);
  prepare = vi.spyOn(endpoints, 'prepareChainTx').mockResolvedValue({ bytes: 'BYTES', digest: 'DIGEST' });
  execute = vi.spyOn(endpoints, 'executeChainTx').mockImplementation(async () => ({ status: 'SUCCEEDED', chain: view, anchor: null }));
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('before anything is frozen', () => {
  it('a month with no entries says there is nothing to anchor', async () => {
    vi.spyOn(endpoints, 'snapshot').mockRejectedValue(new ApiClientError('EMPTY_SNAPSHOT', 'no POSTABLE journal entries to snapshot', 409));
    renderStep();
    await loaded();
    await userEvent.click(await freezeButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('2026-06 has no entries, so there is nothing to anchor. This does not hold up the next month.');
  });

  it('says it is checking the signer list while the chain view loads, and Freeze is already there', async () => {
    getView.mockImplementation(() => new Promise(() => {}));
    renderStep();
    expect(await screen.findByText("Checking this company's signer list…")).toHaveAttribute('role', 'status');
    expect(await freezeButton()).toBeEnabled();
  });

  it('a company that has not enabled on-chain anchoring is pointed to Settings, not shown an error; Freeze still works', async () => {
    view = notEnabledView();
    const { container } = renderStep();
    expect(await screen.findByText('This company has not enabled on-chain anchoring yet.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(container.textContent).not.toMatch(/null/);
    expect(await freezeButton()).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Open Settings to enable' }));
    expect(where()).toBe('settings|ingest');
  });

  it('not enabled: after Freeze there is no anchor or submit button, only the pointer to Settings', async () => {
    view = notEnabledView();
    renderStep();
    await screen.findByText('This company has not enabled on-chain anchoring yet.');
    await freezeNow();
    expect(screen.queryByRole('button', { name: /anchor on-chain|submit for review/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open Settings to enable' })).toBeInTheDocument();
  });

  it('a chain view that cannot be read is an alert with Retry; Freeze is still available', async () => {
    getView.mockRejectedValueOnce(new ApiClientError('CHAIN_UNREACHABLE', 'rpc down', 502));
    renderStep();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read the chain. If you just signed, check again in a moment.');
    expect(await freezeButton()).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: /^(retry|check again)$/i }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('a refused freeze says why under the button; the next successful freeze clears it', async () => {
    // WHY: the server refuses a snapshot of a period that is not locked (409 PERIOD_NOT_LOCKED), and the step
    // can be reached before the lock. Without this line the button does nothing visible.
    freeze.mockRejectedValueOnce(new ApiClientError('PERIOD_NOT_LOCKED', 'lock the period before anchoring', 409));
    renderStep();
    await userEvent.click(await freezeButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Lock the period before freezing a snapshot.');
    expect(await freezeButton()).toBeEnabled();
    await freezeNow();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('any other refusal shows what the server said', async () => {
    freeze.mockRejectedValueOnce(new ApiClientError('EXCEPTIONS_BLOCKING', '2 open exceptions block the snapshot', 409));
    renderStep();
    await userEvent.click(await freezeButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('2 open exceptions block the snapshot');
  });

  it('freezing re-reads the chain view (an older proposal of the period may just have become superseded)', async () => {
    renderStep();
    await loaded();
    await screen.findByRole('button', { name: /^freeze snapshot$/i });
    const before = getView.mock.calls.length;
    await freezeNow();
    await waitFor(() => expect(getView.mock.calls.length).toBeGreaterThan(before));
  });

  it('stale Freeze CTA reads "Freeze restatement (v{latestSnapshotSeq+1})", using latestSnapshotSeq not anchoredSeq', async () => {
    renderStep({}, { anchorStaleness: { stale: true, anchoredSeq: 2, anchoredRoot: '0xAR', currentRoot: '0xCR', latestSnapshotSeq: 5 } });
    expect(await screen.findByRole('button', { name: /freeze restatement \(v6\)/i })).toBeInTheDocument();
  });
});

describe('one step vs submit for review is predicted from anchorVotesNeeded', () => {
  it('anchorVotesNeeded === 1: one "Anchor on-chain" button, the snapshot line and who signs; no submit button', async () => {
    view = chainView({ anchorVotesNeeded: 1 });
    renderStep();
    await freezeNow();
    expect(screen.getByRole('button', { name: 'Anchor on-chain' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /submit for review/i })).toBeNull();
    expect(screen.getByText(`Signing with ${LABEL}.`)).toBeInTheDocument();
  });

  it('anchorVotesNeeded > 1: "Submit for review" and how many must agree; no one-step button', async () => {
    view = twoSignerView({ anchorVotesNeeded: 2 });
    renderStep();
    await freezeNow();
    expect(screen.getByRole('button', { name: 'Submit for review' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Anchor on-chain' })).toBeNull();
    expect(screen.getByText('2 signers must agree. You count as the first.')).toBeInTheDocument();
  });

  it('the confirm for one step names the credential and says it cannot be undone; nothing is prepared before the confirm', async () => {
    renderStep();
    await freezeNow();
    await userEvent.click(screen.getByRole('button', { name: 'Anchor on-chain' }));
    const box = screen.getByRole('group', { name: `Sign with ${LABEL}?` });
    expect(within(box).getByText('Anchoring 2026-06. This records the snapshot on the Sui network and cannot be undone.')).toBeInTheDocument();
    expect(within(box).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('one step: proposeAnchor for the frozen snapshot, signed by the selected credential, then the celebration and the hash chain once', async () => {
    execute.mockImplementation(async () => {
      anchors = [listed(anchorResult())];
      return { status: 'SUCCEEDED', chain: view, anchor: anchorResult() };
    });
    renderStep();
    await freezeNow();
    await confirmWith('Anchor on-chain', 'Sign and anchor');
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'proposeAnchor', snapshotId: 's1' } }));
    expect(signBytes).toHaveBeenCalledWith('BYTES', GOOGLE_CRED.address);
    expect(execute).toHaveBeenCalledWith('e1', { digest: 'DIGEST', signature: 'SIG' });
    expect(await screen.findByRole('heading', { name: /anchored on-chain/i })).toBeInTheDocument();
    expect(await screen.findAllByText(/seq #1/i)).toHaveLength(1);
    expect(screen.getAllByText(/0xDIGEST/).length).toBeGreaterThan(0);
  });

  it('what is shown after the action follows the RESULT: a one-step button answered without an anchor shows awaiting review', async () => {
    view = chainView({ anchorVotesNeeded: 1 });
    execute.mockImplementation(async () => {
      view = twoSignerView({ proposals: [anchorProposal({ proposer: byMe, approvals: [{ ...byMe, counted: true }] })] });
      return { status: 'SUCCEEDED', chain: view, anchor: null };
    });
    renderStep();
    await freezeNow();
    await confirmWith('Anchor on-chain', 'Sign and anchor');
    expect(await screen.findByText('Awaiting review')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /anchored on-chain/i })).toBeNull();
  });

  it('what is shown after the action follows the RESULT: a submit button answered WITH an anchor celebrates', async () => {
    view = twoSignerView({ anchorVotesNeeded: 2 });
    execute.mockImplementation(async () => {
      anchors = [listed(anchorResult())];
      return { status: 'SUCCEEDED', chain: view, anchor: anchorResult() };
    });
    renderStep();
    await freezeNow();
    await confirmWith('Submit for review', 'Sign and submit');
    expect(await screen.findByRole('heading', { name: /anchored on-chain/i })).toBeInTheDocument();
  });

  it('Cancel signs nothing and gives focus back to the button that opened the confirm', async () => {
    renderStep();
    await freezeNow();
    const trigger = screen.getByRole('button', { name: 'Anchor on-chain' });
    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group')).toBeNull();
    expect(trigger).toHaveFocus();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('ten rapid clicks on the confirm make exactly one prepare and one execute', async () => {
    renderStep();
    await freezeNow();
    await userEvent.click(screen.getByRole('button', { name: 'Anchor on-chain' }));
    const confirm = within(screen.getByRole('group')).getByRole('button', { name: 'Sign and anchor' });
    for (let i = 0; i < 10; i++) confirm.click();
    await waitFor(() => expect(execute).toHaveBeenCalled());
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('a cancelled wallet prompt says nothing was submitted and never calls execute', async () => {
    renderStep({ signSponsoredBytes: vi.fn(async () => { throw new Error('User rejected the request'); }) });
    await freezeNow();
    await confirmWith('Anchor on-chain', 'Sign and anchor');
    expect(await screen.findByRole('alert')).toHaveTextContent('Signing was cancelled. Nothing was submitted.');
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('awaiting review (the preparer)', () => {
  const awaiting = (over: Partial<Parameters<typeof proposal>[0]> = {}) =>
    twoSignerView({ proposals: [anchorProposal({ proposer: byMe, approvals: [{ ...byMe, counted: true }], iCanWithdraw: true, ...over })] });

  it('submitting shows the pending review, the preparer and who is awaited, and no celebration', async () => {
    view = twoSignerView({ anchorVotesNeeded: 2 });
    execute.mockImplementation(async () => { view = awaiting(); return { status: 'SUCCEEDED', chain: view, anchor: null }; });
    renderStep();
    await freezeNow();
    await userEvent.click(screen.getByRole('button', { name: 'Submit for review' }));
    expect(screen.getByText('Submitting 2026-06 for review. It is anchored once 1 more signer approves.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sign and submit' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'proposeAnchor', snapshotId: 's1' } }));
    expect(await screen.findByText('Awaiting review')).toBeInTheDocument();
    const review = reviewList();
    expect(within(review).getByText(ME_EMAIL)).toBeInTheDocument();
    expect(screen.getByText(`Waiting for: ${OTHER_EMAIL}`)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /anchored on-chain/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit for review' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('shows period, full manifest hash, preparer, approvals and expiry in the review block, from the proposal itself (reload)', async () => {
    view = awaiting();
    renderStep();
    await screen.findByText('Awaiting review');
    const dl = reviewList();
    expect(within(dl).getByText('2026-06')).toBeInTheDocument();
    expect(within(dl).getByText('0xMH')).toBeInTheDocument();
    expect(within(dl).getByText(ME_EMAIL)).toBeInTheDocument();
    expect(within(dl).getByText(new RegExp(`1 of 2.*Approved by ${ME_EMAIL}`))).toBeInTheDocument();
    expect(within(dl).getByText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2}/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /freeze/i })).toBeNull();
  });

  it('"Waiting for" lists unapproved signers once each, leaves out the viewer, and says "Any n of" when fewer are needed than listed', async () => {
    view = twoSignerView({
      signers: [meSigner(), otherSigner(), signer({ address: THIRD_ADDRESS, memberAccountId: 'a-third', memberEmail: 'third@x.co' }), signer({ address: `0x${'4'.repeat(64)}` })],
      proposals: [anchorProposal({ proposer: byMe, approvals: [{ ...byMe, counted: true }], votesHave: 1, votesNeeded: 2 })],
    });
    renderStep();
    expect(await screen.findByText(`Waiting for: Any 1 of: ${OTHER_EMAIL}, third@x.co, Unknown member`)).toBeInTheDocument();
  });

  it('Withdraw submission: confirm names what happens, signs a withdraw of this proposal', async () => {
    view = awaiting();
    execute.mockImplementation(async () => { view = twoSignerView(); return { status: 'SUCCEEDED', chain: view, anchor: null }; });
    renderStep();
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw submission' }));
    expect(screen.getByText('Withdrawing returns the snapshot to frozen. You can submit it again.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sign and withdraw' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'withdraw', proposalId: '7' } }));
    await waitFor(() => expect(screen.queryByText('Awaiting review')).toBeNull());
    expect(await freezeButton()).toBeInTheDocument();
    // The viewer's own action removed the proposal: that is not "the proposal changed under the confirmation".
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('no Withdraw button when the server does not allow it', async () => {
    view = awaiting({ iCanWithdraw: false });
    renderStep();
    await screen.findByText('Awaiting review');
    expect(screen.queryByRole('button', { name: 'Withdraw submission' })).toBeNull();
  });
});

describe('reviewing (another signer)', () => {
  const pending = (over: Partial<Parameters<typeof proposal>[0]> = {}) => twoSignerView({ proposals: [anchorProposal({ iCanApprove: true, ...over })] });

  it('opens straight on the review block with the preparer, the hash and Approve; "View journal entries" goes to the Journal step', async () => {
    view = pending();
    renderStep();
    expect(await screen.findByText('Awaiting your review')).toBeInTheDocument();
    const dl = reviewList();
    expect(within(dl).getByText('2026-06')).toBeInTheDocument();
    expect(within(dl).getByText('0xMH')).toBeInTheDocument();
    expect(within(dl).getByText(OTHER_EMAIL)).toBeInTheDocument();
    expect(screen.getByText('The journal shows the books as they are now. The manifest hash above is what will be anchored.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'View journal entries' }));
    expect(where()).toBe('close|journal');
  });

  it('Approve: the confirm names the preparer and that the last approval is final; one approve intent for this proposal', async () => {
    view = pending();
    execute.mockImplementation(async () => {
      anchors = [listed(anchorResult({ approvers: [OTHER_ADDRESS, GOOGLE_ADDRESS], preparer: OTHER_ADDRESS }))];
      return { status: 'SUCCEEDED', chain: view, anchor: anchorResult({ approvers: [OTHER_ADDRESS, GOOGLE_ADDRESS], preparer: OTHER_ADDRESS }) };
    });
    renderStep();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(screen.getByText(`Approving the anchor of 2026-06, prepared by ${OTHER_EMAIL}. If yours is the last approval needed, this records it on the Sui network and cannot be undone.`)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'approve', proposalId: '7' } }));
    expect(await screen.findByRole('heading', { name: /anchored on-chain/i })).toBeInTheDocument();
  });

  it('an open Approve confirm closes when its proposal is replaced; nothing is signed until the new one is confirmed', async () => {
    // WHY: the confirm was opened on proposal 7 (manifest 0xMH). If the preparer withdraws it and submits another
    // snapshot, the view refresh puts proposal 8 under the same open box. "Sign and approve" must never approve a
    // manifest the signer did not open the confirm on.
    view = pending();
    renderStep();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(screen.getByRole('group', { name: `Sign with ${LABEL}?` })).toBeInTheDocument();

    view = twoSignerView({ proposals: [anchorProposal({ id: '8', iCanApprove: true, action: anchorAction('s2', '0xMH2') })] });
    focusManager.setFocused(false); focusManager.setFocused(true);       // the periodic re-read of the chain view
    await waitFor(() => expect(within(reviewList()).getByText('0xMH2')).toBeInTheDocument());
    expect(screen.queryByRole('group', { name: `Sign with ${LABEL}?` })).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('The proposal changed while the confirmation was open. Check it and confirm again.');
    expect(prepare).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveFocus();   // not dropped to <body>

    await confirmWith('Approve', 'Sign and approve');
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'approve', proposalId: '8' } }));
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('an open Submit confirm closes when the number of approvals needed changes: submitting would now anchor at once', async () => {
    // WHY: "Submit for review" and "Anchor on-chain" send the same request; how many signers must agree decides
    // which one it is. Confirmed as a submission for review, it must not go out once one vote is enough, because
    // that anchors immediately and cannot be undone.
    view = twoSignerView({ anchorVotesNeeded: 2 });
    renderStep();
    await freezeNow();
    await userEvent.click(await screen.findByRole('button', { name: 'Submit for review' }));
    expect(screen.getByRole('group', { name: `Sign with ${LABEL}?` })).toBeInTheDocument();
    view = twoSignerView({ anchorVotesNeeded: 1 });
    focusManager.setFocused(false); focusManager.setFocused(true);
    expect(await screen.findByRole('button', { name: 'Anchor on-chain' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: `Sign with ${LABEL}?` })).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('The proposal changed while the confirmation was open. Check it and confirm again.');
    expect(prepare).not.toHaveBeenCalled();
  });

  it('an open confirm stays open when the view is re-read and its proposal is still the same', async () => {
    view = pending();
    renderStep();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    const reads = getView.mock.calls.length;
    focusManager.setFocused(false); focusManager.setFocused(true);
    await waitFor(() => expect(getView.mock.calls.length).toBeGreaterThan(reads));
    expect(screen.getByRole('group', { name: `Sign with ${LABEL}?` })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an approval that is not the last one leaves the step awaiting review with no celebration', async () => {
    view = pending();
    execute.mockImplementation(async () => {
      view = twoSignerView({ proposals: [anchorProposal({ votesHave: 2, votesNeeded: 3, approvals: [{ address: OTHER_ADDRESS, counted: true, memberAccountId: OTHER_ACCOUNT, memberEmail: OTHER_EMAIL }, { ...byMe, counted: true }] })] });
      return { status: 'SUCCEEDED', chain: view, anchor: null };
    });
    renderStep();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    await waitFor(() => expect(execute).toHaveBeenCalled());
    expect(await screen.findByText('Awaiting review')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /anchored on-chain/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('a signer who may not approve (server says iCanApprove false) sees "Awaiting review" and no Approve button', async () => {
    view = pending({ iCanApprove: false });
    renderStep();
    expect(await screen.findByText('Awaiting review')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('a proposal for another period is not this step\'s business', async () => {
    view = twoSignerView({ proposals: [anchorProposal({ iCanApprove: true, action: { ...anchorAction(), periodId: '2026-05' } })] });
    renderStep();
    await loaded();
    expect(await freezeButton()).toBeInTheDocument();
    expect(screen.queryByText(/awaiting/i)).toBeNull();
  });

  it('an expired or out-of-date proposal is not offered for approval', async () => {
    view = twoSignerView({ proposals: [anchorProposal({ staleReason: 'expired' }), anchorProposal({ id: '8', staleReason: 'seqMoved' })] });
    renderStep();
    await loaded();
    expect(await freezeButton()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByText(/awaiting|superseded/i)).toBeNull();
  });
});

describe('a newer snapshot was frozen after the proposal was submitted (superseded)', () => {
  const superseded = (over: Partial<Parameters<typeof proposal>[0]> = {}) =>
    twoSignerView({ proposals: [anchorProposal({ staleReason: 'superseded', iCanApprove: false, ...over })] });
  const LINE = 'A newer snapshot of this period was frozen after this was submitted. It can no longer be approved.';

  it('a reviewer sees Superseded, the explanation, and Approve disabled with that explanation as its description', async () => {
    view = superseded();
    renderStep();
    expect(await screen.findByText('Superseded')).toBeInTheDocument();
    const line = screen.getByText(LINE);
    const approve = screen.getByRole('button', { name: 'Approve' });
    expect(approve).toHaveAttribute('aria-disabled', 'true');
    expect(approve).toHaveAccessibleDescription(LINE);
    expect(line).toBeInTheDocument();
    await userEvent.click(approve);
    expect(screen.queryByRole('group')).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('Freeze is offered again, and the newer snapshot can be submitted without waiting for the old proposal', async () => {
    view = superseded();
    snapshotResult = NEWER;
    renderStep();
    await screen.findByText('Superseded');
    await userEvent.click(await freezeButton());
    await userEvent.click(await screen.findByRole('button', { name: 'Submit for review' }));
    await userEvent.click(screen.getByRole('button', { name: 'Sign and submit' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'proposeAnchor', snapshotId: 's2' } }));
  });

  it('withdrawing the superseded submission really signs a withdraw of that proposal', async () => {
    // WHY: the screen tells the preparer to withdraw it before submitting the new snapshot. The button and the
    // confirm were there, but the confirm looked only at the live proposal and sent nothing.
    view = superseded({ proposer: byMe, iCanWithdraw: true });
    renderStep();
    await confirmWith('Withdraw submission', 'Sign and withdraw');
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'withdraw', proposalId: '7' } }));
  });

  it('the preparer can withdraw the superseded submission; the explanation adds how', async () => {
    view = superseded({ proposer: byMe, iCanWithdraw: true });
    renderStep();
    expect(await screen.findByText(`${LINE} Withdraw it, then submit the new snapshot.`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Withdraw submission' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('ANCHOR_SUPERSEDED from the server gives the same explanation and re-reads the chain view', async () => {
    renderStep();
    await freezeNow();
    const before = getView.mock.calls.length;
    prepare.mockRejectedValueOnce(new ApiClientError('ANCHOR_SUPERSEDED', 'newer exists', 409));
    await confirmWith('Anchor on-chain', 'Sign and anchor');
    expect(await screen.findByRole('alert')).toHaveTextContent('A newer snapshot of this period has been frozen. Submit that one instead.');
    expect(getView.mock.calls.length).toBeGreaterThan(before);
  });
});

describe('ANCHOR_SUPERSEDED while submitting', () => {
  it('drops the stale snapshot: the explanation stays, Freeze is offered, the old Submit is gone, and a fresh freeze is submittable', async () => {
    view = twoSignerView({ anchorVotesNeeded: 2 });
    renderStep();
    await freezeNow();
    prepare.mockRejectedValueOnce(new ApiClientError('ANCHOR_SUPERSEDED', 'newer exists', 409));
    await confirmWith('Submit for review', 'Sign and submit');
    expect(await screen.findByRole('alert')).toHaveTextContent('A newer snapshot of this period has been frozen. Submit that one instead.');
    expect(screen.queryByRole('button', { name: 'Submit for review' })).toBeNull();
    snapshotResult = NEWER;
    await userEvent.click(await freezeButton());
    await userEvent.click(await screen.findByRole('button', { name: 'Submit for review' }));
    await userEvent.click(screen.getByRole('button', { name: 'Sign and submit' }));
    await waitFor(() => expect(prepare).toHaveBeenLastCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'proposeAnchor', snapshotId: 's2' } }));
  });
});

describe('two approvers at almost the same time', () => {
  const pending = () => twoSignerView({ proposals: [anchorProposal({ iCanApprove: true })] });

  it('the server answers the second approver with the anchor the other one completed: anchored, no celebration, no error', async () => {
    view = pending();
    const theirs = anchorResult({ approvers: [OTHER_ADDRESS, THIRD_ADDRESS], preparer: OTHER_ADDRESS });
    execute.mockImplementation(async () => { anchors = [listed(theirs)]; return { status: 'SUCCEEDED', chain: view, anchor: theirs }; });
    renderStep();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByText('Already approved by someone else. This period is anchored.')).toHaveAttribute('role', 'status');
    expect(screen.getByText('Anchored')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /anchored on-chain/i })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getAllByText(/seq #1/i)).toHaveLength(1);
  });

  it('INTENT_STATE_MISMATCH with the proposal gone and its snapshot anchored on re-read is the same anchored state, not an error', async () => {
    view = pending();
    renderStep();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    execute.mockImplementation(async () => {
      view = twoSignerView();
      anchors = [listed(anchorResult({ approvers: [OTHER_ADDRESS, THIRD_ADDRESS] }))];
      throw new ApiClientError('INTENT_STATE_MISMATCH', 'this proposal is no longer open', 409);
    });
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByText('Already approved by someone else. This period is anchored.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('heading', { name: /anchored on-chain/i })).toBeNull();
  });

  it('INTENT_STATE_MISMATCH while the proposal is still open is a real error and is shown verbatim', async () => {
    view = pending();
    renderStep();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    execute.mockRejectedValue(new ApiClientError('INTENT_STATE_MISMATCH', 'the snapshot content no longer matches this proposal', 409));
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('the snapshot content no longer matches this proposal');
    expect(screen.queryByText(/Already approved by someone else/)).toBeNull();
  });

  it('INTENT_STATE_MISMATCH is not "anchored" just because the records list an anchor: the proposal must also be gone', async () => {
    view = pending();
    renderStep();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    anchors = [listed(anchorResult({ approvers: [OTHER_ADDRESS, THIRD_ADDRESS] }))];
    execute.mockRejectedValue(new ApiClientError('INTENT_STATE_MISMATCH', 'the snapshot content no longer matches this proposal', 409));
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('the snapshot content no longer matches this proposal');
    expect(screen.queryByText(/Already approved by someone else/)).toBeNull();
  });

  it('CHAIN_TX_ABORTED is shown verbatim', async () => {
    view = pending();
    renderStep();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    execute.mockRejectedValue(new ApiClientError('CHAIN_TX_ABORTED', 'aborted on chain: EMemberAlreadyApproved', 409));
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('aborted on chain: EMemberAlreadyApproved');
  });

  it('ALREADY_ANCHORED (409) means the period is anchored: refresh and show anchored, no error', async () => {
    renderStep();
    await freezeNow();
    anchors = [listed(anchorResult({ approvers: [OTHER_ADDRESS] }))];
    prepare.mockRejectedValueOnce(new ApiClientError('ALREADY_ANCHORED', 'already anchored', 409));
    await confirmWith('Anchor on-chain', 'Sign and anchor');
    expect(await screen.findByText('Already approved by someone else. This period is anchored.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('heading', { name: /anchored on-chain/i })).toBeNull();
  });
});

describe('202: submitted, not yet confirmed', () => {
  it('says so, holds the buttons, and never guesses an outcome', async () => {
    execute.mockResolvedValue({ status: 'SUBMITTED' });
    renderStep();
    await freezeNow();
    await confirmWith('Anchor on-chain', 'Sign and anchor');
    expect(await screen.findByText('Submitted. The chain has not confirmed it yet.')).toHaveAttribute('role', 'status');
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Anchor on-chain' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('heading', { name: /anchored on-chain/i })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('settles from the chain view: when the proposal appears, the step shows awaiting review', async () => {
    view = twoSignerView({ anchorVotesNeeded: 2 });
    execute.mockResolvedValue({ status: 'SUBMITTED' });
    renderStep();
    await freezeNow();
    await confirmWith('Submit for review', 'Sign and submit');
    await screen.findByText('Submitted. The chain has not confirmed it yet.');
    view = twoSignerView({ proposals: [anchorProposal({ proposer: byMe, approvals: [{ ...byMe, counted: true }] })] });
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Awaiting review')).toBeInTheDocument();
    expect(screen.queryByText('Submitted. The chain has not confirmed it yet.')).toBeNull();
  });

  it('tells the cockpit again when the 202 settles (the anchor may have landed after the action returned)', async () => {
    execute.mockResolvedValue({ status: 'SUBMITTED' });
    renderStep();
    await freezeNow();
    await confirmWith('Anchor on-chain', 'Sign and anchor');
    await screen.findByText('Submitted. The chain has not confirmed it yet.');
    const seen = vi.fn();
    const off = onChainActionDone(seen);
    view = chainView({ seq: 1 });
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(seen).toHaveBeenCalledWith('e1'));
    off();
  });

  it('settles from the recorded anchor: if it landed, the step shows it (celebration only when the viewer signed it)', async () => {
    execute.mockResolvedValue({ status: 'SUBMITTED' });
    renderStep();
    await freezeNow();
    await confirmWith('Anchor on-chain', 'Sign and anchor');
    await screen.findByText('Submitted. The chain has not confirmed it yet.');
    anchors = [listed(anchorResult())];
    view = chainView({ seq: 1 });
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByRole('heading', { name: /anchored on-chain/i })).toBeInTheDocument();
  });
});

describe('the selected signing credential must be on the signer list', () => {
  const NOT_LISTED = () => chainView({ signers: [otherSigner()], anchorVotesNeeded: 1 });

  it('not on the list: the anchor button is aria-disabled and described, a click opens nothing, and the notice links to Settings', async () => {
    view = NOT_LISTED();
    renderStep();
    await freezeNow();
    const button = screen.getByRole('button', { name: 'Anchor on-chain' });
    const note = `You sign with ${LABEL}, which is not on this company's signer list. Sign-offs are not affected.`;
    expect(screen.getByText(note)).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(new RegExp(note.slice(0, 40)));
    await userEvent.click(button);
    expect(screen.queryByRole('group')).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Open signer settings' }));
    expect(where()).toBe('settings|ingest');
  });

  it('not on the list: Submit for review and Approve are disabled the same way', async () => {
    view = twoSignerView({ signers: [otherSigner(), signer({ address: THIRD_ADDRESS, memberAccountId: 'a-t', memberEmail: 't@x.co' })] });
    const { unmount } = renderStep();
    await freezeNow();
    expect(screen.getByRole('button', { name: 'Submit for review' })).toHaveAttribute('aria-disabled', 'true');
    unmount();
    view = twoSignerView({ signers: [otherSigner(), signer({ address: THIRD_ADDRESS })], proposals: [anchorProposal({ iCanApprove: true })] });
    renderStep();
    const approve = await screen.findByRole('button', { name: 'Approve' });
    expect(approve).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(approve);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('the rule follows the selection: a selected credential that is not on the list is disabled even though another credential of the account is', async () => {
    view = chainView({ signers: [meSigner()], anchorVotesNeeded: 1 });
    renderStep({ available: [GOOGLE_CRED, WALLET_CRED], selected: WALLET_CRED.address });
    await freezeNow();
    expect(screen.getByRole('button', { name: 'Anchor on-chain' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(new RegExp(`You sign with ${WALLET_CRED.label}`))).toBeInTheDocument();
  });

  it('a signing credential that cannot sign shows the restore line above the buttons, which are disabled', async () => {
    renderStep({ status: 'needsReauth' });
    await freezeNow();
    expect(screen.getByText('Your Google sign-in has expired for signing.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Anchor on-chain' })).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Anchor on-chain' }));
    expect(prepare).not.toHaveBeenCalled();
  });

  it('"Change" next to who signs goes to the signing credentials in Settings', async () => {
    renderStep();
    await freezeNow();
    await userEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect(where()).toBe('settings|ingest');
  });
});

describe('a pending snapshot whose submission expired or went out of date', () => {
  // WHY: the server keeps the snapshot PENDING_REVIEW while its stale proposal is on the chain, so Submit can only fail
  // ("Something went wrong"), and nothing on this screen said why or what to do. The way out is to clear the proposal.
  const PENDING: SnapshotDTO = { ...FROZEN, status: 'PENDING_REVIEW' };
  const LINES = {
    expired: 'This proposal expired before it had enough approvals.',
    seqMoved: 'Another anchor was recorded first, so this one can no longer be applied.',
  } as const;
  const staleView = (staleReason: 'expired' | 'seqMoved', over: Partial<Parameters<typeof proposal>[0]> = {}, viewOver: Partial<ChainViewDTO> = {}) =>
    twoSignerView({ proposals: [anchorProposal({ proposer: byMe, approvals: [{ ...byMe, counted: true }], staleReason, iCanPrune: true, ...over })], ...viewOver });
  const noSubmit = () => expect(screen.queryByRole('button', { name: /anchor on-chain|submit for review/i })).toBeNull();

  for (const reason of ['expired', 'seqMoved'] as const) {
    it(`${reason}: explains it in the proposal row's words, offers Clear (no Submit); Clear prunes once, then Freeze and Submit work again`, async () => {
      view = staleView(reason);
      snapshotResult = PENDING;
      execute.mockImplementation(async () => {
        view = twoSignerView(); // the proposal is gone; the server puts the snapshot back to FROZEN
        snapshotResult = FROZEN;
        return { status: 'SUCCEEDED', chain: view, anchor: null };
      });
      renderStep();
      await freezeNow();
      expect(await screen.findByText(LINES[reason])).toBeInTheDocument();
      noSubmit();
      await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
      const box = screen.getByRole('group', { name: `Sign with ${LABEL}?` });
      expect(within(box).getByText('Clearing removes this expired proposal from the chain.')).toBeInTheDocument();
      await userEvent.click(within(box).getByRole('button', { name: 'Sign and clear' }));
      await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'prune', proposalId: '7' } }));
      expect(await freezeButton()).toBeInTheDocument();
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(LINES[reason])).toBeNull();
      await freezeNow();
      expect(screen.getByRole('button', { name: 'Submit for review' })).toBeEnabled();
    });
  }

  it('a viewer whose credential is not on the list sees the explanation and the blocked notice, and no live button', async () => {
    view = staleView('expired', { proposer: { address: OTHER_ADDRESS, memberAccountId: OTHER_ACCOUNT, memberEmail: OTHER_EMAIL }, iCanPrune: false },
      { signers: [otherSigner(), signer({ address: THIRD_ADDRESS, memberAccountId: 'a-t', memberEmail: 't@x.co' })] });
    snapshotResult = PENDING;
    renderStep();
    await freezeNow();
    expect(await screen.findByText(LINES.expired)).toBeInTheDocument();
    expect(screen.getByText(`You sign with ${LABEL}, which is not on this company's signer list. Sign-offs are not affected.`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
    noSubmit();
  });

  it('a credential that cannot sign right now: the explanation and the restore line, no Clear button', async () => {
    view = staleView('seqMoved');
    snapshotResult = PENDING;
    renderStep({ status: 'needsReauth' });
    await freezeNow();
    expect(await screen.findByText(LINES.seqMoved)).toBeInTheDocument();
    expect(screen.getByText('Your Google sign-in has expired for signing.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
    noSubmit();
  });

  it('pending, but its proposal is not in the view: no Submit; it re-reads the chain, then offers Freeze again', async () => {
    view = twoSignerView();
    snapshotResult = PENDING;
    renderStep();
    await loaded();
    let release: () => void = () => {};
    getView.mockImplementation(() => new Promise((r) => { release = () => r(view); })); // the re-reads wait
    await freezeNow();
    expect(screen.getByText("Checking this company's signer list…")).toHaveAttribute('role', 'status');
    noSubmit();
    getView.mockImplementation(async () => view);
    release(); // still no proposal for this snapshot: the server has put it back to FROZEN
    expect(await freezeButton()).toBeInTheDocument();
    snapshotResult = FROZEN;
    await freezeNow();
    expect(screen.getByRole('button', { name: 'Submit for review' })).toBeEnabled();
  });

  it('ILLEGAL_TRANSITION on submit gets its own sentence, not the generic one, and Freeze is offered again', async () => {
    view = twoSignerView();
    renderStep();
    await freezeNow();
    prepare.mockRejectedValueOnce(new ApiClientError('ILLEGAL_TRANSITION', 'snapshot PENDING_REVIEW, expected FROZEN', 409));
    await confirmWith('Submit for review', 'Sign and submit');
    expect(await screen.findByRole('alert')).toHaveTextContent('This changed while you were working on it. The latest state is shown.');
    noSubmit();
    expect(await freezeButton()).toBeInTheDocument();
  });
});

describe('switching the company', () => {
  // WHY: the step's local state (the frozen snapshot, the anchored / held state) belongs to one company. Carried over,
  // company Y would be offered X's snapshot for submission, or shown X's anchored state.
  it('a snapshot frozen in X is not offered for submission in Y', async () => {
    renderStep();
    await freezeNow();
    expect(screen.getByRole('button', { name: 'Anchor on-chain' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'switch to Bolt' }));
    await waitFor(() => expect(getView).toHaveBeenCalledWith('e2'));
    expect(await freezeButton()).toBeInTheDocument();
    expect(screen.queryByText(/merkleRoot 0xMR/)).toBeNull();
    expect(screen.queryByRole('button', { name: /anchor on-chain|submit for review/i })).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('the 202 hold from X does not follow to Y', async () => {
    execute.mockResolvedValue({ status: 'SUBMITTED' });
    renderStep();
    await freezeNow();
    await confirmWith('Anchor on-chain', 'Sign and anchor');
    await screen.findByText('Submitted. The chain has not confirmed it yet.');
    await userEvent.click(screen.getByRole('button', { name: 'switch to Bolt' }));
    await waitFor(() => expect(getView).toHaveBeenCalledWith('e2'));
    expect(await freezeButton()).toBeInTheDocument();
    expect(screen.queryByText('Submitted. The chain has not confirmed it yet.')).toBeNull();
  });
});

describe('what stays as it was', () => {
  it('hash-chain renders seq blocks from useAnchors', async () => {
    anchors = [
      listed(anchorResult({ id: 'a0', seq: 1, link: '0xLINK1', digest: '0xDIG1' })),
      listed(anchorResult({ id: 'a1', seq: 2, link: '0xLINK2', digest: '0xDIG2' })),
    ];
    renderStep();
    await screen.findByText(/seq #1/i);
    await screen.findByText(/seq #2/i);
  });

  it('HashChain panel has no Mascot', async () => {
    anchors = [listed(anchorResult())];
    const { container } = renderStep();
    await screen.findByText(/seq #1/i);
    expect(container.querySelector('.austere')?.querySelector('img, svg[data-mascot]')).toBeNull();
  });

  it('renders inclusion proof block when useAnchors returns a non-null proof, asked with journal[0].idempotencyKey (C2)', async () => {
    const journalSpy = vi.spyOn(endpoints, 'getJournal').mockResolvedValue([
      { id: 'je1', eventId: 'ev1', idempotencyKey: 'ikey-abc', leafHash: '0xLH', je: { idempotencyKey: 'ikey-abc', lineageHash: '0xLIN', reversalOf: null, lines: [] } },
    ]);
    getAnchors.mockResolvedValue({
      anchors: [listed(anchorResult())],
      inclusionProof: { idempotencyKey: 'ikey-abc', leafIndex: 2, siblings: [{ hash: '0xSIB1', position: 'L' }, { hash: '0xSIB2', position: 'R' }], merkleRoot: '0xROOT1234567890AB' },
    });
    renderStep();
    await screen.findByText(/Inclusion proof/i);
    expect(screen.getByText(/leaf #2/i)).toBeTruthy();
    await waitFor(() => expect(getAnchors).toHaveBeenCalledWith('e1', 'ikey-abc'));
    expect(journalSpy).toHaveBeenCalledWith('e1', '2026-06');
  });

  it('useAnchors called with undefined key (no crash) when the journal is empty (C2 guard)', async () => {
    renderStep();
    await screen.findByText(/No anchors yet/i);
    await waitFor(() => expect(getAnchors).toHaveBeenCalledWith('e1', undefined));
  });
});
