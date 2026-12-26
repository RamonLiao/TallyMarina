import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { AppProviders } from '../providers/AppProviders';
import App from '../App';
import * as endpoints from '../api/endpoints';
import { appQueryClient } from '../api/queryClient';
import { periodsBody } from './periodFixtures';

vi.mock('@mysten/dapp-kit-react/ui', () => ({
  ConnectButton: () => <button type="button">Connect Wallet</button>,
}));

// All real workspaces are now 'ready'. Inject a synthetic 'soon-test' workspace so
// the EmptyState gating test remains live without depending on live registry state.
// WorkspaceContent routes by id (not status); 'soon-test' has no explicit branch,
// so it falls through to the EmptyState "coming soon" render.
vi.mock('../app/workspaces', () => ({
  WORKSPACES: [
    { id: 'close',          label: 'Close',          icon: '⚓', status: 'ready' },
    { id: 'exceptions',     label: 'Exceptions',     icon: '⚠', status: 'ready' },
    { id: 'reconciliation', label: 'Reconciliation', icon: '⚖', status: 'ready' },
    { id: 'audit',          label: 'Audit',          icon: '🔍', status: 'ready' },
    { id: 'policy',         label: 'Policy',         icon: '📐', status: 'ready' },
    { id: 'export',         label: 'Export',         icon: '📤', status: 'ready' },
    { id: 'onboarding',     label: 'Onboarding',     icon: '🚢', status: 'ready' },
    { id: 'soon-test',      label: 'SoonTest',       icon: '🚧', status: 'soon' },
  ],
  isWorkspaceId: (v: string) =>
    ['close','exceptions','reconciliation','audit','policy','export','onboarding','soon-test'].includes(v),
}));

// The company gate hides every workspace until the account has a selected company, so the shell needs one.
async function renderApp() {
  appQueryClient.clear();
  vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody());
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([
    { id: 'e1', displayName: 'Acme', chainObjectId: null, originalPackageId: null },
  ]);
  const view = render(<AppProviders><MemoryRouter><App /></MemoryRouter></AppProviders>);
  await waitFor(() => expect((screen.getByLabelText('Company') as HTMLSelectElement).value).toBe('e1'));
  await screen.findByRole('button', { name: /^Accounting month:/ }); // the workspace mounts once the month is known
  return view;
}

it('starts in the Close workspace showing the step rail', async () => {
  await renderApp();
  expect(screen.getByLabelText('Close-the-period progress')).toBeInTheDocument();
});

it('switching to a soon workspace shows EmptyState and HIDES the close step rail', async () => {
  await renderApp();
  // The test injects a synthetic 'soon-test' workspace; all real workspaces are now 'ready'.
  // 'soon-test' has no branch in WorkspaceContent so it falls through to EmptyState.
  await userEvent.click(screen.getByRole('button', { name: /SoonTest/ }));
  expect(screen.getByText(/coming soon/i)).toBeInTheDocument();
  // Why this matters: an empty workspace must not leak the previous workspace's content.
  expect(screen.queryByLabelText('Close-the-period progress')).not.toBeInTheDocument();
});

it('switching back to Close restores the step rail', async () => {
  await renderApp();
  await userEvent.click(screen.getByRole('button', { name: /Audit/ }));
  await userEvent.click(screen.getByRole('button', { name: /Close/ }));
  expect(screen.getByLabelText('Close-the-period progress')).toBeInTheDocument();
});

it('GuardrailBanner persists across workspaces (AI-no-posting governance always visible)', async () => {
  await renderApp();
  await userEvent.click(screen.getByRole('button', { name: /Policy/ }));
  // GuardrailBanner is a role="note" element; scope the assertion to it (not any /AI/ text
  // on the page) so this proves the banner itself persists, not an incidental match.
  const banner = screen.getByRole('note', { name: /no posting authority/i });
  expect(banner).toHaveTextContent(/AI suggestions only/i);
});

it('rapid workspace switching leaves no stale content', async () => {
  await renderApp();
  for (const name of [/Exceptions/, /Export/, /Onboarding/, /Close/]) {
    await userEvent.click(screen.getByRole('button', { name }));
  }
  expect(screen.getByLabelText('Close-the-period progress')).toBeInTheDocument();
});
