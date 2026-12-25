import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { EntityProvider } from '../../app/EntityContext';
import { WorkspaceProvider } from '../../app/WorkspaceContext';

vi.mock('@mysten/dapp-kit-react/ui', () => ({
  ConnectButton: () => <button type="button">Connect Wallet</button>,
}));
vi.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    status: 'authenticated', account: { id: 'acc-1', email: 'ada@example.com' },
    login: vi.fn(), logout: vi.fn(),
  }),
}));
vi.mock('../../api/hooks', () => ({
  useEntities: () => ({
    data: [
      { id: 'acme', displayName: 'Acme Pilot', chainObjectId: '0x1', originalPackageId: '0x3' },
    ],
    isLoading: false,
  }),
}));

// PendingApprovals reads the chain view and the signing credential; its own tests cover it. Here: where it sits.
vi.mock('./PendingApprovals', () => ({ PendingApprovals: () => <div data-testid="approvals" /> }));

import { TopBar } from './TopBar';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

function renderTopBar() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <EntityProvider>
          <WorkspaceProvider><TopBar /></WorkspaceProvider>
        </EntityProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it('renders the brand name and the account menu, not the wallet connect button', () => {
  renderTopBar();
  expect(screen.getByText('TallyMarina')).toBeInTheDocument();
  expect(screen.getByText('ada@example.com')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  expect(screen.queryByText('Connect Wallet')).toBeNull();
});

it('renders an entity selector populated from useEntities', () => {
  renderTopBar();
  const select = screen.getByLabelText('Company') as HTMLSelectElement;
  expect(select).toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'Acme Pilot' })).toBeInTheDocument();
});

it('keeps the wallet inside a .wallet-slot stacking context', () => {
  const { container } = renderTopBar();
  expect(container.querySelector('.wallet-slot')).not.toBeNull();
});

it('exposes a workspaces menu toggle for narrow viewports', () => {
  renderTopBar();
  expect(screen.getByRole('button', { name: /open workspaces menu/i })).toBeInTheDocument();
});

it('still renders the desktop wallet slot in the header', () => {
  // WHY: the wallet is hidden on mobile by CSS, not unmounted. jsdom applies
  // no media queries, so this asserts the element survives — the 390px
  // browser pass (Task 6) is what proves it is actually hidden.
  const { container } = renderTopBar();
  expect(container.querySelector('.topbar-wallet')).not.toBeNull();
});

it('mounts the pending approvals between the company/period context and the wallet slot', () => {
  // WHY: on narrow screens the approvals ride on row 1 next to the brand through CSS order; the DOM order is the
  // reading and tab order everywhere else.
  const { container } = renderTopBar();
  const order = Array.from(container.querySelectorAll('.topbar-context, [data-testid="approvals"], .wallet-slot'));
  expect(order.map((el) => el.getAttribute('data-testid') ?? el.className.split(' ')[0])).toEqual(['topbar-context', 'approvals', 'wallet-slot']);
});
