/**
 * The On-chain signers panel. WHY these behaviours matter: every button here ends in a signature on the Sui network.
 * The panel must (1) only offer what the server says this viewer may do AND what the credential used for signing
 * can do, (2) always say which credential will sign, and (3) never turn an impatient click into two submissions.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import * as endpoints from '../../api/endpoints';
import type { ChainViewDTO } from '../../api/types';

vi.mock('@mysten/dapp-kit-react', () => ({ useDAppKit: () => ({}), useWallets: () => [], useCurrentAccount: () => null }));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: () => false }));

import { renderSettings } from './testUtils';
import { SignersPanel } from './SignersPanel';
import { GOOGLE_CRED, StubSigningCredentialProvider, WALLET_CRED, type StubSigningProps } from '../../signing/testUtils';
import {
  GOOGLE_ADDRESS, OTHER_ACCOUNT, OTHER_ADDRESS, OTHER_EMAIL, OTHER_WALLET_ADDRESS, ME_EMAIL, THIRD_ADDRESS, candidate, chainView, inDays, meSigner,
  notEnabledView, otherSigner, proposal, signer, twoSignerView, type Fn, type Spy,
} from '../../test/chainFixtures';

const GOOGLE_LABEL = GOOGLE_CRED.label; // Google sign-in · 0x1111…1111
const WALLET_LABEL = WALLET_CRED.label; // External wallet · 0xaaaa…aaaa
const TIME = /\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2}/;

let view: ChainViewDTO;
let prepare: Spy;
let execute: Spy;
let getView: Spy;
let signBytes: Fn;

function renderPanel(signing: Partial<StubSigningProps> = {}) {
  signBytes = vi.fn(async () => ({ signature: 'SIG' }));
  return renderSettings(
    <StubSigningCredentialProvider available={[GOOGLE_CRED]} signSponsoredBytes={signBytes} {...signing}>
      <SignersPanel entityId="e1" selfEmail={ME_EMAIL} />
    </StubSigningCredentialProvider>,
  );
}
const panelReady = () => screen.findByRole('heading', { name: 'On-chain signers' });

beforeEach(() => {
  view = chainView();
  getView = vi.spyOn(endpoints, 'getChainView').mockImplementation(async () => view);
  prepare = vi.spyOn(endpoints, 'prepareChainTx').mockResolvedValue({ bytes: 'BYTES', digest: 'DIGEST' });
  execute = vi.spyOn(endpoints, 'executeChainTx').mockImplementation(async () => ({ status: 'SUCCEEDED', chain: view, anchor: null }));
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const removeAddr = (a: string) => proposal({ id: '5', action: { kind: 'removeSigner', address: a } });

describe('states', () => {
  it('shows a loading line, then (not enabled) only the enable action, no signer table', async () => {
    view = notEnabledView();
    renderPanel();
    expect(screen.getByText('Loading the signer list…')).toHaveAttribute('role', 'status');
    await screen.findByRole('button', { name: 'Enable on-chain anchoring' });
    expect(screen.getByText(/Enabling sets up this company's signer list with you as its first signer\./)).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Add a signer' })).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('a load error is a mapped message with a Retry that reads the chain again', async () => {
    getView.mockRejectedValueOnce(new ApiClientError('CHAIN_UNREACHABLE', 'rpc down', 502));
    renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read the chain. If you just signed, check again in a moment.');
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await panelReady();
    await screen.findByRole('table', { name: 'On-chain signers' });
  });

  it('enabling: the confirm box names the credential, says it cannot be undone, and one confirmation creates the chain', async () => {
    view = notEnabledView();
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Enable on-chain anchoring' }));
    const box = screen.getByRole('group', { name: `Sign with ${GOOGLE_LABEL}?` });
    expect(within(box).getByText(/cannot be undone\. You become its only signer until you add others\./)).toBeInTheDocument();
    expect(prepare).not.toHaveBeenCalled();
    view = chainView();
    await userEvent.click(within(box).getByRole('button', { name: 'Sign and enable' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'createChain' } }));
    expect(signBytes).toHaveBeenCalledWith('BYTES', GOOGLE_CRED.address);
    expect(execute).toHaveBeenCalledWith('e1', { digest: 'DIGEST', signature: 'SIG' });
    expect(await screen.findByText('On-chain anchoring is enabled.')).toBeInTheDocument();
    expect(await screen.findByRole('table', { name: 'On-chain signers' })).toBeInTheDocument();
  });

  it('CHAIN_ALREADY_PROVISIONED while enabling is not an error', async () => {
    view = notEnabledView();
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Enable on-chain anchoring' }));
    prepare.mockRejectedValueOnce(new ApiClientError('CHAIN_ALREADY_PROVISIONED', 'already', 409));
    view = chainView();
    await userEvent.click(screen.getByRole('button', { name: 'Sign and enable' }));
    expect(await screen.findByText('On-chain anchoring is enabled.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('cancelling the confirm box signs nothing and puts focus back on the trigger; Escape does the same', async () => {
    view = notEnabledView();
    renderPanel();
    const trigger = await screen.findByRole('button', { name: 'Enable on-chain anchoring' });
    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const box = screen.getByRole('group', { name: `Sign with ${GOOGLE_LABEL}?` });
    expect(within(box).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('group')).toBeNull();
    expect(trigger).toHaveFocus();
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(trigger).toHaveFocus();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('while the signing credential cannot sign, the restore line is shown and enabling is aria-disabled and does nothing', async () => {
    view = notEnabledView();
    renderPanel({ status: 'needsReauth' });
    const enable = await screen.findByRole('button', { name: 'Enable on-chain anchoring' });
    expect(screen.getByText('Your Google sign-in has expired for signing.')).toBeInTheDocument();
    expect(enable).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(enable);
    expect(screen.queryByRole('group')).toBeNull();
  });
});

describe('signer list', () => {
  it('lists members with a short address and Copy, the kind, and Unknown member for a null member; the viewer is first and marked', async () => {
    view = chainView({ signers: [
      otherSigner(), signer({ address: THIRD_ADDRESS, credentialKind: 'wallet' }), meSigner(),
    ] });
    renderPanel();
    const table = await screen.findByRole('table', { name: 'On-chain signers' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent(`${ME_EMAIL} (you)`);
    expect(rows[1]).toHaveTextContent(OTHER_EMAIL);
    expect(rows[2]).toHaveTextContent('Unknown member');
    expect(rows[2]).toHaveTextContent('External wallet');
    expect(rows[0]).toHaveTextContent('Google sign-in');
    expect(within(table).getAllByRole('button', { name: 'Copy address' })).toHaveLength(3);
    expect(table.textContent).toContain(GOOGLE_ADDRESS);
  });

  it('a credential removed from its account stays listed with a mark and can have its removal proposed', async () => {
    view = chainView({ signers: [meSigner(), otherSigner({ credentialRevoked: true })] });
    renderPanel();
    const table = await screen.findByRole('table', { name: 'On-chain signers' });
    expect(within(table).getByText('Credential removed')).toBeInTheDocument();
    expect(within(table).getByRole('button', { name: /^Propose removing other@x\.co 0x2222…2222$/ })).toBeInTheDocument();
  });

  it('the only address on the list cannot be removed: no Remove button, and a note says why', async () => {
    renderPanel();
    await screen.findByRole('table', { name: 'On-chain signers' });
    expect(screen.queryByRole('button', { name: /^Propose removing/ })).toBeNull();
    expect(screen.getByText('The only address on the list cannot be removed. Add another signer first.')).toBeInTheDocument();
  });

  it('proposing a removal: the box under the table says what happens, and one confirmation proposes exactly that address', async () => {
    view = twoSignerView();
    renderPanel();
    const trigger = await screen.findByRole('button', { name: `Propose removing ${OTHER_EMAIL} 0x2222…2222` });
    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const box = screen.getByRole('group', { name: `Sign with ${GOOGLE_LABEL}?` });
    expect(box.textContent).toContain(`Proposal: remove 0x2222…2222 (${OTHER_EMAIL}) from the signer list.`);
    expect(box.textContent).toContain('72-hour waiting period');
    expect(box.textContent).toContain(`${OTHER_EMAIL} can veto it`);
    expect(screen.getByRole('table', { name: 'On-chain signers' }).contains(box)).toBe(false);
    await userEvent.click(within(box).getByRole('button', { name: 'Sign and propose' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'proposeRemoveSigner', address: OTHER_ADDRESS } }));
    expect(await screen.findByText('Proposed.')).toBeInTheDocument();
  });

  it('an address that already has an open removal proposal has no second Remove button', async () => {
    view = twoSignerView({ proposals: [removeAddr(OTHER_ADDRESS)] });
    renderPanel();
    await screen.findByRole('table', { name: 'On-chain signers' });
    expect(screen.queryByRole('button', { name: `Propose removing ${OTHER_EMAIL} 0x2222…2222` })).toBeNull();
  });

  it('a viewer with no address on the list sees the list but no way to change it', async () => {
    view = chainView({ signers: [otherSigner()], addCandidates: [candidate({ address: GOOGLE_ADDRESS, memberAccountId: 'a-me', memberEmail: ME_EMAIL })] });
    renderPanel();
    await screen.findByRole('table', { name: 'On-chain signers' });
    expect(screen.queryByRole('button', { name: /^Propose removing/ })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Add a signer' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change approvals needed' })).toBeNull();
  });

  it('shows the approvals needed, and the note about fewer members', async () => {
    view = chainView({ adminThreshold: 3, anchorThreshold: 2 });
    renderPanel();
    await screen.findByRole('heading', { name: 'Approvals needed' });
    expect(screen.getByText('Approvals to change the signer list or thresholds').nextElementSibling).toHaveTextContent('3');
    expect(screen.getByText('Approvals to anchor a period').nextElementSibling).toHaveTextContent('2');
    expect(screen.getByText('Fewer are needed while fewer members are on the list.')).toBeInTheDocument();
  });

  it('says when the chain holds anchors this app has not recorded', async () => {
    view = chainView({ unrecordedAnchors: true });
    renderPanel();
    expect(await screen.findByText('The chain holds anchors this app has not recorded yet. The anchor history may be incomplete.')).toBeInTheDocument();
  });
});

describe('proposals', () => {
  it('an empty list says so', async () => {
    renderPanel();
    expect(await screen.findByText('No open proposals.')).toBeInTheDocument();
  });

  it('shows the action, who proposed it, who approved, how many are still missing and when it expires', async () => {
    view = twoSignerView({ proposals: [proposal({
      id: '7', action: { kind: 'addSigner', address: OTHER_WALLET_ADDRESS, memberAccountId: OTHER_ACCOUNT, memberEmail: OTHER_EMAIL },
      votesHave: 1, votesNeeded: 2, expiresAt: inDays(3),
    })] });
    renderPanel();
    const row = (await screen.findAllByRole('listitem')).find((li) => li.id === 'proposal-7')!;
    expect(row).toHaveTextContent(`Add ${OTHER_EMAIL} · 0xbbbb…bbbb`);
    expect(row).toHaveTextContent('Awaiting approval');
    expect(row).toHaveTextContent(`Proposed by ${OTHER_EMAIL} · 1 of 2 approvals · Expires`);
    expect(row.textContent).toMatch(TIME);
    expect(row).toHaveTextContent('(in 3 days)');
    expect(row).toHaveTextContent(`Approved by ${OTHER_EMAIL}`);
    expect(row.querySelector('time')).not.toBeNull();
  });

  it('titles every kind of action', async () => {
    view = twoSignerView({ adminThreshold: 2, anchorThreshold: 2, proposals: [
      proposal({ id: '1', action: { kind: 'removeSigner', address: GOOGLE_ADDRESS }, proposer: { address: OTHER_ADDRESS, memberAccountId: null, memberEmail: null }, approvals: [] }),
      proposal({ id: '2', action: { kind: 'removeSigner', address: OTHER_ADDRESS } }),
      proposal({ id: '3', action: { kind: 'setThresholds', admin: 3, anchor: 1 } }),
      proposal({ id: '4', action: { kind: 'addSigner', address: THIRD_ADDRESS, memberAccountId: null, memberEmail: null } }),
      proposal({ id: '5', action: { kind: 'anchor', manifestHash: 'ab'.repeat(32), merkleRoot: 'cd'.repeat(32), periodId: '2026-06', baseSeq: 1, supersedesSeq: 0, snapshotId: 's1' } }),
    ] });
    renderPanel();
    await screen.findByRole('list', { name: 'Open proposals' });
    const text = (id: string) => document.getElementById(`proposal-${id}`)!.textContent;
    expect(text('1')).toContain(`Remove 0x1111…1111 (${ME_EMAIL}) (you)`);
    expect(text('2')).toContain(`Remove 0x2222…2222 (${OTHER_EMAIL})`);
    expect(text('3')).toContain('Change approvals needed: list changes 2 → 3, anchoring 2 → 1');
    expect(text('4')).toContain('Add unknown member · 0x3333…3333');
    expect(text('5')).toContain('Anchor 2026-06');
    expect(text('5')).toContain('ab'.repeat(32));
    expect(text('5')).toContain(`Prepared by${OTHER_EMAIL}`);
  });

  it('an approval that no longer counts says so', async () => {
    view = twoSignerView({ proposals: [proposal({ id: '1', action: { kind: 'setThresholds', admin: 3, anchor: 1 },
      approvals: [{ address: OTHER_ADDRESS, counted: false, memberAccountId: OTHER_ACCOUNT, memberEmail: OTHER_EMAIL }] })] });
    renderPanel();
    expect(await screen.findByText(`Approved by ${OTHER_EMAIL} (no longer counts)`)).toBeInTheDocument();
  });

  describe('the buttons are exactly the flags the server set', () => {
    const base = { id: '9', action: { kind: 'setThresholds', admin: 3, anchor: 1 } as const };
    it.each([
      ['iCanApprove', 'Approve'], ['iCanVeto', 'Veto'], ['iCanWithdraw', 'Withdraw'], ['iCanExecute', 'Apply'], ['iCanPrune', 'Clear'],
    ] as const)('%s alone shows only %s', async (flag, verb) => {
      view = twoSignerView({ proposals: [proposal({ ...base, [flag]: true })] });
      renderPanel();
      await screen.findByRole('list', { name: 'Open proposals' });
      const names = within(document.getElementById('proposal-9')!).queryAllByRole('button').map((b) => b.textContent);
      expect(names).toEqual([verb]);
      expect(screen.getByRole('button', { name: new RegExp(`^${verb} proposal: Change approvals needed`) })).not.toHaveAttribute('aria-disabled', 'true');
    });
    it('no flag, no buttons', async () => {
      view = twoSignerView({ proposals: [proposal(base)] });
      renderPanel();
      await screen.findByRole('list', { name: 'Open proposals' });
      expect(within(document.getElementById('proposal-9')!).queryAllByRole('button')).toHaveLength(0);
    });
  });

  it('each button asks for a confirmation that names the credential and sends the matching intent for that proposal', async () => {
    const cases = [
      ['iCanApprove', 'Approve', 'Sign and approve', 'approve'],
      ['iCanVeto', 'Veto', 'Sign and veto', 'veto'],
      ['iCanWithdraw', 'Withdraw', 'Sign and withdraw', 'withdraw'],
      ['iCanExecute', 'Apply', 'Sign and apply', 'executeMatured'],
      ['iCanPrune', 'Clear', 'Sign and clear', 'prune'],
    ] as const;
    for (const [flag, verb, confirm, kind] of cases) {
      prepare.mockClear();
      view = twoSignerView({ proposals: [proposal({ id: '12', action: { kind: 'setThresholds', admin: 3, anchor: 1 }, [flag]: true })] });
      const { unmount } = renderPanel();
      await userEvent.click(await screen.findByRole('button', { name: new RegExp(`^${verb} proposal:`) }));
      const box = screen.getByRole('group', { name: `Sign with ${GOOGLE_LABEL}?` });
      await userEvent.click(within(box).getByRole('button', { name: confirm }));
      await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind, proposalId: '12' } }));
      expect(prepare).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  it('a delayed removal explains the waiting period to the others and, to the person being removed, how to stop it', async () => {
    const delayEndsAt = inDays(2);
    view = twoSignerView({ proposals: [proposal({ id: '3', action: { kind: 'removeSigner', address: GOOGLE_ADDRESS }, delayEndsAt, iCanVeto: true })] });
    const a = renderPanel();
    const row = await screen.findByRole('listitem');
    expect(row).toHaveTextContent('Waiting period');
    expect(row.textContent).toContain('This would remove your address from the signer list after');
    expect(row.textContent).toContain('Only you can stop it: veto it if you did not expect this.');
    expect(row.querySelector('.st-blocked')).not.toBeNull();
    a.unmount();

    view = twoSignerView({ proposals: [proposal({ id: '3', action: { kind: 'removeSigner', address: OTHER_ADDRESS }, delayEndsAt })] });
    renderPanel();
    const row2 = await screen.findByRole('listitem');
    expect(row2.textContent).toContain('Only one other member could decide this, so it takes effect after a 72-hour waiting period, on');
    expect(row2.textContent).toMatch(TIME);
    expect(row2.textContent).toContain('the member being removed can veto it.');
  });

  it('once the waiting period is over the row says Ready to apply, and what the person being removed can still do', async () => {
    const delayEndsAt = new Date(Date.now() - 3600_000).toISOString();
    view = twoSignerView({ proposals: [proposal({ id: '3', action: { kind: 'removeSigner', address: GOOGLE_ADDRESS }, delayEndsAt, iCanVeto: true, iCanExecute: true })] });
    renderPanel();
    const row = await screen.findByRole('listitem');
    expect(row).toHaveTextContent('Ready to apply');
    expect(row.textContent).toContain('The waiting period is over. Your address will be removed when any signer applies it. You can still veto it until then.');
  });

  it('you cannot approve a proposal to remove your own address, and the row says so', async () => {
    view = twoSignerView({ proposals: [proposal({ id: '3', action: { kind: 'removeSigner', address: GOOGLE_ADDRESS }, iCanApprove: false })] });
    renderPanel();
    expect(await screen.findByText('You cannot approve a proposal to remove your own address.')).toBeInTheDocument();
  });

  it.each([
    ['expired', 'Expired', 'This proposal expired before it had enough approvals.'],
    ['seqMoved', 'Out of date', 'Another anchor was recorded first, so this one can no longer be applied.'],
    ['superseded', 'Superseded', 'A newer snapshot of this period was frozen after this was submitted. It can no longer be approved.'],
  ] as const)('a %s proposal shows the %s badge and its explanation instead of the waiting period', async (staleReason, badge, line) => {
    view = twoSignerView({ proposals: [proposal({
      id: '3', action: { kind: 'removeSigner', address: OTHER_ADDRESS }, delayEndsAt: inDays(1), staleReason,
    })] });
    renderPanel();
    const row = await screen.findByRole('listitem');
    expect(row).toHaveTextContent(badge);
    expect(row.textContent).toContain(line);
    expect(row.textContent).not.toContain('72-hour waiting period');
  });

  it('a superseded anchor proposal: the proposer may withdraw it, and says so', async () => {
    view = twoSignerView({ proposals: [proposal({
      id: '3', staleReason: 'superseded', iCanWithdraw: true,
      proposer: { address: GOOGLE_ADDRESS, memberAccountId: 'a-me', memberEmail: ME_EMAIL },
      action: { kind: 'anchor', manifestHash: 'ab'.repeat(32), merkleRoot: 'cd'.repeat(32), periodId: '2026-06', baseSeq: 1, supersedesSeq: 0, snapshotId: null },
    })] });
    renderPanel();
    const row = await screen.findByRole('listitem');
    expect(row.textContent).toContain('Withdraw it, then submit the new snapshot.');
    expect(within(row).getByRole('button', { name: /^Withdraw proposal:/ })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('a superseded anchor proposal: Approve is shown to another signer, disabled, and described by the reason', async () => {
    view = twoSignerView({ proposals: [proposal({
      id: '3', staleReason: 'superseded', iCanApprove: false,
      action: { kind: 'anchor', manifestHash: 'ab'.repeat(32), merkleRoot: 'cd'.repeat(32), periodId: '2026-06', baseSeq: 1, supersedesSeq: 0, snapshotId: null },
    })] });
    renderPanel();
    const approve = await screen.findByRole('button', { name: /^Approve proposal: Anchor 2026-06/ });
    expect(approve).toHaveAttribute('aria-disabled', 'true');
    const described = document.getElementById(approve.getAttribute('aria-describedby')!)!;
    expect(described.textContent).toContain('A newer snapshot of this period was frozen');
    await userEvent.click(approve);
    expect(screen.queryByRole('group')).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe('the credential used for signing is not on the list', () => {
  const twoCreds: Partial<StubSigningProps> = { available: [GOOGLE_CRED, WALLET_CRED], selected: WALLET_CRED.address };

  it('every chain button is aria-disabled and described by the notice; clicking opens nothing', async () => {
    view = twoSignerView({ addCandidates: [candidate({ address: WALLET_CRED.address, memberAccountId: 'a-me', memberEmail: ME_EMAIL, credentialKind: 'wallet' })],
      proposals: [proposal({ id: '3', action: { kind: 'setThresholds', admin: 3, anchor: 1 }, iCanApprove: true })] });
    renderPanel(twoCreds);
    const notice = await screen.findByText(new RegExp(`You sign with ${WALLET_LABEL}, which is not on this company's signer list\\. On-chain actions are off until it is added\\. Sign-offs are not affected\\.`));
    const box = notice.closest('#signers-blocked')!;
    expect(box).not.toBeNull();
    const buttons = [
      screen.getByRole('button', { name: `Propose removing ${OTHER_EMAIL} 0x2222…2222` }),
      screen.getByRole('button', { name: /^Approve proposal:/ }),
      screen.getByRole('button', { name: 'Change approvals needed' }),
      screen.getByRole('button', { name: 'Propose adding' }),
    ];
    for (const b of buttons.slice(0, 2).concat(buttons[3]!)) {
      expect(b).toHaveAttribute('aria-disabled', 'true');
      expect(b).toHaveAttribute('aria-describedby', expect.stringContaining('signers-blocked'));
      await userEvent.click(b);
    }
    expect(screen.queryByRole('group')).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('Switch to your listed credential selects it and pre-fills Add a signer with the credential you came from', async () => {
    view = twoSignerView({ addCandidates: [candidate({ address: WALLET_CRED.address, memberAccountId: 'a-me', memberEmail: ME_EMAIL, credentialKind: 'wallet' })] });
    renderPanel(twoCreds);
    expect(await screen.findByText(`Your ${GOOGLE_LABEL} is on the list. Switch to it, then propose adding ${WALLET_LABEL} below.`)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: `Switch to ${GOOGLE_LABEL}` }));
    await waitFor(() => expect(screen.queryByText(/which is not on this company's signer list/)).toBeNull());
    const select = screen.getByRole('combobox', { name: 'Credential' });
    expect(select).toHaveValue(WALLET_CRED.address);
    expect(select).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Propose adding' })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('a viewer with nothing on the list is told how to get added, with the address to send', async () => {
    view = chainView({ signers: [otherSigner()], addCandidates: [candidate({ address: GOOGLE_ADDRESS, memberAccountId: 'a-me', memberEmail: ME_EMAIL })] });
    renderPanel();
    expect(await screen.findByText(`Ask another signer to propose adding it. They will find it under Add a signer as ${ME_EMAIL} — ${GOOGLE_LABEL}.`)).toBeInTheDocument();
    expect(within(document.getElementById('signers-blocked')!).getByRole('button', { name: 'Copy address' })).toBeInTheDocument();
  });

  it('when a proposal to add it is already open, the notice says so', async () => {
    view = chainView({ signers: [otherSigner()], proposals: [proposal({ id: '2', action: { kind: 'addSigner', address: GOOGLE_ADDRESS, memberAccountId: 'a-me', memberEmail: ME_EMAIL } })] });
    renderPanel();
    expect(await screen.findByText('A proposal to add it is open. It is added once enough signers approve.')).toBeInTheDocument();
  });

  it('otherwise it still says to ask another signer', async () => {
    view = chainView({ signers: [otherSigner()] });
    renderPanel();
    expect(await screen.findByText('Ask another signer to propose adding it.')).toBeInTheDocument();
  });

  it('a row whose button is blocked says why', async () => {
    view = twoSignerView({ proposals: [proposal({ id: '3', action: { kind: 'setThresholds', admin: 3, anchor: 1 }, iCanApprove: true })] });
    renderPanel(twoCreds);
    expect(await screen.findByText('Your signing credential is not on the list — see the note above.')).toBeInTheDocument();
  });

  it('is not shown when the selected credential is on the list', async () => {
    renderPanel();
    await screen.findByRole('table', { name: 'On-chain signers' });
    expect(document.getElementById('signers-blocked')).toBeNull();
  });

  it('the selected credential decides, not the other credentials of the account: a viewer whose OTHER credential is listed is still blocked', async () => {
    view = twoSignerView({ proposals: [proposal({ id: '3', action: { kind: 'setThresholds', admin: 3, anchor: 1 }, iCanApprove: true })] });
    renderPanel(twoCreds);
    expect(await screen.findByRole('button', { name: /^Approve proposal:/ })).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('propose forms', () => {
  it('Add a signer lists what the server sends, in its order, and proposes the chosen credential after a confirmation', async () => {
    view = chainView({ addCandidates: [
      candidate({ address: OTHER_ADDRESS, memberEmail: 'ann@x.co' }),
      candidate({ address: OTHER_WALLET_ADDRESS, memberEmail: 'ann@x.co', credentialKind: 'wallet' }),
    ] });
    renderPanel();
    const select = await screen.findByRole('combobox', { name: 'Credential' });
    const options = within(select).getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['Choose a credential…', 'ann@x.co — Google sign-in · 0x2222…2222', 'ann@x.co — External wallet · 0xbbbb…bbbb']);
    const propose = screen.getByRole('button', { name: 'Propose adding' });
    expect(propose).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(propose);
    expect(screen.queryByRole('group')).toBeNull();
    await userEvent.selectOptions(select, OTHER_WALLET_ADDRESS);
    await userEvent.click(propose);
    const box = screen.getByRole('group', { name: `Sign with ${GOOGLE_LABEL}?` });
    expect(box.textContent).toContain("Proposal: add ann@x.co's External wallet · 0xbbbb…bbbb to the signer list.");
    await userEvent.click(within(box).getByRole('button', { name: 'Sign and propose' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'proposeAddSigner', credentialAddress: OTHER_WALLET_ADDRESS } }));
  });

  it('with nothing to add there is no select, only the note', async () => {
    renderPanel();
    expect(await screen.findByText('No credentials to add. A colleague must be a member and sign in once before their credential can be added.')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('Change approvals needed: prefilled, unchanged or out-of-range values cannot be proposed, a valid change shows old and new', async () => {
    view = chainView({ adminThreshold: 2, anchorThreshold: 1 });
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Change approvals needed' }));
    const admin = screen.getByLabelText('Approvals to change the signer list or thresholds (2–32)');
    const anchor = screen.getByLabelText('Approvals to anchor a period (1–32)');
    expect(admin).toHaveValue(2);
    expect(anchor).toHaveValue(1);
    const propose = screen.getByRole('button', { name: 'Propose' });
    expect(propose).toHaveAttribute('aria-disabled', 'true'); // unchanged
    await userEvent.clear(admin); await userEvent.type(admin, '1');
    expect(screen.getByText('Use whole numbers: 2 to 32 for list changes, 1 to 32 for anchoring.')).toBeInTheDocument();
    expect(propose).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(propose);
    expect(screen.queryByRole('group')).toBeNull();
    await userEvent.clear(admin); await userEvent.type(admin, '3');
    await userEvent.clear(anchor); await userEvent.type(anchor, '2');
    expect(screen.queryByText(/Use whole numbers/)).toBeNull();
    await userEvent.click(propose);
    const box = screen.getByRole('group', { name: `Sign with ${GOOGLE_LABEL}?` });
    expect(box.textContent).toContain('Proposal: change approvals needed — list changes 2 → 3, anchoring 1 → 2.');
    await userEvent.click(within(box).getByRole('button', { name: 'Sign and propose' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('e1', { sender: GOOGLE_CRED.address, intent: { kind: 'proposeSetThresholds', admin: 3, anchor: 2 } }));
  });

  it.each(['2.5', '33', '0', ''])('a threshold of "%s" is not proposable', async (typed) => {
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Change approvals needed' }));
    const anchor = screen.getByLabelText('Approvals to anchor a period (1–32)');
    await userEvent.clear(anchor);
    if (typed) await userEvent.type(anchor, typed);
    await userEvent.click(screen.getByRole('button', { name: 'Propose' }));
    expect(screen.queryByRole('group')).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe('outcomes', () => {
  async function openApprove() {
    view = twoSignerView({ proposals: [proposal({ id: '3', action: { kind: 'setThresholds', admin: 3, anchor: 1 }, iCanApprove: true })] });
    const r = renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: /^Approve proposal:/ }));
    return r;
  }

  it('a cancelled signature sends nothing and shows a readable message under the row', async () => {
    const r = await openApprove();
    void r;
    signBytes.mockRejectedValueOnce(new Error('User rejected the request'));
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    const row = document.getElementById('proposal-3')!;
    expect(await within(row).findByRole('alert')).toHaveTextContent('Signing was cancelled. Nothing was submitted.');
    expect(execute).not.toHaveBeenCalled();
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('a chain abort shows the server message', async () => {
    await openApprove();
    execute.mockRejectedValueOnce(new ApiClientError('CHAIN_TX_ABORTED', 'the transaction was aborted on chain: EVotesNotMet', 409));
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('the transaction was aborted on chain: EVotesNotMet');
  });

  it('INTENT_STATE_MISMATCH shows the server message as it is, and the latest state is read', async () => {
    await openApprove();
    prepare.mockRejectedValueOnce(new ApiClientError('INTENT_STATE_MISMATCH', 'you already have 3 open proposals; withdraw one first', 409));
    const reads = getView.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('you already have 3 open proposals; withdraw one first');
    await waitFor(() => expect(getView.mock.calls.length).toBeGreaterThan(reads));
  });

  it('two approvers at once: when the proposal is gone after the refetch, it is worded as success, not an error', async () => {
    await openApprove();
    prepare.mockImplementationOnce(async () => { view = twoSignerView(); throw new ApiClientError('INTENT_STATE_MISMATCH', 'proposal 3 is not open', 409); });
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByText('Already approved by someone else.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('the same holds for an anchor proposal approved from here', async () => {
    const anchorP = proposal({ id: '3', iCanApprove: true,
      action: { kind: 'anchor', manifestHash: 'ab'.repeat(32), merkleRoot: 'cd'.repeat(32), periodId: '2026-06', baseSeq: 1, supersedesSeq: 0, snapshotId: 's1' } });
    view = twoSignerView({ proposals: [anchorP] });
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: /^Approve proposal: Anchor 2026-06/ }));
    execute.mockImplementationOnce(async () => { view = twoSignerView(); throw new ApiClientError('CHAIN_TX_ABORTED', 'the transaction was aborted on chain: EProposalNotFound', 409); });
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByText('Already approved by someone else.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a mismatch while the proposal is still there stays an error', async () => {
    await openApprove();
    prepare.mockRejectedValueOnce(new ApiClientError('INTENT_STATE_MISMATCH', 'something else changed', 409));
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('something else changed');
    expect(screen.queryByText('Already approved by someone else.')).toBeNull();
  });

  it('success says what was done', async () => {
    await openApprove();
    view = twoSignerView();
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByText('Approved.')).toBeInTheDocument();
    expect(document.getElementById('proposal-3')).toBeNull();
  });

  it('HTTP 202: shows that the chain has not confirmed, holds every chain button, and Check again reads the chain', async () => {
    await openApprove();
    execute.mockResolvedValueOnce({ status: 'SUBMITTED' });
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByText('Submitted. The chain has not confirmed it yet.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: /^Approve proposal:/ })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: `Propose removing ${OTHER_EMAIL} 0x2222…2222` })).toHaveAttribute('aria-disabled', 'true');
    const reads = getView.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(getView.mock.calls.length).toBeGreaterThan(reads));
  });

  it('HTTP 202: after 60 seconds without a change the line warns about duplicates and the buttons come back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    view = twoSignerView({ proposals: [proposal({ id: '3', action: { kind: 'setThresholds', admin: 3, anchor: 1 }, iCanApprove: true })] });
    renderPanel();
    await user.click(await screen.findByRole('button', { name: /^Approve proposal:/ }));
    execute.mockResolvedValueOnce({ status: 'SUBMITTED' });
    await user.click(screen.getByRole('button', { name: 'Sign and approve' }));
    await screen.findByText('Submitted. The chain has not confirmed it yet.');
    expect(screen.getByRole('button', { name: /^Approve proposal:/ })).toHaveAttribute('aria-disabled', 'true');
    await act(async () => { vi.advanceTimersByTime(59_000); });
    expect(screen.getByRole('button', { name: /^Approve proposal:/ })).toHaveAttribute('aria-disabled', 'true');
    await act(async () => { vi.advanceTimersByTime(2_000); });
    expect(screen.getByText('Still not confirmed. Check again before retrying; submitting twice can create two proposals.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Approve proposal:/ })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('HTTP 202: the hold ends as soon as a fresh view shows the change', async () => {
    await openApprove();
    execute.mockResolvedValueOnce({ status: 'SUBMITTED' });
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    await screen.findByText('Submitted. The chain has not confirmed it yet.');
    view = twoSignerView({ proposals: [proposal({ id: '3', action: { kind: 'setThresholds', admin: 3, anchor: 1 }, iCanApprove: false, votesHave: 2 })] });
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.queryByText('Submitted. The chain has not confirmed it yet.')).toBeNull());
  });

  it('while signing, the confirm button is aria-disabled (not disabled), keeps focus and says Signing…; other chain buttons are held', async () => {
    view = twoSignerView({ proposals: [proposal({ id: '3', action: { kind: 'setThresholds', admin: 3, anchor: 1 }, iCanApprove: true })] });
    renderPanel();
    let release!: (v: { signature: string }) => void;
    signBytes.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    await userEvent.click(await screen.findByRole('button', { name: /^Approve proposal:/ }));
    const confirm = screen.getByRole('button', { name: 'Sign and approve' });
    confirm.focus();
    await userEvent.click(confirm);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Signing…' })).toBeInTheDocument());
    const busy = screen.getByRole('button', { name: 'Signing…' });
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    expect(busy).not.toBeDisabled();
    expect(busy).toHaveFocus();
    expect(within(screen.getByRole('group')).getByRole('status')).toHaveTextContent('Signing…');
    expect(screen.getByRole('button', { name: `Propose removing ${OTHER_EMAIL} 0x2222…2222` })).toHaveAttribute('aria-disabled', 'true');
    await act(async () => { release({ signature: 'S' }); });
    await waitFor(() => expect(screen.queryByRole('group')).toBeNull());
  });
});
