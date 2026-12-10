import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as endpoints from '../../api/endpoints';
import { createAppQueryClient } from '../../api/queryClient';
import { EntityProvider, useEntityCtx } from '../../app/EntityContext';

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
import { THIRD_ADDRESS, notEnabledView, proposal, twoSignerView, type Spy } from '../../test/chainFixtures';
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

describe('switching the company resets the on-chain signers panel', () => {
  // WHY: proposal ids are small per-chain numbers. Without a reset, a confirm box opened for company X's proposal #1
  // would reattach to company Y's proposal #1, and one click would sign for a company the user never chose to act on.
  const X = { id: 'e1', displayName: 'Acme', chainObjectId: '0xchainx', originalPackageId: null };
  const Y = { id: 'e2', displayName: 'Bolt', chainObjectId: '0xchainy', originalPackageId: null };
  const addProposal = (email: string) => twoSignerView({
    proposals: [proposal({ id: '1', action: { kind: 'addSigner', address: THIRD_ADDRESS, memberAccountId: 'a-new', memberEmail: email }, iCanApprove: true })],
  });
  let prepare: Spy;
  let execute: Spy;
  function Switcher() {
    const { entity, setEntity } = useEntityCtx();
    useEffect(() => { if (!entity) setEntity(X); }, [entity, setEntity]);
    return <button type="button" onClick={() => setEntity(Y)}>switch to Bolt</button>;
  }
  function mountSwitchable() {
    const qc = createAppQueryClient({ retry: false });
    render(
      <QueryClientProvider client={qc}>
        <EntityProvider>
          <StubSigningCredentialProvider><Switcher /><SettingsWorkspace /></StubSigningCredentialProvider>
        </EntityProvider>
      </QueryClientProvider>,
    );
  }
  const rowButton = (verb: string, email: string) => screen.findByRole('button', { name: new RegExp(`^${verb} proposal: Add ${email}`) });
  beforeEach(() => {
    vi.spyOn(endpoints, 'listMembers').mockResolvedValue({ members: [], invitations: [] });
    vi.spyOn(endpoints, 'listAddresses').mockResolvedValue([]);
    vi.spyOn(endpoints, 'getMe').mockResolvedValue({ account: { id: 'a-me', email: 'me@x.co' }, credentials: [] });
    vi.spyOn(endpoints, 'getChainView').mockImplementation(async (id: string) => addProposal(id === 'e1' ? 'x-new@x.co' : 'y-new@x.co'));
    prepare = vi.spyOn(endpoints, 'prepareChainTx').mockResolvedValue({ bytes: 'BYTES', digest: 'DIGEST' });
    execute = vi.spyOn(endpoints, 'executeChainTx').mockResolvedValue({ status: 'SUBMITTED' });
  });

  it('a confirm box open on X\'s proposal #1 is gone after switching to Y (which also has a #1); nothing is prepared', async () => {
    mountSwitchable();
    await userEvent.click(await rowButton('Approve', 'x-new@x.co'));
    expect(screen.getByRole('group', { name: /^Sign with / })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'switch to Bolt' }));
    expect(await rowButton('Approve', 'y-new@x.co')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: /^Sign with / })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign and approve' })).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('a success line from X does not show under Y', async () => {
    execute.mockResolvedValue({ status: 'SUCCEEDED', chain: addProposal('x-new@x.co'), anchor: null });
    mountSwitchable();
    await userEvent.click(await rowButton('Approve', 'x-new@x.co'));
    await userEvent.click(screen.getByRole('button', { name: 'Sign and approve' }));
    expect(await screen.findByText('Approved.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'switch to Bolt' }));
    await rowButton('Approve', 'y-new@x.co');
    expect(screen.queryByText('Approved.')).toBeNull();
  });
});

it('renders a company name containing markup as text', async () => {
  vi.spyOn(endpoints, 'listMembers').mockResolvedValue({ members: [], invitations: [] });
  vi.spyOn(endpoints, 'listAddresses').mockResolvedValue([]);
  vi.spyOn(endpoints, 'getMe').mockResolvedValue({ account: { id: 'a-me', email: 'me@x.co' }, credentials: [] });
  const { container } = renderSettings(<SettingsWorkspace />, 'e1', '<img src=x onerror=alert(1)>');
  expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  expect(container.querySelector('img')).toBeNull();
});
