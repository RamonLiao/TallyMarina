import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { AppProviders } from './providers/AppProviders';
import App from './App';
import * as endpoints from './api/endpoints';
import { appQueryClient } from './api/queryClient';
import { WORKSPACES } from './app/workspaces';
import { periodsBody } from './test/periodFixtures';

// Mock ConnectButton — needs DAppKitProvider context; prevents unhandled rejection
vi.mock('@mysten/dapp-kit-react/ui', () => ({
  ConnectButton: () => <button type="button">Connect Wallet</button>,
}));

// The company gate hides every workspace until the account has a selected company, so the shell needs one.
async function renderApp() {
  appQueryClient.clear();
  vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody());
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([
    { id: 'e1', displayName: 'Acme', chainObjectId: null, originalPackageId: null },
  ]);
  const view = render(
    <AppProviders>
      <MemoryRouter>
        <App />
      </MemoryRouter>
    </AppProviders>
  );
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('e1'));
  return view;
}

it('renders the app shell inside the provider tree without throwing', async () => {
  await renderApp();
  expect(screen.getByLabelText('TallyMarina')).toBeInTheDocument();
});

it('renders the Audit workspace when the audit nav item is selected', async () => {
  await renderApp();
  await userEvent.click(screen.getByRole('button', { name: /Audit/ }));
  expect(screen.queryByText(/coming soon/i)).not.toBeInTheDocument();
});

it('export workspace is status ready in registry (not soon)', async () => {
  const exportEntry = WORKSPACES.find((w) => w.id === 'export');
  expect(exportEntry).toBeDefined();
  expect(exportEntry?.status).toBe('ready');
});

it('selecting Export workspace mounts ExportWorkspace and does not show generic EmptyState coming-soon', async () => {
  await renderApp();
  await userEvent.click(screen.getByRole('button', { name: /Export/ }));
  expect(screen.queryByText(/coming soon/i)).not.toBeInTheDocument();
  // ExportWorkspace renders an <h1>Export</h1> heading — confirms the real component mounted.
  expect(screen.getByRole('heading', { name: /^Export$/i })).toBeInTheDocument();
});
