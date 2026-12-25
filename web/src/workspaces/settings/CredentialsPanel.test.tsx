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
let tick = 0;
const notify = () => { tick += 1; listeners.forEach((l) => l()); };
const setRegistered = (w: W[]) => { registered = w; notify(); };
vi.mock('@mysten/dapp-kit-react', async () => {
  const React = await import('react');
  return {
    useDAppKit: () => ({ signPersonalMessage, connectWallet, stores: { $wallets: { get: () => registered } } }),
    useWallets: () => React.useSyncExternalStore((cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => registered),
    // Subscribed to the same tick so a test can change the connected account and have the panel re-read it.
    useCurrentAccount: () => { React.useSyncExternalStore((cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => tick); return currentAccount; },
    useCurrentWallet: () => { React.useSyncExternalStore((cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => tick); return currentWallet; },
  };
});
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: (w: W) => w.isEnoki }));

import { renderSettings as renderSettingsBare } from './testUtils';
import { CredentialsPanel } from './CredentialsPanel';
import { StubSigningCredentialProvider, cred, type StubSigningProps } from '../../signing/testUtils';

const W3 = `0x${'3'.repeat(64)}`;
const GOOGLE_CRED = cred('zklogin', ENOKI);
const W3_CRED = cred('wallet', W3);
const TWO = [GOOGLE_CRED, W3_CRED];
/** The panel inside a stub signing provider: `signing` says which credentials exist, which is selected and whether it can sign. */
function renderSettings(ui: React.ReactElement, signing: Partial<StubSigningProps> = {}) {
  const view = renderSettingsBare(<StubSigningCredentialProvider available={TWO} {...signing}>{ui}</StubSigningCredentialProvider>);
  return { ...view, rerender: () => act(() => notify()) };
}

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

it('lists credentials by kind and explains which credential signs', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  renderSettings(<CredentialsPanel />);
  expect(await screen.findByText('Google sign-in')).toBeInTheDocument();
  expect(screen.getByText('External wallet')).toBeInTheDocument();
  // Shown short to the eye only; the whole address is still text for assistive technology and select-and-copy.
  expect(screen.getByText(ENOKI)).toHaveClass('sr-only');
  expect(screen.getByText(`${ENOKI.slice(0, 6)}…${ENOKI.slice(-4)}`)).toHaveAttribute('aria-hidden', 'true');
  expect(screen.getByText('Sign-offs and on-chain actions are signed with the credential marked "Used for signing". Connecting a wallet elsewhere in the app does not change it.')).toBeInTheDocument();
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

it('marks the credential used for signing in its Kind cell; with one credential there is no picker', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue({ ...me, credentials: [me.credentials[0]!] });
  renderSettings(<CredentialsPanel />, { available: [GOOGLE_CRED] });
  const row = (await screen.findByText('Google sign-in')).closest('tr, [role="row"], li, div')!;
  expect(within(row as HTMLElement).getByText('Used for signing')).toBeInTheDocument();
  expect(screen.queryByRole('group', { name: 'Used for signing' })).not.toBeInTheDocument();
  expect(screen.queryByText(/Currently connected/)).not.toBeInTheDocument();
});

it('with two credentials a picker applies the choice at once and says what signs now', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  renderSettings(<CredentialsPanel />);
  const group = await screen.findByRole('group', { name: 'Used for signing' });
  const radios = within(group).getAllByRole('radio');
  expect(radios.map((r) => r.closest('label')!.textContent)).toEqual([GOOGLE_CRED.label, W3_CRED.label]);
  expect(radios.map((r) => (r as HTMLInputElement).checked)).toEqual([true, false]);
  await userEvent.click(within(group).getByRole('radio', { name: W3_CRED.label }));
  expect(await screen.findByText(`Now signing with ${W3_CRED.label}.`)).toHaveAttribute('role', 'status');
  expect(within(group).getByRole('radio', { name: W3_CRED.label })).toBeChecked();
  // the marker moved with the choice
  expect(screen.getAllByText('Used for signing').filter((e) => e.classList.contains('st-mark'))).toHaveLength(1);
  expect(screen.getByText('External wallet').parentElement).toHaveTextContent('Used for signing');
});

it('connecting a different wallet elsewhere does not move the marker', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  const { rerender } = renderSettings(<CredentialsPanel />);
  await screen.findByRole('group', { name: 'Used for signing' });
  currentAccount = { address: EXT };
  currentWallet = SLUSH;
  rerender();
  await screen.findByRole('button', { name: 'Link this wallet' }); // the panel did see the new connection
  expect(screen.getByText('Google sign-in').parentElement).toHaveTextContent('Used for signing');
  expect(screen.getByText('External wallet').parentElement).not.toHaveTextContent('Used for signing');
});

it.each([
  ['needsReauth', 'Your Google sign-in has expired for signing.', 'Sign in with Google again'],
  ['walletNotAuthorized', `${W3_CRED.label} is not connected in this browser.`, 'Reconnect wallet'],
  ['none', 'There is no signing credential for this account.', 'Sign in with Google again'],
] as const)('status %s shows the restore line and one button that calls restore()', async (status, line, button) => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  const restore = vi.fn(async () => {});
  renderSettings(<CredentialsPanel />, { status, selected: W3, restore });
  const notice = await screen.findByText(line);
  expect(notice.closest('[role="status"]')).not.toBeNull();
  await userEvent.click(screen.getByRole('button', { name: button }));
  expect(restore).toHaveBeenCalledTimes(1);
});

it('a restore that does not complete says nothing was signed and offers the button again', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  const restore = vi.fn(async () => { throw new Error('popup closed'); });
  renderSettings(<CredentialsPanel />, { status: 'needsReauth', restore });
  await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Google again' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Sign-in was not completed. Nothing was signed.');
  expect(screen.getByRole('button', { name: 'Sign in with Google again' })).not.toHaveAttribute('aria-disabled', 'true');
});

it('while a restore runs the button says Opening… and a second click does not start another', async () => {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  let done!: () => void;
  const restore = vi.fn(() => new Promise<void>((r) => { done = r; }));
  renderSettings(<CredentialsPanel />, { status: 'needsReauth', restore });
  await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Google again' }));
  const busy = screen.getByRole('button', { name: 'Opening…' });
  expect(busy).toHaveAttribute('aria-disabled', 'true');
  await userEvent.click(busy);
  expect(restore).toHaveBeenCalledTimes(1);
  act(() => done());
});

it('removing the credential used for signing with a Google credential left says signing switched back to it', async () => {
  vi.spyOn(endpoints, 'revokeCredential').mockResolvedValue(undefined);
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(me);
  renderSettings(<CredentialsPanel />, { selected: W3 });
  await userEvent.click(await screen.findByRole('button', { name: `Remove ${W3}` }));
  await userEvent.click(screen.getByRole('button', { name: `Confirm Remove ${W3}` }));
  expect(await screen.findByText('Removed. Signing switched back to Google sign-in.')).toHaveAttribute('role', 'status');
});

it('removing the signing wallet when only another wallet remains says now signing with it', async () => {
  const W4 = `0x${'4'.repeat(64)}`;
  const W4_CRED = cred('wallet', W4);
  vi.spyOn(endpoints, 'revokeCredential').mockResolvedValue(undefined);
  vi.spyOn(endpoints, 'getMe').mockResolvedValue({ ...me, credentials: [{ address: W3, kind: 'wallet', addedAt: 'x' }, { address: W4, kind: 'wallet', addedAt: 'x' }] });
  renderSettings(<CredentialsPanel />, { available: [W3_CRED, W4_CRED], selected: W3 });
  await userEvent.click(await screen.findByRole('button', { name: `Remove ${W3}` }));
  await userEvent.click(screen.getByRole('button', { name: `Confirm Remove ${W3}` }));
  expect(await screen.findByText(`Removed. Now signing with ${W4_CRED.label}.`)).toHaveAttribute('role', 'status');
});

it('removing the only credential leaves no "switched" line', async () => {
  vi.spyOn(endpoints, 'revokeCredential').mockResolvedValue(undefined);
  vi.spyOn(endpoints, 'getMe').mockResolvedValue({ ...me, credentials: [{ address: W3, kind: 'wallet', addedAt: 'x' }] });
  renderSettings(<CredentialsPanel />, { available: [W3_CRED], selected: W3 });
  await userEvent.click(await screen.findByRole('button', { name: `Remove ${W3}` }));
  await userEvent.click(screen.getByRole('button', { name: `Confirm Remove ${W3}` }));
  await waitFor(() => expect(endpoints.revokeCredential).toHaveBeenCalled());
  expect(screen.queryByText(/^Removed\./)).not.toBeInTheDocument();
});
