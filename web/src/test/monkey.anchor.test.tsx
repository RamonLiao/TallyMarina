/**
 * Wallet rejection monkey test.
 *
 * WHY THIS MATTERS: a wallet rejection mid-anchor must be fail-closed: the execute call must NEVER be made if the user
 * rejects (or the wallet fails) the signature. If this protection were removed, the server would be asked to submit a
 * transaction nobody signed. Also: a double activation of the confirm must never start two prepares.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EntityProvider } from '../app/EntityContext';
import { WorkspaceProvider } from '../app/WorkspaceContext';
import * as endpoints from '../api/endpoints';
import { GOOGLE_CRED, StubSigningCredentialProvider } from '../signing/testUtils';
import { chainView } from './chainFixtures';

vi.mock('@mysten/dapp-kit-react', () => ({ useDAppKit: () => ({}), useWallets: () => [], useCurrentAccount: () => null }));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: () => false }));

import { AnchorStep } from '../steps/AnchorStep';
import { periodsBody } from './periodFixtures';

function setup(sign: () => Promise<{ signature: string }>) {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([{ id: 'acme:pilot-001', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' }]);
  vi.spyOn(endpoints, 'snapshot').mockResolvedValue({ id: 's1', periodId: '2026-06', manifestHash: '0xMH', merkleRoot: '0xMR', leafCount: 1, supersedesSeq: null, status: 'FROZEN' });
  vi.spyOn(endpoints, 'getChainView').mockResolvedValue(chainView());
  vi.spyOn(endpoints, 'getAnchors').mockResolvedValue({ anchors: [], inclusionProof: null });
  vi.spyOn(endpoints, 'getJournal').mockResolvedValue([]);
  vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody());
  const prepare = vi.spyOn(endpoints, 'prepareChainTx').mockResolvedValue({ bytes: 'BYTES', digest: 'DIGEST' });
  const execute = vi.spyOn(endpoints, 'executeChainTx');
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <EntityProvider><WorkspaceProvider>
        <StubSigningCredentialProvider available={[GOOGLE_CRED]} signSponsoredBytes={sign}><AnchorStep /></StubSigningCredentialProvider>
      </WorkspaceProvider></EntityProvider>
    </QueryClientProvider>,
  );
  return { prepare, execute };
}

async function toConfirm() {
  await userEvent.click(await screen.findByRole('button', { name: /freeze snapshot/i }));
  await userEvent.click(await screen.findByRole('button', { name: 'Anchor on-chain' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Sign and anchor' }));
}

it('wallet rejection mid-flow says nothing was submitted and never calls execute', async () => {
  const { execute } = setup(async () => { throw new Error('user rejected'); });
  await toConfirm();
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Signing was cancelled. Nothing was submitted.'));
  expect(execute).not.toHaveBeenCalled();
});

it('a wallet that fails (not a rejection) is a generic error and never calls execute', async () => {
  const { execute } = setup(async () => { throw new Error('socket hang up'); });
  await toConfirm();
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong. Try again.'));
  expect(execute).not.toHaveBeenCalled();
});

it('a wallet that returns an empty signature never reaches execute', async () => {
  const { execute } = setup(async () => ({ signature: '' }));
  await toConfirm();
  await screen.findByRole('alert');
  expect(execute).not.toHaveBeenCalled();
});

it('the step is usable again after a rejection: the same button can be pressed once more and prepares a second time', async () => {
  const { prepare } = setup(async () => { throw new Error('user rejected'); });
  await toConfirm();
  await screen.findByRole('alert');
  await userEvent.click(await screen.findByRole('button', { name: 'Anchor on-chain' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Sign and anchor' }));
  await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
});
