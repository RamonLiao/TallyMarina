import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import * as endpoints from '../../api/endpoints';

const ENOKI = `0x${'1'.repeat(64)}`;
const EXT = `0x${'a'.repeat(64)}`;
const EXT_UPPER = `0x${'A'.repeat(64)}`;

let currentAccount: { address: string } | null = null;
let currentWallet: { isEnoki: boolean } | null = null;
const signPersonalMessage = vi.fn();
vi.mock('@mysten/dapp-kit-react', () => ({
  useDAppKit: () => ({ signPersonalMessage }),
  useCurrentAccount: () => currentAccount,
  useCurrentWallet: () => currentWallet,
}));
vi.mock('@mysten/dapp-kit-react/ui', () => ({ ConnectButton: () => <button type="button">Connect Wallet</button> }));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: (w: { isEnoki: boolean }) => w.isEnoki }));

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
  currentWallet = { isEnoki: true };
  signPersonalMessage.mockReset();
  signPersonalMessage.mockImplementation(async (args: { account?: { address: string } }) => ({ bytes: 'b', signature: `sig-by-${args.account?.address}` }));
});
afterEach(() => { vi.restoreAllMocks(); });

it('lists credentials by kind and explains which wallet signs approvals', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  renderSettings(<CredentialsPanel />);
  expect(await screen.findByText('Google sign-in')).toBeInTheDocument();
  expect(screen.getByText('External wallet')).toBeInTheDocument();
  expect(screen.getByText(ENOKI)).toBeInTheDocument();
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
  expect(screen.getByText('Connect Wallet')).toBeInTheDocument();
});

it('does not offer to link a connected wallet that is already listed, whatever the hex case', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue({ ...me, credentials: [...me.credentials, { address: EXT, kind: 'wallet', addedAt: 'x' }] });
  currentAccount = { address: EXT_UPPER };
  currentWallet = { isEnoki: false };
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
  currentWallet = { isEnoki: false };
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
  currentWallet = { isEnoki: false };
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
  currentWallet = { isEnoki: false };
  renderSettings(<CredentialsPanel />);
  await userEvent.click(await screen.findByRole('button', { name: 'Link this wallet' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('User rejected the request');
  expect(bind).not.toHaveBeenCalled();
});
