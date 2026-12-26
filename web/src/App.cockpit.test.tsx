// WHY: the close landing is now the cockpit, not the linear step flow;
// StepRail is secondary. This test proves CloseCockpit renders as the primary
// landing when activeWorkspace === 'close' (the default).
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { AppProviders } from './providers/AppProviders';
import App from './App';
import * as endpoints from './api/endpoints';
import { appQueryClient } from './api/queryClient';
import { periodsBody } from './test/periodFixtures';

vi.mock('@mysten/dapp-kit-react/ui', () => ({
  ConnectButton: () => <button type="button">Connect Wallet</button>,
}));

// Mock useCloseCockpit so no real fetch is issued; returns a minimal cockpit payload.
vi.mock('./data/useCloseCockpit', () => ({
  useCloseCockpit: () => ({
    data: {
      entityId: 'test-entity',
      period: '2024-03',
      status: 'OPEN',
      closeable: true,
      lights: [],
      reopenCount: 0,
      staleAnchor: false,
    },
    loading: false,
    error: undefined,
    refetch: vi.fn(),
  }),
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

it('close workspace renders the cockpit verdict as the primary landing', async () => {
  // WorkspaceProvider starts with activeWorkspace='close' (the default).
  await renderApp();
  // CloseCockpit renders a <p role="status" aria-live="polite"> with the verdict.
  expect(screen.getByRole('status')).toBeInTheDocument();
});
