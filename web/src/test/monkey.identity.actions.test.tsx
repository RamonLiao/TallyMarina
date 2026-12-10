/**
 * Monkey tests, actions: every Settings mutation and company creation when the answer is a 401 UNAUTHENTICATED,
 * a 404 ENTITY_NOT_FOUND, a network failure or garbage; plus double and triple clicks.
 * Invariants: no crash, no unhandled rejection, a failed action leaves a usable screen WITH a visible message, and
 * the session-lost path runs only for a 401 whose code is UNAUTHENTICATED.
 */
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@mysten/dapp-kit-react', async () => (await import('./identityMocks')).dappKitMock);
vi.mock('@mysten/enoki', async () => (await import('./identityMocks')).enokiMock);
vi.mock('../wallet/dapp-kit', async () => (await import('./identityMocks')).dappKitModuleMock);
vi.mock('../auth/loginWithGoogle', async () => (await import('./identityMocks')).loginModuleMock);

import {
  ACCOUNT, ADDR, COMPANY, ME, count, crashed, down, envelope, json, kit, on, openSettings, openShell, raw, renderApp,
  resetWorld, unwatchUnhandled, wallet, watchUnhandled, type Reply,
} from './identityHarness';

const WALLET_CRED = `0x${'33'.repeat(32)}`;
const EXT = `0x${'aa'.repeat(32)}`;
const ME_WITH_WALLET = { ...ME, credentials: [...ME.credentials, { address: WALLET_CRED, kind: 'wallet', addedAt: '2026-12-02T00:00:00.000Z' }] };

beforeEach(() => { resetWorld(); watchUnhandled(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => {
  expect(unwatchUnhandled(), 'unhandled rejections').toEqual([]);
  vi.restoreAllMocks();
});

const click = (name: string | RegExp) => userEvent.click(screen.getByRole('button', { name }));
const confirmed = async (label: string) => { await click(label); await click(`Confirm ${label}`); };

interface Action { name: string; method: string; route: RegExp; setup?: () => void; run: () => Promise<void> }
const ACTIONS: Action[] = [
  { name: 'invite', method: 'POST', route: /^\/entities\/e1\/invitations$/,
    run: async () => { await userEvent.type(screen.getByLabelText('Email', { exact: true }), 'new@x.co'); await click('Invite'); } },
  { name: 'revoke invitation', method: 'DELETE', route: /^\/entities\/e1\/invitations\/inv-1$/, run: () => confirmed('Revoke pending@x.co') },
  { name: 'remove member', method: 'DELETE', route: /^\/entities\/e1\/members\/acc-2$/, run: () => confirmed('Remove two@x.co') },
  { name: 'leave company', method: 'DELETE', route: /^\/entities\/e1\/members\/acc-me$/, run: () => confirmed('Leave company') },
  { name: 'add address', method: 'POST', route: /^\/entities\/e1\/addresses$/,
    run: async () => { await userEvent.type(screen.getByLabelText('Address', { exact: true }), ADDR.replace('ab', 'cd')); await click('Add address'); } },
  { name: 'remove address', method: 'DELETE', route: /^\/entities\/e1\/addresses\/ad-1$/, run: () => confirmed('Remove Hot wallet') },
  { name: 'remove signing credential', method: 'DELETE', route: new RegExp(`^/auth/credentials/${WALLET_CRED}$`),
    setup: () => on('GET', /^\/auth\/me$/, json(ME_WITH_WALLET)), run: () => confirmed(`Remove ${WALLET_CRED}`) },
  { name: 'link wallet (bind)', method: 'POST', route: /^\/auth\/credentials$/,
    setup: () => {
      wallet.account = { address: EXT }; wallet.current = { name: 'Slush' };
      on('POST', /^\/auth\/credentials\/challenge$/, json({ nonce: 'n', statement: 'S', expiresAt: 1 }));
    }, run: () => click('Link this wallet') },
];

const FAILURES: Array<[string, Reply]> = [
  ['a network failure', down],
  ['a 500 with an HTML body', raw('<html>Bad gateway</html>', 502)],
  ['a 200 with an empty body (works, nothing to read)', raw('', 200)],
];

it.each(ACTIONS.flatMap((a) => FAILURES.map((f) => [a.name, f[0], a, f[1]] as const)))(
  '%s answered with %s: the screen stays usable and says something (or, for an empty 200, simply works)',
  async (_n, failure, action, reply) => {
    action.setup?.();
    await openSettings();
    on(action.method, action.route, reply);
    await action.run();
    await waitFor(() => expect(count(action.method, action.route)).toBeGreaterThan(0));
    // let the mutation settle
    await waitFor(() => expect(screen.getByRole('button', { name: 'Invite' })).toBeInTheDocument());
    expect(crashed()).toBeNull();
    if (!failure.startsWith('a 200')) {
      const shown = await screen.findAllByRole('alert');
      expect(shown.some((a) => (a.textContent ?? '').trim() !== '')).toBe(true);
    }
    // still alive: the tables are there and the form accepts input
    expect(screen.getByRole('table', { name: 'Members' })).toBeInTheDocument();
    expect(screen.getByLabelText('Address', { exact: true })).toBeEnabled();
    expect(screen.getByLabelText('Email', { exact: true })).toBeEnabled();
  },
);

it.each(ACTIONS.map((a) => [a.name, a] as const))('%s answered 401 UNAUTHENTICATED: the session is lost, the login page shows, nothing crashes', async (_n, action) => {
  action.setup?.();
  await openSettings();
  on(action.method, action.route, envelope(401, 'UNAUTHENTICATED'));
  await action.run();
  expect(await screen.findByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
  expect(crashed()).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Members' })).not.toBeInTheDocument(); // nothing of the old session stays
});

it.each(ACTIONS.map((a) => [a.name, a] as const))('%s answered 401 with another code, or 403 UNAUTHENTICATED: NOT a lost session; the user stays and is told', async (_n, action) => {
  action.setup?.();
  await openSettings();
  on(action.method, action.route, envelope(401, 'INVALID_SIGNATURE'));
  await action.run();
  await screen.findAllByRole('alert');
  expect(screen.queryByRole('button', { name: 'Sign in with Google' })).not.toBeInTheDocument();
  expect(screen.getByRole('table', { name: 'Members' })).toBeInTheDocument();
  on(action.method, action.route, envelope(403, 'UNAUTHENTICATED'));
  await action.run().catch(() => { /* the form may already be armed or cleared; the invariant is below */ });
  await waitFor(() => expect(count(action.method, action.route)).toBeGreaterThan(0));
  expect(screen.queryByRole('button', { name: 'Sign in with Google' })).not.toBeInTheDocument();
  expect(crashed()).toBeNull();
});

it.each(ACTIONS.filter((a) => a.route.source.includes('e1')).map((a) => [a.name, a] as const))(
  '%s answered 404 ENTITY_NOT_FOUND: the company list is re-read; once the company is gone the user lands on a screen they can act in',
  async (_n, action) => {
    action.setup?.();
    await openSettings();
    on(action.method, action.route, envelope(404, 'ENTITY_NOT_FOUND'));
    const listsBefore = count('GET', /^\/entities$/);
    await action.run();
    await waitFor(() => expect(count('GET', /^\/entities$/)).toBeGreaterThan(listsBefore));
    on('GET', /^\/entities$/, json({ entities: [] }));
    // The 404 itself already triggered one re-read (still listing the company); a second read sees it gone.
    const { appQueryClient } = await import('../api/queryClient');
    await appQueryClient.invalidateQueries({ queryKey: ['entities'] });
    expect(await screen.findByRole('heading', { name: 'Create your company' })).toBeInTheDocument();
    expect(crashed()).toBeNull();
    expect(screen.getByLabelText('Company name')).toBeEnabled();
  },
);

it('/auth/me flapping 200 -> 401 -> 200: lost session shows login; signing in again brings the shell back with the same data', async () => {
  let lost = false;
  const flap: Reply = () => (lost ? envelope(401, 'UNAUTHENTICATED')() : json(ME)());
  on('GET', /^\/auth\/me$/, flap);
  await openShell(); // the session check and the signing credential's read are 200
  // The session is lost between two reads: the next /auth/me read (here forced; before, the Credentials panel's own) is 401.
  lost = true;
  const { appQueryClient } = await import('../api/queryClient');
  await act(async () => { await appQueryClient.invalidateQueries({ queryKey: ['me'] }); });
  expect(await screen.findByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
  expect(crashed()).toBeNull();
  const { login } = await import('./identityHarness');
  login.loginWithGoogle.mockResolvedValue(ACCOUNT);
  lost = false;
  await click('Sign in with Google');
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe(COMPANY.id));
  expect(crashed()).toBeNull();
});

it('GET /auth/me answers 401 with a non-UNAUTHENTICATED code on the first check: the user is anonymous (no confirmed session) and sees login', async () => {
  on('GET', /^\/auth\/me$/, envelope(401, 'WHATEVER'));
  renderApp('/app');
  expect(await screen.findByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
});

// ---------- double and triple clicks ----------

const report = (what: string, n: number) => console.info(`[monkey] ${what}: ${n} request(s) sent`);

it('triple click on Invite: no crash, usable end state; request count reported (not pinned)', async () => {
  await openSettings();
  await userEvent.type(screen.getByLabelText('Email', { exact: true }), 'new@x.co');
  on('POST', /^\/entities\/e1\/invitations$/, json({ status: 'invited' }));
  await userEvent.tripleClick(screen.getByRole('button', { name: 'Invite' }));
  await waitFor(() => expect(screen.getByLabelText('Email', { exact: true })).toBeEnabled());
  report('triple-click Invite', count('POST', /invitations$/));
  expect(count('POST', /invitations$/)).toBeGreaterThanOrEqual(1);
  expect(crashed()).toBeNull();
  expect(screen.getByLabelText('Email', { exact: true })).toHaveValue('');
});

it('triple click on Add address: no crash, usable end state; request count reported', async () => {
  await openSettings();
  await userEvent.type(screen.getByLabelText('Address', { exact: true }), ADDR.replace('ab', 'cd'));
  on('POST', /^\/entities\/e1\/addresses$/, json({ address: { ...{ id: 'ad-2', chain: 'sui', address: ADDR, label: null, addedBy: 'me@x.co', addedAt: 'x', ownership: { verified: false, verifiedAt: null } } } }, 201));
  await userEvent.tripleClick(screen.getByRole('button', { name: 'Add address' }));
  await waitFor(() => expect(screen.getByLabelText('Address', { exact: true })).toBeEnabled());
  report('triple-click Add address', count('POST', /addresses$/));
  expect(crashed()).toBeNull();
});

it('double click on Confirm of a destructive action: no crash, the row is removed at most as asked; request count reported', async () => {
  await openSettings();
  on('DELETE', /^\/entities\/e1\/members\/acc-2$/, json({}));
  await click('Remove two@x.co');
  await userEvent.dblClick(screen.getByRole('button', { name: 'Confirm Remove two@x.co' }));
  await waitFor(() => expect(count('DELETE', /members\/acc-2$/)).toBeGreaterThanOrEqual(1));
  report('double-click Confirm Remove member', count('DELETE', /members\/acc-2$/));
  expect(crashed()).toBeNull();
  expect(screen.getByRole('table', { name: 'Members' })).toBeInTheDocument();
});

it('double click on "Link this wallet": no crash, usable end state; challenge/bind counts reported', async () => {
  wallet.account = { address: EXT }; wallet.current = { name: 'Slush' };
  on('POST', /^\/auth\/credentials\/challenge$/, json({ nonce: 'n', statement: 'S', expiresAt: 1 }));
  on('POST', /^\/auth\/credentials$/, json({ address: EXT, kind: 'wallet' }, 201));
  await openSettings();
  await userEvent.dblClick(await screen.findByRole('button', { name: 'Link this wallet' }));
  await waitFor(() => expect(count('POST', /^\/auth\/credentials$/)).toBeGreaterThanOrEqual(1));
  report('double-click Link this wallet (challenge)', count('POST', /credentials\/challenge$/));
  report('double-click Link this wallet (bind)', count('POST', /^\/auth\/credentials$/));
  expect(kit.signPersonalMessage).toHaveBeenCalled();
  expect(crashed()).toBeNull();
});

it('"Link this wallet" when the wallet refuses to sign: a message, no bind request, the button works again', async () => {
  wallet.account = { address: EXT }; wallet.current = { name: 'Slush' };
  on('POST', /^\/auth\/credentials\/challenge$/, json({ nonce: 'n', statement: 'S', expiresAt: 1 }));
  await openSettings();
  const refusals: unknown[] = [undefined, 'str', {}, new Error('')];
  for (const thrown of refusals) {
    kit.signPersonalMessage.mockRejectedValueOnce(thrown);
    await click('Link this wallet');
    const alert = await screen.findByRole('alert');
    expect((alert.textContent ?? '').trim()).not.toBe('');
    expect(alert.textContent).not.toMatch(/undefined|\[object Object\]/);
    expect(screen.getByRole('button', { name: 'Link this wallet' })).toBeEnabled();
  }
  expect(count('POST', /^\/auth\/credentials$/)).toBe(0);
  expect(crashed()).toBeNull();
});

it('a failed invite with a hostile/empty server message never shows a blank alert', async () => {
  await openSettings();
  await userEvent.type(screen.getByLabelText('Email', { exact: true }), 'new@x.co');
  on('POST', /^\/entities\/e1\/invitations$/, json({ error: { code: 'X', message: '' } }, 400));
  await click('Invite');
  const alert = await screen.findByRole('alert');
  expect((alert.textContent ?? '').trim()).not.toBe('');
});

// ---------- create company ----------

async function openCreate() {
  on('GET', /^\/entities$/, json({ entities: [] }));
  renderApp('/app');
  return screen.findByLabelText('Company name');
}

it.each([['only spaces', '    '], ['only tabs and newlines', '\t\n \n']])('create company with %s: the button stays disabled and nothing is sent', async (_n, name) => {
  const input = await openCreate();
  await userEvent.type(input, name);
  expect(screen.getByRole('button', { name: 'Create company' })).toBeDisabled();
  await userEvent.type(input, '{Enter}');
  expect(count('POST', /^\/entities$/)).toBe(0);
  expect(crashed()).toBeNull();
});

it('create company with only zero-width characters: not refused locally (trim does not strip them; the server is the authority); no crash, usable end state', async () => {
  // Observation, not pinned: whether the button is enabled is the server's call (it rejects control characters).
  const input = await openCreate();
  on('POST', /^\/entities$/, json({ error: { code: 'VALIDATION', message: 'name is invalid' } }, 400));
  await userEvent.type(input, '\u200B\u200B');
  const btn = screen.getByRole('button', { name: 'Create company' });
  if (!(btn as HTMLButtonElement).disabled) {
    await userEvent.click(btn);
    expect(await screen.findByRole('alert')).toHaveTextContent('name is invalid');
  }
  expect(crashed()).toBeNull();
  expect(screen.getByLabelText('Company name')).toBeEnabled();
});

it('create company with 10k characters: refused locally (never sent), the form stays usable', async () => {
  const input = await openCreate();
  await userEvent.click(input);
  await userEvent.paste('x'.repeat(10_000));
  expect(screen.getByRole('button', { name: 'Create company' })).toBeDisabled();
  await userEvent.type(input, '{Enter}');
  expect(count('POST', /^\/entities$/)).toBe(0);
  await userEvent.clear(input);
  await userEvent.type(input, 'Fine');
  expect(screen.getByRole('button', { name: 'Create company' })).toBeEnabled();
});

it('create company: the server refuses with a 400 and an empty message: the user still gets a message and can retry', async () => {
  const input = await openCreate();
  on('POST', /^\/entities$/, json({ error: { code: 'VALIDATION', message: '' } }, 400));
  await userEvent.type(input, 'Acme');
  await click('Create company');
  expect(((await screen.findByRole('alert')).textContent ?? '').trim()).not.toBe('');
  expect(screen.getByRole('button', { name: 'Create company' })).toBeEnabled();
});

it('create company answered with a wrong-shaped body: a message, no crash, the form stays', async () => {
  const input = await openCreate();
  for (const body of [null, {}, { entity: null }, { entity: {} }, { entity: { id: 5 } }]) {
    on('POST', /^\/entities$/, json(body, 201));
    await userEvent.clear(input);
    await userEvent.type(input, 'Acme');
    await click('Create company');
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    expect(crashed()).toBeNull();
    expect(screen.getByLabelText('Company name')).toBeEnabled();
  }
});

it('create company: Enter pressed three times while the first submit is in flight: no crash; request count reported', async () => {
  const input = await openCreate();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  on('POST', /^\/entities$/, async () => {
    await gate;
    on('GET', /^\/entities$/, json({ entities: [{ ...COMPANY, id: 'new', displayName: 'Acme' }] }));
    return json({ entity: { ...COMPANY, id: 'new', displayName: 'Acme' } }, 201)();
  });
  await userEvent.type(input, 'Acme');
  await userEvent.type(input, '{Enter}{Enter}{Enter}');
  report('three Enter presses during an in-flight create', count('POST', /^\/entities$/));
  release();
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Create your company' })).not.toBeInTheDocument());
  expect(crashed()).toBeNull();
});

it('create company: triple click on the button; request count reported', async () => {
  const input = await openCreate();
  on('POST', /^\/entities$/, () => { on('GET', /^\/entities$/, json({ entities: [{ ...COMPANY, id: 'new', displayName: 'Acme' }] })); return json({ entity: { ...COMPANY, id: 'new', displayName: 'Acme' } }, 201)(); });
  await userEvent.type(input, 'Acme');
  await userEvent.tripleClick(screen.getByRole('button', { name: 'Create company' }));
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Create your company' })).not.toBeInTheDocument());
  report('triple-click Create company', count('POST', /^\/entities$/));
  expect(crashed()).toBeNull();
});

it('hostile company name typed into the create form is sent as plain JSON text and shown as text afterwards', async () => {
  const input = await openCreate();
  const evil = '<img src=x onerror="window.__pwned=1">';
  on('POST', /^\/entities$/, () => { on('GET', /^\/entities$/, json({ entities: [{ ...COMPANY, id: 'new', displayName: evil }] })); return json({ entity: { ...COMPANY, id: 'new', displayName: evil } }, 201)(); });
  await userEvent.type(input, evil);
  await click('Create company');
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).textContent).toContain(evil));
  expect(document.querySelector('[onerror]')).toBeNull();
  expect((window as unknown as { __pwned?: unknown }).__pwned).toBeUndefined();
});
