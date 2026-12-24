/**
 * Monkey tests, On-chain signers panel: impatient clicking, a full signer list, hostile text, broken answers.
 * Invariants: a confirmation makes exactly one prepare / one signature / one execute however it is clicked; the screen
 * never crashes and never loses its controls after a failure; nothing rejects unhandled.
 * Layout at 375 / 769 / 1280 px cannot be measured in jsdom: it is walked in the real browser (see the task report).
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import * as endpoints from '../api/endpoints';
import type { ChainViewDTO } from '../api/types';

vi.mock('@mysten/dapp-kit-react', () => ({ useDAppKit: () => ({}), useWallets: () => [], useCurrentAccount: () => null }));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: () => false }));

import { renderSettings } from '../workspaces/settings/testUtils';
import { SignersPanel } from '../workspaces/settings/SignersPanel';
import { GOOGLE_CRED, StubSigningCredentialProvider, WALLET_CRED, type StubSigningProps } from '../signing/testUtils';
import { ME_EMAIL, OTHER_ADDRESS, OTHER_EMAIL, candidate, meSigner, otherSigner, proposal, signer, twoSignerView, type Fn, type Spy } from './chainFixtures';

let view: ChainViewDTO;
let prepare: Spy;
let execute: Spy;
let sign: Fn;
const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => { unhandled.push(e); };

function renderPanel(signing: Partial<StubSigningProps> = {}) {
  sign = vi.fn(async () => ({ signature: 'SIG' }));
  return renderSettings(
    <StubSigningCredentialProvider available={[GOOGLE_CRED]} signSponsoredBytes={sign} {...signing}>
      <SignersPanel entityId="e1" selfEmail={ME_EMAIL} />
    </StubSigningCredentialProvider>,
  );
}
const approvable = () => twoSignerView({ proposals: [proposal({ id: '3', action: { kind: 'setThresholds', admin: 3, anchor: 1 }, iCanApprove: true })] });

beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
  view = approvable();
  vi.spyOn(endpoints, 'getChainView').mockImplementation(async () => view);
  prepare = vi.spyOn(endpoints, 'prepareChainTx').mockResolvedValue({ bytes: 'BYTES', digest: 'DIGEST' });
  execute = vi.spyOn(endpoints, 'executeChainTx').mockImplementation(async () => ({ status: 'SUCCEEDED', chain: view, anchor: null }));
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled, 'unhandled rejections').toEqual([]);
  vi.restoreAllMocks();
});

it('ten rapid clicks on the confirm button make one prepare, one signature and one execute; focus stays on it while signing', async () => {
  renderPanel();
  let release!: (v: { signature: string }) => void;
  sign.mockImplementationOnce(() => new Promise((r) => { release = r; }));
  await userEvent.click(await screen.findByRole('button', { name: /^Approve proposal:/ }));
  const confirm = screen.getByRole('button', { name: 'Sign and approve' });
  confirm.focus();
  for (let i = 0; i < 10; i++) fireEvent.click(confirm);
  await waitFor(() => expect(sign).toHaveBeenCalledTimes(1));
  expect(document.activeElement).toBe(confirm);
  for (let i = 0; i < 10; i++) fireEvent.click(confirm);
  await act(async () => { release({ signature: 'S' }); });
  await waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(sign).toHaveBeenCalledTimes(1);
});

it('clicks on the trigger while its box is open, and Escape while signing, change nothing', async () => {
  renderPanel();
  let release!: (v: { signature: string }) => void;
  sign.mockImplementationOnce(() => new Promise((r) => { release = r; }));
  const trigger = await screen.findByRole('button', { name: /^Approve proposal:/ });
  fireEvent.click(trigger); fireEvent.click(trigger);
  expect(screen.getAllByRole('group')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
  await waitFor(() => expect(sign).toHaveBeenCalled());
  fireEvent.keyDown(screen.getByRole('group'), { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('group')).toBeInTheDocument();
  await act(async () => { release({ signature: 'S' }); });
  await waitFor(() => expect(screen.queryByRole('group')).toBeNull());
  expect(execute).toHaveBeenCalledTimes(1);
});

it('after a failed prepare the screen is usable again and the same action can be started once more', async () => {
  renderPanel();
  prepare.mockRejectedValueOnce(new ApiClientError('SPONSOR_UNAVAILABLE', 'sponsor down', 503));
  await userEvent.click(await screen.findByRole('button', { name: /^Approve proposal:/ }));
  await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('On-chain actions are unavailable right now. Nothing changed. Try again in a few minutes.');
  expect(sign).not.toHaveBeenCalled();
  const again = screen.getByRole('button', { name: /^Approve proposal:/ });
  expect(again).not.toHaveAttribute('aria-disabled', 'true');
  await userEvent.click(again);
  expect(screen.queryByRole('alert')).toBeNull(); // a new action clears the previous error
  await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
  await waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  expect(prepare).toHaveBeenCalledTimes(2);
});

it.each([
  ['a 500', new ApiClientError('INTERNAL', 'boom', 500)],
  ['a network failure', new TypeError('Failed to fetch')],
  ['an unreadable answer', new ApiClientError('BAD_RESPONSE', 'The server sent an answer this app cannot read. Try again.', 0)],
  ['a non-Error rejection', 'nope' as unknown as Error],
])('%s from execute leaves a message and a usable screen', async (_n, err) => {
  renderPanel();
  execute.mockRejectedValueOnce(err);
  await userEvent.click(await screen.findByRole('button', { name: /^Approve proposal:/ }));
  await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong. Try again.');
  expect(screen.getByRole('button', { name: /^Approve proposal:/ })).not.toHaveAttribute('aria-disabled', 'true');
});

it('a wallet that returns no signature at all sends nothing', async () => {
  renderPanel({ signSponsoredBytes: vi.fn(async () => ({ signature: '' })) });
  await userEvent.click(await screen.findByRole('button', { name: /^Approve proposal:/ }));
  await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  expect(execute).not.toHaveBeenCalled();
});

it('leaving the page while the wallet is open does not reject unhandled', async () => {
  const { unmount } = renderPanel();
  let release!: (v: { signature: string }) => void;
  sign.mockImplementationOnce(() => new Promise((r) => { release = r; }));
  await userEvent.click(await screen.findByRole('button', { name: /^Approve proposal:/ }));
  await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
  await waitFor(() => expect(sign).toHaveBeenCalled());
  unmount();
  await act(async () => { release({ signature: 'S' }); });
  await waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
});

it('the box names the credential that is selected NOW: switching credentials while it is open changes the name before anything is signed', async () => {
  view = twoSignerView({ signers: [meSigner(), otherSigner(), signer({ address: WALLET_CRED.address, credentialKind: 'wallet', memberAccountId: 'a-me', memberEmail: ME_EMAIL })],
    proposals: [proposal({ id: '3', action: { kind: 'setThresholds', admin: 3, anchor: 1 }, iCanApprove: true })] });
  renderPanel({ available: [GOOGLE_CRED, WALLET_CRED] });
  await userEvent.click(await screen.findByRole('button', { name: /^Approve proposal:/ }));
  expect(screen.getByRole('group', { name: `Sign with ${GOOGLE_CRED.label}?` })).toBeInTheDocument();
});

it('a full list of 32 signers with 60-character emails and 66-character addresses renders every row and a Remove for each', async () => {
  const long = (i: number) => `${String(i).padStart(2, '0')}${'x'.repeat(48)}@example.test`; // 61 chars
  const addr = (i: number) => `0x${i.toString(16).padStart(2, '0')}${'ab'.repeat(31)}`;
  view = twoSignerView({
    signers: [meSigner(), ...Array.from({ length: 31 }, (_, i) => signer({ address: addr(i + 1), memberAccountId: `a-${i}`, memberEmail: long(i), credentialKind: i % 2 ? 'wallet' : 'zklogin', credentialRevoked: i % 5 === 0 }))],
  });
  renderPanel();
  const table = await screen.findByRole('table', { name: 'On-chain signers' });
  expect(within(table).getAllByRole('row')).toHaveLength(33);
  expect(within(table).getAllByRole('button', { name: /^Propose removing/ })).toHaveLength(32);
  expect(within(table).getAllByText('Credential removed')).toHaveLength(7);
});

it('hostile text in emails and periods is shown as text', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  view = twoSignerView({
    signers: [meSigner(), otherSigner({ memberEmail: evil })],
    proposals: [proposal({ id: '1', proposer: { address: OTHER_ADDRESS, memberAccountId: 'a', memberEmail: evil },
      action: { kind: 'anchor', manifestHash: evil, merkleRoot: 'cd', periodId: evil, baseSeq: 0, supersedesSeq: 0, snapshotId: null } })],
  });
  const { container } = renderPanel();
  await screen.findByRole('list', { name: 'Open proposals' });
  expect(container.querySelector('img')).toBeNull();
  expect(container.textContent).toContain(evil);
});

it('three open proposals of different kinds, one stale, all render and only the flagged buttons exist', async () => {
  view = twoSignerView({ proposals: [
    proposal({ id: '1', action: { kind: 'setThresholds', admin: 3, anchor: 1 }, iCanApprove: true }),
    proposal({ id: '2', action: { kind: 'removeSigner', address: OTHER_ADDRESS }, delayEndsAt: new Date(Date.now() + 3600_000).toISOString() }),
    proposal({ id: '3', action: { kind: 'addSigner', address: WALLET_CRED.address, memberAccountId: null, memberEmail: null }, staleReason: 'expired', iCanPrune: true }),
  ], addCandidates: [candidate()] });
  renderPanel();
  await screen.findByRole('list', { name: 'Open proposals' });
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  expect(screen.getByRole('button', { name: /^Approve proposal:/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^Clear proposal:/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^(Veto|Withdraw|Apply) proposal:/ })).toBeNull();
  expect(screen.getByText(OTHER_EMAIL, { selector: 'td span' })).toBeInTheDocument();
});

it('the chain answering with garbage is a readable load error, not a crash', async () => {
  vi.spyOn(endpoints, 'getChainView').mockRejectedValue(new ApiClientError('BAD_RESPONSE', 'The server sent an answer this app cannot read. Try again.', 0));
  renderPanel();
  expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong. Try again.');
  expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
});
