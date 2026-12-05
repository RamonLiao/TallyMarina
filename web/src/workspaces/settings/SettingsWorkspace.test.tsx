import { screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as endpoints from '../../api/endpoints';

vi.mock('@mysten/dapp-kit-react', () => ({
  useDAppKit: () => ({ signPersonalMessage: vi.fn() }),
  useCurrentAccount: () => null,
  useCurrentWallet: () => null,
}));
vi.mock('@mysten/dapp-kit-react/ui', () => ({ ConnectButton: () => <button type="button">Connect Wallet</button> }));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: () => false }));
vi.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({ account: { id: 'a-me', email: 'me@x.co' } }),
}));

import { renderSettings } from './testUtils';
import { SettingsWorkspace } from './SettingsWorkspace';

afterEach(() => { vi.restoreAllMocks(); });

it('shows the three panels for the selected company', async () => {
  vi.spyOn(endpoints, 'listMembers').mockResolvedValue({ members: [], invitations: [] });
  vi.spyOn(endpoints, 'listAddresses').mockResolvedValue([]);
  vi.spyOn(endpoints, 'getMe').mockResolvedValue({ account: { id: 'a-me', email: 'me@x.co' }, credentials: [] });
  renderSettings(<SettingsWorkspace />);
  expect(await screen.findByRole('heading', { name: 'Members' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Bookkeeping addresses' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Signing credentials' })).toBeInTheDocument();
});

it('renders a company name containing markup as text', async () => {
  vi.spyOn(endpoints, 'listMembers').mockResolvedValue({ members: [], invitations: [] });
  vi.spyOn(endpoints, 'listAddresses').mockResolvedValue([]);
  vi.spyOn(endpoints, 'getMe').mockResolvedValue({ account: { id: 'a-me', email: 'me@x.co' }, credentials: [] });
  const { container } = renderSettings(<SettingsWorkspace />, 'e1', '<img src=x onerror=alert(1)>');
  expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  expect(container.querySelector('img')).toBeNull();
});
