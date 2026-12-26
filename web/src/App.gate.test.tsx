// WHY: the company gate decides what a signed-in person sees before any workspace. A flash of
// "Create your company" while the list is still loading would invite creating a duplicate company.
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiClientError } from './api/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppProviders } from './providers/AppProviders';
import { appQueryClient } from './api/queryClient';
import * as endpoints from './api/endpoints';
import App from './App';
import { periodsBody } from './test/periodFixtures';

vi.mock('@mysten/dapp-kit-react/ui', () => ({
  ConnectButton: () => <button type="button">Connect Wallet</button>,
}));
vi.mock('./data/useCloseCockpit', () => ({
  useCloseCockpit: () => ({ data: undefined, loading: true, error: undefined, refetch: vi.fn() }),
}));

const e = (id: string, displayName: string) => ({ id, displayName, chainObjectId: null, originalPackageId: null });

async function renderApp() {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue({ account: { id: 'a-me', email: 'me@x.co' }, credentials: [] });
  const view = render(<AppProviders><MemoryRouter><App /></MemoryRouter></AppProviders>);
  await screen.findByText('me@x.co'); // let AuthProvider settle so its state update lands inside the test
  return view;
}

beforeEach(() => { appQueryClient.clear(); vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody()); });
afterEach(() => { vi.restoreAllMocks(); });

it('shows CreateCompany when the account has no company', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([]);
  await renderApp();
  expect(await screen.findByRole('heading', { name: 'Create your company' })).toBeInTheDocument();
});

it('does not flash CreateCompany while the company list is still loading', async () => {
  let resolve!: (v: ReturnType<typeof e>[]) => void;
  vi.spyOn(endpoints, 'listEntities').mockReturnValue(new Promise((r) => { resolve = r; }));
  await renderApp();
  await new Promise((r) => setTimeout(r, 30));
  expect(screen.queryByRole('heading', { name: 'Create your company' })).not.toBeInTheDocument();
  expect(screen.getAllByText('Loading…').length).toBeGreaterThan(0);
  resolve([]);
  expect(await screen.findByRole('heading', { name: 'Create your company' })).toBeInTheDocument();
});

it('auto-selects the only company and shows the workspace, not CreateCompany', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([e('e1', 'Acme')]);
  await renderApp();
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('e1'));
  expect(screen.queryByRole('heading', { name: 'Create your company' })).not.toBeInTheDocument();
});

it('with several companies and none selected it asks the user to pick one instead of guessing', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([e('e1', 'Acme'), e('e2', 'Beta')]);
  await renderApp();
  expect(await screen.findByText('Select a company')).toBeInTheDocument();
  expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('');
});

it('reports a failed company list instead of showing CreateCompany', async () => {
  vi.spyOn(endpoints, 'listEntities').mockRejectedValue(new Error('network down'));
  await renderApp();
  // appQueryClient retries once after ~1s before the query settles as failed.
  expect(await screen.findByRole('alert', {}, { timeout: 4000 })).toHaveTextContent('Could not load your companies');
  expect(screen.queryByRole('heading', { name: 'Create your company' })).not.toBeInTheDocument();
});

it('a selected company that disappears from the refreshed list is dropped, so the user is not left on a company they can no longer read', async () => {
  const list = vi.spyOn(endpoints, 'listEntities').mockResolvedValue([e('e1', 'Acme')]);
  await renderApp();
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('e1'));
  list.mockResolvedValue([]);
  await appQueryClient.invalidateQueries({ queryKey: ['entities'] });
  expect(await screen.findByRole('heading', { name: 'Create your company' })).toBeInTheDocument();
});

// ---- losing access to a company is detected app-wide (a removed member gets 404 ENTITY_NOT_FOUND everywhere) ----
const gone = () => new ApiClientError('ENTITY_NOT_FOUND', 'no entity e1', 404);

it('a non-Settings query failing with 404 ENTITY_NOT_FOUND ends on CreateCompany when the refreshed list is empty, and the old company is gone from the page', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValueOnce([e('e1', 'Acme')]).mockResolvedValue([]);
  vi.spyOn(endpoints, 'listEvents').mockRejectedValue(gone());
  vi.spyOn(endpoints, 'getJournal').mockResolvedValue([]);
  await renderApp();
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('e1'));
  await userEvent.click(screen.getByRole('button', { name: /Audit/ }));
  // appQueryClient retries a failed query once (~1s) before the error reaches the cache.
  expect(await screen.findByRole('heading', { name: 'Create your company' }, { timeout: 5000 })).toBeInTheDocument();
  expect(screen.queryByText('Acme')).not.toBeInTheDocument();
});

it('a failing mutation with 404 ENTITY_NOT_FOUND is detected the same way', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValueOnce([e('e1', 'Acme')]).mockResolvedValue([]);
  vi.spyOn(endpoints, 'ingest').mockRejectedValue(gone());
  await renderApp();
  await userEvent.click(await screen.findByRole('button', { name: 'Ingest fixture' }));
  expect(await screen.findByRole('heading', { name: 'Create your company' }, { timeout: 5000 })).toBeInTheDocument();
  expect(screen.queryByText('Acme')).not.toBeInTheDocument();
});

it('with other companies left, the user is asked to pick one instead of staying on the lost company', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValueOnce([e('e1', 'Acme'), e('e2', 'Beta')]).mockResolvedValue([e('e2', 'Beta'), e('e3', 'Gamma')]);
  vi.spyOn(endpoints, 'ingest').mockRejectedValue(gone());
  await renderApp();
  await userEvent.selectOptions(await screen.findByLabelText('Company'), 'e1');
  await userEvent.click(await screen.findByRole('button', { name: 'Ingest fixture' }));
  expect(await screen.findByText('Select a company', {}, { timeout: 5000 })).toBeInTheDocument();
  expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('');
});

it("the lost company's cached queries are dropped, not kept for later", async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValueOnce([e('e1', 'Acme'), e('e2', 'Beta')]).mockResolvedValue([e('e2', 'Beta')]);
  vi.spyOn(endpoints, 'listEvents').mockResolvedValue([]);
  vi.spyOn(endpoints, 'getJournal').mockRejectedValue(gone());
  await renderApp();
  await userEvent.selectOptions(await screen.findByLabelText('Company'), 'e1');
  await userEvent.click(screen.getByRole('button', { name: /Audit/ }));
  await waitFor(() => expect(appQueryClient.getQueryCache().getAll().some((q) => q.queryKey.includes('e1'))).toBe(true));
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('e2'), { timeout: 5000 });
  expect(appQueryClient.getQueryCache().getAll().filter((q) => q.queryKey.includes('e1')).map((q) => q.queryKey)).toEqual([]);
});

it('a stale list fetch that was already in flight cannot keep a company the server just reported as lost', async () => {
  let resolveStale!: (l: ReturnType<typeof e>[]) => void;
  const list = vi.spyOn(endpoints, 'listEntities')
    .mockResolvedValueOnce([e('e1', 'Acme')])
    .mockReturnValueOnce(new Promise((r) => { resolveStale = r; })) // answered before the removal: still lists Acme
    .mockResolvedValue([]);
  vi.spyOn(endpoints, 'ingest').mockRejectedValue(gone());
  await renderApp();
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('e1'));
  void appQueryClient.invalidateQueries({ queryKey: ['entities'] });
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  await userEvent.click(await screen.findByRole('button', { name: 'Ingest fixture' }));
  await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
  resolveStale([e('e1', 'Acme')]);
  expect(await screen.findByRole('heading', { name: 'Create your company' }, { timeout: 5000 })).toBeInTheDocument();
  expect(screen.queryByText('Acme')).not.toBeInTheDocument();
});

// ---- the page heading: a gate view has exactly one level-1 heading and never the workspace's ----
// WHY: the workspace title ("Close") used to sit above the gate card, so a person with no company saw
// "Close" over "Create your company". One h1 per view also keeps the page outline honest for screen readers.
const h1s = () => screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent);
const WORKSPACE_TITLES = ['Close', 'Exceptions', 'Reconciliation', 'Audit', 'Reports', 'Policy', 'Export', 'Onboarding', 'Settings'];

it('with a company selected the one h1 is the workspace title', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([e('e1', 'Acme')]);
  await renderApp();
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('e1'));
  expect(h1s()).toEqual(['Close']);
});

it('with no company the one h1 is "Create your company" and no workspace title shows', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([]);
  await renderApp();
  await screen.findByRole('heading', { name: 'Create your company' });
  expect(h1s()).toEqual(['Create your company']);
  expect(h1s().filter((t) => WORKSPACE_TITLES.includes(t ?? ''))).toEqual([]);
});

it('with several companies and none selected the one h1 is "Select a company"', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([e('e1', 'Acme'), e('e2', 'Beta')]);
  await renderApp();
  await screen.findByText('Select a company');
  expect(h1s()).toEqual(['Select a company']);
});

it('a failed company list has the one h1 "Your companies" above its alert, and no workspace title', async () => {
  vi.spyOn(endpoints, 'listEntities').mockRejectedValue(new Error('network down'));
  await renderApp();
  expect(await screen.findByRole('alert', {}, { timeout: 4000 })).toHaveTextContent('Could not load your companies');
  expect(h1s()).toEqual(['Your companies']);
  // the heading is above the alert, not read out as part of it
  expect(screen.getByRole('alert')).not.toContainElement(screen.getByRole('heading', { level: 1 }));
});

it('the loading line carries no heading at all', async () => {
  vi.spyOn(endpoints, 'listEntities').mockReturnValue(new Promise(() => {}));
  await renderApp();
  await new Promise((r) => setTimeout(r, 30));
  expect(screen.queryAllByRole('heading', { level: 1 })).toEqual([]);
});

// ---- the switcher's wording ----
it('the switcher reads "Select company…" and is named "Company" while nothing is selected', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([e('e1', 'Acme'), e('e2', 'Beta')]);
  await renderApp();
  const select = await screen.findByRole('combobox', { name: 'Company' });
  expect(screen.getByRole('option', { name: 'Select company…' })).toBeInTheDocument();
  expect(screen.queryByLabelText('Entity')).toBeNull();
  expect((select as HTMLSelectElement).value).toBe('');
});
