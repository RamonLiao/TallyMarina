import { screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as endpoints from '../../api/endpoints';

vi.mock('@mysten/dapp-kit-react', () => ({
  useDAppKit: () => ({ signPersonalMessage: vi.fn(), connectWallet: vi.fn() }),
  useWallets: () => [],
  useCurrentAccount: () => null,
  useCurrentWallet: () => null,
}));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: () => false }));
vi.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({ account: { id: 'a-me', email: 'me@x.co' } }),
}));

import { renderSettings as renderSettingsBare } from './testUtils';
import { StubSigningCredentialProvider } from '../../signing/testUtils';
import { notEnabledView } from '../../test/chainFixtures';
import { SettingsWorkspace } from './SettingsWorkspace';

// Settings reads the signing credential (Credentials panel); a stub provider stands in for the wallet-backed one.
const renderSettings: typeof renderSettingsBare = (ui, ...rest) =>
  renderSettingsBare(<StubSigningCredentialProvider>{ui}</StubSigningCredentialProvider>, ...rest);

beforeEach(() => { vi.spyOn(endpoints, 'getChainView').mockResolvedValue(notEnabledView()); });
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

it('puts the On-chain signers panel between Members and the bookkeeping addresses', async () => {
  vi.spyOn(endpoints, 'listMembers').mockResolvedValue({ members: [], invitations: [] });
  vi.spyOn(endpoints, 'listAddresses').mockResolvedValue([]);
  vi.spyOn(endpoints, 'getMe').mockResolvedValue({ account: { id: 'a-me', email: 'me@x.co' }, credentials: [] });
  renderSettings(<SettingsWorkspace />);
  await screen.findByRole('button', { name: 'Enable on-chain anchoring' });
  const order = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
  expect(order).toEqual(['Members', 'On-chain signers', 'Bookkeeping addresses', 'Signing credentials']);
});

it('renders a company name containing markup as text', async () => {
  vi.spyOn(endpoints, 'listMembers').mockResolvedValue({ members: [], invitations: [] });
  vi.spyOn(endpoints, 'listAddresses').mockResolvedValue([]);
  vi.spyOn(endpoints, 'getMe').mockResolvedValue({ account: { id: 'a-me', email: 'me@x.co' }, credentials: [] });
  const { container } = renderSettings(<SettingsWorkspace />, 'e1', '<img src=x onerror=alert(1)>');
  expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  expect(container.querySelector('img')).toBeNull();
});
