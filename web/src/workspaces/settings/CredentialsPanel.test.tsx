import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import * as endpoints from '../../api/endpoints';

const ENOKI = `0x${'1'.repeat(64)}`;
const EXT = `0x${'a'.repeat(64)}`;
const EXT_UPPER = `0x${'A'.repeat(64)}`;

let currentAccount: { address: string } | null = null;
type W = { name: string; isEnoki: boolean; icon?: string };
const GOOGLE: W = { name: 'Google', isEnoki: true };
const TWITCH: W = { name: 'Twitch', isEnoki: true };
const SLUSH: W = { name: 'Slush', isEnoki: false };
let currentWallet: W | null = null;
const signPersonalMessage = vi.fn();
const connectWallet = vi.fn();

// Fake dApp Kit store: only the registered-wallet list is fake; it is subscribable so late registration can be tested.
let registered: W[] = [];
const listeners = new Set<() => void>();
const setRegistered = (w: W[]) => { registered = w; listeners.forEach((l) => l()); };
vi.mock('@mysten/dapp-kit-react', async () => {
  const React = await import('react');
  return {
    useDAppKit: () => ({ signPersonalMessage, connectWallet, stores: { $wallets: { get: () => registered } } }),
    useWallets: () => React.useSyncExternalStore((cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => registered),
    useCurrentAccount: () => currentAccount,
    useCurrentWallet: () => currentWallet,
  };
});
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: (w: W) => w.isEnoki }));

import { renderSettings } from './testUtils';
import { CredentialsPanel } from './CredentialsPanel';

const me = {
  account: { id: 'a-me', email: 'me@x.co' },
  credentials: [
    { address: ENOKI, kind: 'zklogin' as const, addedAt: '2026-12-01T00:00:00.000Z' },
    { address: `0x${'3'.repeat(64)}`, kind: 'wallet' as const, addedAt: '2026-12-02T00:00:00.000Z' },
  ],
};

beforeEach(() => {
  currentAccount = { address: ENOKI };
  currentWallet = GOOGLE;
  setRegistered([GOOGLE, TWITCH, SLUSH]);
  connectWallet.mockReset();
  connectWallet.mockResolvedValue(undefined);
  signPersonalMessage.mockReset();
  signPersonalMessage.mockImplementation(async (args: { account?: { address: string } }) => ({ bytes: 'b', signature: `sig-by-${args.account?.address}` }));
});
afterEach(() => { vi.restoreAllMocks(); });

it('lists credentials by kind and explains which wallet signs approvals', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  renderSettings(<CredentialsPanel />);
  expect(await screen.findByText('Google sign-in')).toBeInTheDocument();
  expect(screen.getByText('External wallet')).toBeInTheDocument();
  // The address is split into a head and a tail span: the whole address element still reads as the full address.
  expect(screen.getByTitle(ENOKI).textContent).toBe(ENOKI);
  expect(screen.getByText('Approvals are signed with the wallet that is currently connected. An external wallet must be linked here before it can sign.')).toBeInTheDocument();
});

it('offers removal only for external wallets, and only after a confirm', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  const revoke = vi.spyOn(endpoints, 'revokeCredential').mockResolvedValue(undefined);
  renderSettings(<CredentialsPanel />);
  await screen.findByText('Google sign-in');
  expect(screen.getAllByRole('button', { name: /^Remove/ })).toHaveLength(1);
  await userEvent.click(screen.getByRole('button', { name: `Remove ${`0x${'3'.repeat(64)}`}` }));
  expect(revoke).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: `Confirm Remove ${`0x${'3'.repeat(64)}`}` }));
  await waitFor(() => expect(revoke).toHaveBeenCalledWith(`0x${'3'.repeat(64)}`));
});

it('does not offer to link while the connected account is the Google (Enoki) one', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  renderSettings(<CredentialsPanel />);
  await screen.findByText('Google sign-in');
  expect(screen.queryByRole('button', { name: 'Link this wallet' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add external wallet' })).toBeInTheDocument();
});

it('does not offer to link a connected wallet that is already listed, whatever the hex case', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue({ ...me, credentials: [...me.credentials, { address: EXT, kind: 'wallet', addedAt: 'x' }] });
  currentAccount = { address: EXT_UPPER };
  currentWallet = SLUSH;
  renderSettings(<CredentialsPanel />);
  await screen.findByText('Google sign-in');
  expect(screen.queryByRole('button', { name: 'Link this wallet' })).not.toBeInTheDocument();
});

it('links the newly connected wallet: challenge for ITS address, signed by ITS account, then posted', async () => {
  const getMe = vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  const challenge = vi.spyOn(endpoints, 'postCredentialChallenge').mockResolvedValue({ nonce: 'N1', statement: 'BIND STATEMENT', expiresAt: 1 });
  const bind = vi.spyOn(endpoints, 'bindCredential').mockResolvedValue({ address: EXT, kind: 'wallet' });
  // The panel is mounted while the Google (Enoki) account is connected; the external wallet connects afterwards.
  const { rerender } = renderSettings(<CredentialsPanel />);
  await screen.findByText('Google sign-in');
  currentAccount = { address: EXT };
  currentWallet = SLUSH;
  rerender();
  await userEvent.click(await screen.findByRole('button', { name: 'Link this wallet' }));
  await waitFor(() => expect(bind).toHaveBeenCalled());
  expect(challenge).toHaveBeenCalledWith(EXT);
  const arg = signPersonalMessage.mock.calls[0]![0] as { message: Uint8Array; account: { address: string } };
  expect(new TextDecoder().decode(arg.message)).toBe('BIND STATEMENT');
  expect(arg.account.address).toBe(EXT); // not the previously connected Enoki account
  expect(bind).toHaveBeenCalledWith({ address: EXT, nonce: 'N1', signature: `sig-by-${EXT}` });
  await waitFor(() => expect(getMe.mock.calls.length).toBeGreaterThan(1)); // list refreshed
});

it('maps CREDENTIAL_IN_USE and INVALID_SIGNATURE', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  vi.spyOn(endpoints, 'postCredentialChallenge').mockResolvedValue({ nonce: 'N1', statement: 'S', expiresAt: 1 });
  const bind = vi.spyOn(endpoints, 'bindCredential').mockRejectedValue(new ApiClientError('CREDENTIAL_IN_USE', 'raw', 409));
  currentAccount = { address: EXT };
  currentWallet = SLUSH;
  renderSettings(<CredentialsPanel />);
  await userEvent.click(await screen.findByRole('button', { name: 'Link this wallet' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('That wallet is already linked to another account.');
  bind.mockRejectedValue(new ApiClientError('INVALID_SIGNATURE', 'raw', 401));
  await userEvent.click(screen.getByRole('button', { name: 'Link this wallet' }));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The wallet signature could not be verified.'));
});

it('a refused wallet signature posts nothing and shows an error', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  vi.spyOn(endpoints, 'postCredentialChallenge').mockResolvedValue({ nonce: 'N1', statement: 'S', expiresAt: 1 });
  const bind = vi.spyOn(endpoints, 'bindCredential');
  signPersonalMessage.mockRejectedValue(new Error('User rejected the request'));
  currentAccount = { address: EXT };
  currentWallet = SLUSH;
  renderSettings(<CredentialsPanel />);
  await userEvent.click(await screen.findByRole('button', { name: 'Link this wallet' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('User rejected the request');
  expect(bind).not.toHaveBeenCalled();
});

it('"Add external wallet" lists only non-Enoki wallets and connects the one picked (the object itself)', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  const { container } = renderSettings(<CredentialsPanel />);
  await userEvent.click(await screen.findByRole('button', { name: 'Add external wallet' }));
  const picker = screen.getByRole('group', { name: 'External wallets' });
  expect(within(picker).getAllByRole('button').map((b) => b.textContent)).toEqual(['Slush']);
  await userEvent.click(within(picker).getByRole('button', { name: 'Slush' }));
  expect(connectWallet).toHaveBeenCalledTimes(1);
  expect(connectWallet.mock.calls[0]![0].wallet).toBe(SLUSH);
  // No library modal/custom element is involved: the picker is plain DOM rendered by the panel.
  expect(container.querySelector('mysten-dapp-kit-connect-modal')).toBeNull();
  await waitFor(() => expect(screen.queryByRole('group', { name: 'External wallets' })).not.toBeInTheDocument());
});

it('with only Enoki wallets registered the picker says no extension was detected and connects nothing', async () => {
  setRegistered([GOOGLE, TWITCH]);
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  renderSettings(<CredentialsPanel />);
  await userEvent.click(await screen.findByRole('button', { name: 'Add external wallet' }));
  expect(screen.getByText('No wallet extension detected in this browser.')).toBeInTheDocument();
  expect(within(screen.getByRole('group', { name: 'External wallets' })).queryAllByRole('button')).toHaveLength(0);
  expect(connectWallet).not.toHaveBeenCalled();
});

it('a wallet that registers after the panel mounted appears in the open picker without remounting', async () => {
  setRegistered([GOOGLE]);
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  renderSettings(<CredentialsPanel />);
  await userEvent.click(await screen.findByRole('button', { name: 'Add external wallet' }));
  expect(screen.getByText('No wallet extension detected in this browser.')).toBeInTheDocument();
  act(() => setRegistered([GOOGLE, SLUSH]));
  expect(await screen.findByRole('button', { name: 'Slush' })).toBeInTheDocument();
  expect(screen.queryByText('No wallet extension detected in this browser.')).not.toBeInTheDocument();
});

it('a rejected connect shows an alert, keeps the picker open and enables the buttons again', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  connectWallet.mockRejectedValue(new Error('User rejected'));
  renderSettings(<CredentialsPanel />);
  await userEvent.click(await screen.findByRole('button', { name: 'Add external wallet' }));
  await userEvent.click(screen.getByRole('button', { name: 'Slush' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not connect that wallet.');
  expect(screen.getByRole('button', { name: 'Slush' })).toBeEnabled();
});

it('while a connect is pending the wallet buttons are disabled', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  let done!: () => void;
  connectWallet.mockReturnValue(new Promise<void>((r) => { done = r; }));
  renderSettings(<CredentialsPanel />);
  await userEvent.click(await screen.findByRole('button', { name: 'Add external wallet' }));
  await userEvent.click(screen.getByRole('button', { name: 'Slush' }));
  expect(screen.getByRole('button', { name: 'Slush' })).toBeDisabled();
  act(() => done());
  await waitFor(() => expect(screen.queryByRole('group', { name: 'External wallets' })).not.toBeInTheDocument());
});

it('the picker is closed initially and aria-expanded follows it', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  renderSettings(<CredentialsPanel />);
  const btn = await screen.findByRole('button', { name: 'Add external wallet' });
  expect(btn).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('group', { name: 'External wallets' })).not.toBeInTheDocument();
  await userEvent.click(btn);
  expect(btn).toHaveAttribute('aria-expanded', 'true');
  await userEvent.click(btn);
  expect(btn).toHaveAttribute('aria-expanded', 'false');
});

it('shows a wallet icon only as an img src, never as markup', async () => {
  setRegistered([GOOGLE, { name: 'Slush', isEnoki: false, icon: 'data:image/svg+xml;base64,AAAA' }, { name: '<b>Evil</b>', isEnoki: false }]);
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  const { container } = renderSettings(<CredentialsPanel />);
  await userEvent.click(await screen.findByRole('button', { name: 'Add external wallet' }));
  expect(container.querySelectorAll('img')).toHaveLength(1);
  expect(container.querySelector('img')).toHaveAttribute('src', 'data:image/svg+xml;base64,AAAA');
  expect(screen.getByRole('button', { name: '<b>Evil</b>' })).toBeInTheDocument();
  expect(container.querySelector('b')).toBeNull();
});

it('names the currently connected signer: Google, another wallet with a short address, or none', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  const { rerender } = renderSettings(<CredentialsPanel />);
  expect(await screen.findByText('Currently connected: Google sign-in')).toBeInTheDocument();
  currentAccount = { address: EXT };
  currentWallet = SLUSH;
  rerender();
  expect(await screen.findByText(`Currently connected: Slush (${EXT.slice(0, 6)}…${EXT.slice(-4)})`)).toBeInTheDocument();
  currentAccount = null;
  currentWallet = null;
  rerender();
  expect(await screen.findByText('No wallet connected — sign in again with Google to approve actions.')).toBeInTheDocument();
});
