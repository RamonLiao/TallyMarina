import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';

type W = { name: string; isEnoki: boolean; icon?: string };
const GOOGLE: W = { name: 'Google', isEnoki: true };
const TWITCH: W = { name: 'Twitch', isEnoki: true };
const SLUSH: W = { name: 'Slush', isEnoki: false };
const OTHER: W = { name: 'Other', isEnoki: false };
const connectWallet = vi.fn();
vi.mock('@mysten/dapp-kit-react', () => ({
  useDAppKit: () => ({ connectWallet }),
  useWallets: () => [GOOGLE, TWITCH, SLUSH, OTHER],
}));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: (w: W) => w.isEnoki }));

import { ExternalWalletPicker } from './ExternalWalletPicker';

beforeEach(() => { connectWallet.mockReset(); connectWallet.mockResolvedValue(undefined); });

it('shows the label it was given and lists only non-Enoki wallets', async () => {
  render(<ExternalWalletPicker label="Connect external wallet" />);
  expect(screen.queryByRole('group', { name: 'External wallets' })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Connect external wallet' }));
  const picker = screen.getByRole('group', { name: 'External wallets' });
  expect(within(picker).getAllByRole('button').map((b) => b.textContent)).toEqual(['Slush', 'Other']);
});

it('a failed connect shows the alert and leaves the list open and usable', async () => {
  connectWallet.mockRejectedValue(new Error('User rejected'));
  render(<ExternalWalletPicker label="Add" />);
  await userEvent.click(screen.getByRole('button', { name: 'Add' }));
  await userEvent.click(screen.getByRole('button', { name: 'Slush' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not connect that wallet.');
  expect(screen.getByRole('group', { name: 'External wallets' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Slush' })).toBeEnabled();
});

it('a successful connect closes the list and clears an earlier error', async () => {
  connectWallet.mockRejectedValueOnce(new Error('nope'));
  render(<ExternalWalletPicker label="Add" />);
  await userEvent.click(screen.getByRole('button', { name: 'Add' }));
  await userEvent.click(screen.getByRole('button', { name: 'Slush' }));
  await screen.findByRole('alert');
  await userEvent.click(screen.getByRole('button', { name: 'Other' }));
  await waitFor(() => expect(screen.queryByRole('group', { name: 'External wallets' })).not.toBeInTheDocument());
  expect(connectWallet.mock.calls[1]![0].wallet).toBe(OTHER);
  await userEvent.click(screen.getByRole('button', { name: 'Add' }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('while a connect is pending the wallet buttons are disabled', async () => {
  let done!: () => void;
  connectWallet.mockReturnValue(new Promise<void>((r) => { done = r; }));
  render(<ExternalWalletPicker label="Add" />);
  await userEvent.click(screen.getByRole('button', { name: 'Add' }));
  await userEvent.click(screen.getByRole('button', { name: 'Slush' }));
  expect(screen.getByRole('button', { name: 'Other' })).toBeDisabled();
  act(() => done());
  await waitFor(() => expect(screen.queryByRole('group', { name: 'External wallets' })).not.toBeInTheDocument());
});
