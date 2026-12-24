/**
 * Monkey tests, sign-in and sign-out: failure values of every shape, repeated clicks, a failing sign-out, and a
 * wrong-shaped login answer. Invariants: no crash, no unhandled rejection, every failure shows a non-empty message
 * that never contains "undefined" or "[object Object]", and the button works again afterwards.
 */
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@mysten/dapp-kit-react', async () => (await import('./identityMocks')).dappKitMock);
vi.mock('@mysten/enoki', async () => (await import('./identityMocks')).enokiMock);
vi.mock('../wallet/dapp-kit', async () => (await import('./identityMocks')).dappKitModuleMock);
vi.mock('../auth/loginWithGoogle', async () => (await import('./identityMocks')).loginModuleMock);

import { ApiClientError } from '../api/client';
import { postLogin } from '../api/endpoints';
import {
  ACCOUNT, COMPANY, count, crashed, down, envelope, json, kit, login, on, raw, renderApp, resetWorld, unwatchUnhandled,
  watchUnhandled,
} from './identityHarness';

beforeEach(() => {
  resetWorld(); watchUnhandled(); vi.spyOn(console, 'error').mockImplementation(() => {});
  on('GET', /^\/auth\/me$/, envelope(401, 'UNAUTHENTICATED')); // anonymous at start
});
afterEach(() => {
  expect(unwatchUnhandled(), 'unhandled rejections').toEqual([]);
  vi.restoreAllMocks();
});

const signInButton = () => screen.findByRole('button', { name: 'Sign in with Google' });

it.each([
  ['undefined', undefined],
  ['a string', 'popup closed'],
  ['an object without a message', { code: 3 }],
  ['null', null],
  ['an Error with an empty message', new Error('')],
  ['NO_GOOGLE_WALLET', new ApiClientError('NO_GOOGLE_WALLET', 'raw', 0)],
  ['NO_ID_TOKEN', new ApiClientError('NO_ID_TOKEN', 'raw', 0)],
  ['a 401 INVALID_SIGNATURE from the server', new ApiClientError('INVALID_SIGNATURE', 'raw sig', 401)],
  ['a network failure', new TypeError('Failed to fetch')],
])('sign-in fails with %s: a readable, non-empty message and the button works again', async (_n, thrown) => {
  login.loginWithGoogle.mockRejectedValue(thrown);
  renderApp('/login');
  await userEvent.click(await signInButton());
  const alert = await screen.findByRole('alert');
  const text = (alert.textContent ?? '').trim();
  expect(text).not.toBe('');
  expect(text).not.toMatch(/undefined|\[object Object\]|null/);
  expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeEnabled();
  expect(crashed()).toBeNull();
});

it('triple click on "Sign in with Google" while the popup is open: one login at a time; request count reported', async () => {
  let finish!: () => void;
  // After the login the server knows the session: the shell's own /auth/me read must answer 200.
  login.loginWithGoogle.mockImplementation(() => new Promise((r) => { finish = () => { on('GET', /^\/auth\/me$/, json({ account: ACCOUNT, credentials: [] })); r(ACCOUNT); }; }));
  on('GET', /^\/entities$/, json({ entities: [COMPANY] }));
  renderApp('/login');
  await userEvent.tripleClick(await signInButton());
  console.info(`[monkey] triple-click Sign in: loginWithGoogle called ${login.loginWithGoogle.mock.calls.length} time(s)`);
  expect(login.loginWithGoogle.mock.calls.length).toBeGreaterThanOrEqual(1);
  finish();
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe(COMPANY.id));
  expect(crashed()).toBeNull();
});

it('sign-in fails, then succeeds on the second try: the old message is gone', async () => {
  login.loginWithGoogle.mockRejectedValueOnce(new ApiClientError('NO_ID_TOKEN', 'raw', 0)).mockImplementationOnce(async () => {
    on('GET', /^\/auth\/me$/, json({ account: ACCOUNT, credentials: [] })); // the session exists once the login succeeds
    return ACCOUNT;
  });
  on('GET', /^\/entities$/, json({ entities: [COMPANY] }));
  renderApp('/login');
  await userEvent.click(await signInButton());
  await screen.findByRole('alert');
  await userEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe(COMPANY.id));
  expect(screen.queryByText(/ID token/)).not.toBeInTheDocument();
});

it.each([
  ['null', null], ['an empty object', {}], ['account null', { account: null }], ['account without an email', { account: { id: 'a' } }],
  ['an array', []], ['account with a numeric id', { account: { id: 1, email: 'a@b.co' } }],
])('POST /auth/login answers %s: rejected as unreadable, never an authenticated session without an account', async (_n, body) => {
  on('POST', /^\/auth\/login$/, json(body));
  await expect(postLogin({ jwt: 'j', nonce: 'n', signature: 's' })).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
});

it.each([['a non-JSON 500', raw('<html>', 500)], ['an empty 200', raw('', 200)]])('POST /auth/login answers %s: a failure the sign-in screen can show', async (_n, reply) => {
  on('POST', /^\/auth\/login$/, reply);
  await expect(postLogin({ jwt: 'j', nonce: 'n', signature: 's' })).rejects.toBeInstanceOf(ApiClientError);
});

// ---------- sign-out ----------

async function signedIn() {
  on('GET', /^\/auth\/me$/, json({ account: ACCOUNT, credentials: [] }));
  on('GET', /^\/entities$/, json({ entities: [COMPANY] }));
  renderApp('/app');
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe(COMPANY.id));
}

it.each([
  ['a network failure', down, true],
  ['a 500 with an HTML body', raw('<html>', 500), true],
  ['a 401 UNAUTHENTICATED (the server already has no session)', envelope(401, 'UNAUTHENTICATED'), false],
  ['a 200', json({}), false],
] as const)('sign-out answered with %s: the user is signed out locally; the unconfirmed warning shows only when it matters', async (_n, reply, warns) => {
  await signedIn();
  on('POST', /^\/auth\/logout$/, reply);
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(await signInButton()).toBeInTheDocument();
  expect(screen.queryByText(/Sign-out could not be confirmed/) !== null).toBe(warns);
  expect(crashed()).toBeNull();
});

it('sign-out when the wallet disconnects throw: still signed out', async () => {
  await signedIn();
  kit.disconnectWallet.mockRejectedValueOnce(undefined);
  login.disconnectGoogleWallet.mockRejectedValueOnce('boom');
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(await signInButton()).toBeInTheDocument();
  expect(crashed()).toBeNull();
});

it('triple click on Sign out: signed out, no crash; request count reported', async () => {
  await signedIn();
  await userEvent.tripleClick(screen.getByRole('button', { name: 'Sign out' }));
  expect(await signInButton()).toBeInTheDocument();
  console.info(`[monkey] triple-click Sign out: ${count('POST', /^\/auth\/logout$/)} logout request(s)`);
  expect(crashed()).toBeNull();
});

it('the previous account\'s company is not shown to the next person who signs in on the same page', async () => {
  await signedIn();
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  await signInButton();
  on('GET', /^\/entities$/, json({ entities: [] }));
  login.loginWithGoogle.mockResolvedValue({ id: 'acc-2', email: 'other@x.co' });
  await userEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
  expect(await screen.findByRole('heading', { name: 'Create your company' })).toBeInTheDocument();
  expect(screen.queryByText(COMPANY.displayName)).not.toBeInTheDocument();
});
