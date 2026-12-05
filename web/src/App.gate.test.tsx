// WHY: the company gate decides what a signed-in person sees before any workspace. A flash of
// "Create your company" while the list is still loading would invite creating a duplicate company.
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppProviders } from './providers/AppProviders';
import { appQueryClient } from './api/queryClient';
import * as endpoints from './api/endpoints';
import App from './App';

vi.mock('@mysten/dapp-kit-react/ui', () => ({
  ConnectButton: () => <button type="button">Connect Wallet</button>,
}));
vi.mock('./data/useCloseCockpit', () => ({
  useCloseCockpit: () => ({ data: undefined, loading: true, error: undefined, refetch: vi.fn() }),
}));

const e = (id: string, displayName: string) => ({ id, displayName, chainObjectId: null, capObjectId: null, originalPackageId: null });

async function renderApp() {
  vi.spyOn(endpoints, 'getMe').mockResolvedValue({ account: { id: 'a-me', email: 'me@x.co' }, credentials: [] });
  const view = render(<AppProviders><MemoryRouter><App /></MemoryRouter></AppProviders>);
  await screen.findByText('me@x.co'); // let AuthProvider settle so its state update lands inside the test
  return view;
}

beforeEach(() => { appQueryClient.clear(); });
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
  await waitFor(() => expect((screen.getByLabelText('Entity') as HTMLSelectElement).value).toBe('e1'));
  expect(screen.queryByRole('heading', { name: 'Create your company' })).not.toBeInTheDocument();
});

it('with several companies and none selected it asks the user to pick one instead of guessing', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([e('e1', 'Acme'), e('e2', 'Beta')]);
  await renderApp();
  expect(await screen.findByText('Select a company')).toBeInTheDocument();
  expect((screen.getByLabelText('Entity') as HTMLSelectElement).value).toBe('');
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
  await waitFor(() => expect((screen.getByLabelText('Entity') as HTMLSelectElement).value).toBe('e1'));
  list.mockResolvedValue([]);
  await appQueryClient.invalidateQueries({ queryKey: ['entities'] });
  expect(await screen.findByRole('heading', { name: 'Create your company' })).toBeInTheDocument();
});
