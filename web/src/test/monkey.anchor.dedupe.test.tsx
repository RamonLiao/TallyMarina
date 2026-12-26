/**
 * Anchor dedupe regression.
 *
 * WHY THIS MATTERS: after the anchor lands, AnchorStep renders the freshly-made anchor immediately while useAnchors
 * refetches. Once the refetch lands, that same anchor (same id) is also in the fetched list; naively concatenating them
 * produces TWO React children with the same key, which React may drop or duplicate silently. The chain view must show
 * each on-chain anchor exactly once. Also covers the anchor the server hands back (no joined period/leaf fields).
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EntityProvider } from '../app/EntityContext';
import { WorkspaceProvider } from '../app/WorkspaceContext';
import * as endpoints from '../api/endpoints';
import { GOOGLE_ADDRESS, GOOGLE_CRED, StubSigningCredentialProvider } from '../signing/testUtils';
import { chainView } from './chainFixtures';

vi.mock('@mysten/dapp-kit-react', () => ({ useDAppKit: () => ({}), useWallets: () => [], useCurrentAccount: () => null }));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: () => false }));

import { AnchorStep } from '../steps/AnchorStep';
import { periodsBody } from './periodFixtures';

it('renders an anchor exactly once even after the refetch returns the same id', async () => {
  const made = {
    id: 'anchor-acme:pilot-001-6', snapshotId: 's1', seq: 6, link: 'bba6b582146c1afc', digest: '0xDIGEST',
    explorerUrl: 'https://suiscan.xyz/testnet/tx/0xDIGEST', anchoredAt: '2026-06-22T00:00:00Z',
    proposalId: '7', preparer: GOOGLE_ADDRESS, approvers: [GOOGLE_ADDRESS], legacy: false,
  };
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([{ id: 'acme:pilot-001', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' }]);
  vi.spyOn(endpoints, 'snapshot').mockResolvedValue({ id: 's1', periodId: '2026-06', manifestHash: '0xMH', merkleRoot: '0xMR', leafCount: 1, supersedesSeq: null, status: 'FROZEN' });
  vi.spyOn(endpoints, 'getChainView').mockResolvedValue(chainView());
  vi.spyOn(endpoints, 'prepareChainTx').mockResolvedValue({ bytes: 'BYTES', digest: 'DIGEST' });
  vi.spyOn(endpoints, 'executeChainTx').mockResolvedValue({ status: 'SUCCEEDED', chain: chainView(), anchor: made });
  // The refetch returns the SAME anchor the transaction produced: the collision case.
  vi.spyOn(endpoints, 'getAnchors').mockResolvedValue({ anchors: [{ ...made, merkleRoot: '0xMR', periodId: '2026-06', leafCount: 1 }], inclusionProof: null });
  vi.spyOn(endpoints, 'getJournal').mockResolvedValue([]);
  vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody());

  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <EntityProvider><WorkspaceProvider>
        <StubSigningCredentialProvider available={[GOOGLE_CRED]}><AnchorStep /></StubSigningCredentialProvider>
      </WorkspaceProvider></EntityProvider>
    </QueryClientProvider>,
  );

  await userEvent.click(await screen.findByRole('button', { name: /freeze snapshot/i }));
  await userEvent.click(await screen.findByRole('button', { name: 'Anchor on-chain' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Sign and anchor' }));

  await screen.findByRole('heading', { name: /anchored on-chain/i });
  await waitFor(() => expect(screen.getAllByText(/seq #6/i).length).toBe(1));
});
