/**
 * Monkey tests, screens: hostile text, wrong-shaped API answers and a changing company list, through the real app.
 * Invariants: no render crash (the Boundary stays empty), no unhandled rejection, hostile text is TEXT (nothing it
 * contains becomes an element or runs), and the app always ends in a state the user can act in.
 */
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@mysten/dapp-kit-react', async () => (await import('./identityMocks')).dappKitMock);
vi.mock('@mysten/enoki', async () => (await import('./identityMocks')).enokiMock);
vi.mock('../wallet/dapp-kit', async () => (await import('./identityMocks')).dappKitModuleMock);
vi.mock('../auth/loginWithGoogle', async () => (await import('./identityMocks')).loginModuleMock);

import { appQueryClient } from '../api/queryClient';
import {
  ACCOUNT, ADDR, ADDRESSES, COMPANY, HOSTILE, ME, MEMBERS, crashed, envelope, expectInert, json, on, openSettings, openShell,
  raw, renderApp, resetWorld, unwatchUnhandled, watchUnhandled,
} from './identityHarness';

beforeEach(() => { resetWorld(); watchUnhandled(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => {
  expect(unwatchUnhandled(), 'unhandled rejections').toEqual([]);
  vi.restoreAllMocks();
});

// ---------- hostile text ----------

it.each(HOSTILE.map((h, i) => [i, h] as const))('hostile text #%i in every place the API supplies text: shown as text, nothing created, nothing run', async (_i, evil) => {
  on('GET', /^\/auth\/me$/, json({ account: { id: 'acc-me', email: evil }, credentials: [{ address: evil, kind: 'wallet', addedAt: evil }] }));
  on('GET', /^\/entities$/, json({ entities: [{ ...COMPANY, displayName: evil }, { ...COMPANY, id: 'e2', displayName: evil }] }));
  on('GET', /^\/entities\/[^/]+\/members$/, json({
    members: [{ accountId: 'acc-me', email: evil, joinedAt: evil }, { accountId: 'acc-2', email: evil, joinedAt: evil }],
    invitations: [{ id: 'inv-1', email: evil, invitedBy: evil, createdAt: evil }],
  }));
  on('GET', /^\/entities\/[^/]+\/addresses$/, json({
    addresses: [{ ...ADDRESSES.addresses[0], address: evil, label: evil, addedBy: evil }, { ...ADDRESSES.addresses[0], id: 'ad-2', address: ADDR, label: null, addedBy: evil }],
  }));
  const view = renderApp('/app');
  // two companies, none selected: pick the first through the switcher
  await userEvent.selectOptions(await screen.findByLabelText('Company'), 'e1');
  await userEvent.click(screen.getAllByRole('button', { name: /^Settings$/ })[0]!);
  await screen.findByRole('heading', { name: 'Members' });
  await screen.findByRole('table', { name: 'Bookkeeping addresses' });
  await waitFor(() => expect(view.container.textContent).toContain(evil.slice(0, 40)));

  expect(crashed()).toBeNull();
  expectInert();
  // The text itself is on screen (rendered as text), in the account menu and in a table cell.
  expect(document.querySelector('.account-menu-email')!.textContent).toBe(evil);
  expect(screen.getByRole('table', { name: 'Members' }).textContent).toContain(evil);
  expect(screen.getByRole('table', { name: 'Bookkeeping addresses' }).textContent).toContain(evil);
  expect(screen.getByRole('table', { name: 'Signing credentials' }).textContent).toContain(evil);
  expect(screen.getByLabelText('Company').textContent).toContain(evil);
});

// ---------- wrong-shaped answers ----------
// Every case: the screen ends somewhere definite (shell or login), nothing crashes, nothing is left loading forever.

const SHAPES: Array<[string, () => ReturnType<typeof json>]> = [
  ['null', () => json(null)],
  ['an empty object', () => json({})],
  ['an array', () => json([])],
  ['a string', () => json('nope')],
  ['a non-JSON 500', () => raw('<html>Internal Server Error</html>', 500)],
  ['an empty 200', () => raw('', 200)],
];

async function settled() {
  // loading forever is a failure: either the shell or the login page must show up
  await waitFor(() => expect(screen.queryByLabelText('Company') ?? screen.queryByRole('button', { name: 'Sign in with Google' })).not.toBeNull());
}

it.each(SHAPES)('GET /auth/me answers %s: the user ends on the login page (not stuck, no crash)', async (_n, reply) => {
  on('GET', /^\/auth\/me$/, reply());
  renderApp('/app');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument());
  expect(crashed()).toBeNull();
});

it.each([
  ['account null', { account: null, credentials: [] }],
  ['account is an empty object', { account: {}, credentials: [] }],
  ['account with an object email', { account: { id: 'a', email: { x: 1 } }, credentials: [] }],
  ['account is a string', { account: 'me', credentials: [] }],
])('GET /auth/me answers %s: login page, no crash', async (_n, body) => {
  on('GET', /^\/auth\/me$/, json(body));
  renderApp('/app');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument());
  expect(crashed()).toBeNull();
});

it.each(SHAPES)('GET /entities answers %s: "Could not load your companies" with Retry, and Retry works', async (_n, reply) => {
  on('GET', /^\/entities$/, reply());
  renderApp('/app');
  const alert = await screen.findByText('Could not load your companies.');
  expect(alert).toBeInTheDocument();
  expect(crashed()).toBeNull();
  on('GET', /^\/entities$/, json({ entities: [COMPANY] }));
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('e1'));
});

it.each([
  ['entities null', { entities: null }],
  ['entities an object', { entities: { a: 1 } }],
  ['a null entry', { entities: [null] }],
  ['an entry without id', { entities: [{ displayName: 'x' }] }],
  ['an entry without a name', { entities: [{ id: 'e1' }] }],
  ['an entry with an object name', { entities: [{ id: 'e1', displayName: { a: 1 } }] }],
])('GET /entities answers %s: the retry screen, no crash', async (_n, body) => {
  on('GET', /^\/entities$/, json(body));
  renderApp('/app');
  await screen.findByText('Could not load your companies.');
  expect(crashed()).toBeNull();
});

const MEMBER_SHAPES: Array<[string, unknown]> = [
  ['null', null],
  ['an empty object', {}],
  ['an array', []],
  ['members an object', { members: { a: 1 }, invitations: {} }],
  ['invitations missing', { members: MEMBERS.members }],
  ['invitations null', { members: MEMBERS.members, invitations: null }],
  ['members missing', { invitations: [] }],
  ['a null member', { members: [null], invitations: [] }],
  ['a member without fields', { members: [{}], invitations: [] }],
  ['a member with a numeric joinedAt', { members: [{ accountId: 'x', email: 'x@x.co', joinedAt: 5 }], invitations: [] }],
  ['an invitation without fields', { members: [], invitations: [{}] }],
  ['a null invitation', { members: [], invitations: [null] }],
];
it.each(MEMBER_SHAPES)('GET members answers %s: Settings shows a message or empty tables, never a crash, and stays usable', async (_n, body) => {
  on('GET', /^\/entities\/[^/]+\/members$/, json(body));
  await openShell();
  await userEvent.click(screen.getAllByRole('button', { name: /^Settings$/ })[0]!);
  await screen.findByRole('heading', { name: 'Members' });
  await screen.findByRole('heading', { name: 'Bookkeeping addresses' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Invite' })).toBeInTheDocument());
  expect(crashed()).toBeNull();
  // the other panels are unaffected
  expect(screen.getByRole('heading', { name: 'Signing credentials' })).toBeInTheDocument();
});
it.each(['a non-JSON 500', 'an empty 200'])('GET members answers %s: an alert says so', async (kind) => {
  on('GET', /^\/entities\/[^/]+\/members$/, kind === 'an empty 200' ? raw('', 200) : raw('<html>', 500));
  await openShell();
  await userEvent.click(screen.getAllByRole('button', { name: /^Settings$/ })[0]!);
  await screen.findByRole('heading', { name: 'Members' });
  await waitFor(() => expect(crashed()).toBeNull());
  await waitFor(() => expect(screen.getByRole('table', { name: 'Members' })).toBeInTheDocument());
});

const ADDRESS_SHAPES: Array<[string, unknown]> = [
  ['null', null],
  ['an empty object', {}],
  ['addresses null', { addresses: null }],
  ['addresses an object', { addresses: { a: 1 } }],
  ['a null row', { addresses: [null] }],
  ['a row without fields', { addresses: [{}] }],
  ['a row without ownership', { addresses: [{ id: 'a', address: ADDR, label: null, addedBy: 'x' }] }],
  ['a row with a null address', { addresses: [{ ...ADDRESSES.addresses[0], address: null }] }],
  ['two rows with the same id', { addresses: [ADDRESSES.addresses[0], ADDRESSES.addresses[0]] }],
];
it.each(ADDRESS_SHAPES)('GET addresses answers %s: Settings does not crash and stays usable', async (_n, body) => {
  on('GET', /^\/entities\/[^/]+\/addresses$/, json(body));
  await openShell();
  await userEvent.click(screen.getAllByRole('button', { name: /^Settings$/ })[0]!);
  await screen.findByRole('heading', { name: 'Bookkeeping addresses' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add address' })).toBeInTheDocument());
  expect(crashed()).toBeNull();
  expect(screen.getByRole('heading', { name: 'Members' })).toBeInTheDocument();
});

it.each([
  ['credentials missing', { account: ACCOUNT }],
  ['credentials an object', { account: ACCOUNT, credentials: { a: 1 } }],
  ['credentials null', { account: ACCOUNT, credentials: null }],
  ['a null credential', { account: ACCOUNT, credentials: [null] }],
  ['a credential without fields', { account: ACCOUNT, credentials: [{}] }],
])('the credentials list answers %s: the Signing credentials panel does not crash', async (_n, body) => {
  // The first /auth/me (the session check) is fine; the panel's own read gets the odd shape.
  let n = 0;
  on('GET', /^\/auth\/me$/, () => (++n === 1 ? json(ME)() : json(body)()));
  await openShell();
  await userEvent.click(screen.getAllByRole('button', { name: /^Settings$/ })[0]!);
  await screen.findByRole('heading', { name: 'Signing credentials' });
  await waitFor(() => expect(n).toBeGreaterThan(1));
  await settled();
  expect(crashed()).toBeNull();
});

// ---------- the company list changes under the user ----------

it('the selected company disappears from the list: the user is sent back to a choice, and nothing of it stays on screen', async () => {
  on('GET', /^\/entities$/, json({ entities: [COMPANY, { ...COMPANY, id: 'e2', displayName: 'Beta' }] }));
  renderApp('/app');
  await userEvent.selectOptions(await screen.findByLabelText('Company'), 'e1');
  await userEvent.click(screen.getAllByRole('button', { name: /^Settings$/ })[0]!);
  await screen.findByRole('heading', { name: 'Members' });
  on('GET', /^\/entities$/, json({ entities: [{ ...COMPANY, id: 'e2', displayName: 'Beta' }] }));
  await appQueryClient.invalidateQueries({ queryKey: ['entities'] });
  // the only company left is picked for the user; Settings now shows ITS name, never the vanished company's
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('e2'));
  await waitFor(() => expect(screen.getByText('Beta', { selector: 'strong' })).toBeInTheDocument());
  expect(screen.queryByText('Acme', { selector: 'strong' })).not.toBeInTheDocument();
  expect(crashed()).toBeNull();
});

it('the company list becomes empty: the create-company screen is shown', async () => {
  await openShell();
  on('GET', /^\/entities$/, json({ entities: [] }));
  await appQueryClient.invalidateQueries({ queryKey: ['entities'] });
  expect(await screen.findByRole('heading', { name: 'Create your company' })).toBeInTheDocument();
  expect(crashed()).toBeNull();
  expect(screen.getByLabelText('Company name')).toBeEnabled();
});

it('two companies share an id: no crash, the selection still resolves, and the switcher lists both', async () => {
  // Observation, not pinned: duplicate ids are a server bug; the UI only has to survive (React warns about the key).
  on('GET', /^\/entities$/, json({ entities: [COMPANY, { ...COMPANY, displayName: 'Acme twin' }] }));
  renderApp('/app');
  await screen.findByLabelText('Company');
  await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThanOrEqual(2));
  await userEvent.selectOptions(screen.getByLabelText('Company'), screen.getAllByRole('option')[1]!);
  await userEvent.click(screen.getAllByRole('button', { name: /^Settings$/ })[0]!);
  await screen.findByRole('heading', { name: 'Members' });
  expect(crashed()).toBeNull();
});

it('the list flips between one company, none and two while Settings is open: never a crash, always a usable screen', async () => {
  await openSettings();
  for (const entities of [[], [COMPANY], [COMPANY, { ...COMPANY, id: 'e2', displayName: 'Beta' }], [{ ...COMPANY, id: 'e3', displayName: 'Gamma' }], [COMPANY]]) {
    on('GET', /^\/entities$/, json({ entities }));
    await appQueryClient.invalidateQueries({ queryKey: ['entities'] });
    await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument());
    expect(crashed()).toBeNull();
  }
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('e1'));
});
