// WHY: the step-by-step close flow is collapsed by default. Going to the anchor step from the navigation (a proposal
// waiting for approval) must open it, or the person lands on a page with nothing visible.
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { AppProviders } from './providers/AppProviders';
import App from './App';
import * as endpoints from './api/endpoints';
import { appQueryClient } from './api/queryClient';
import { chainView, meSigner, otherSigner, proposal } from './test/chainFixtures';
import { periodsBody } from './test/periodFixtures';

vi.mock('@mysten/dapp-kit-react/ui', () => ({ ConnectButton: () => <button type="button">Connect Wallet</button> }));
vi.mock('./data/useCloseCockpit', () => ({
  useCloseCockpit: () => ({
    data: { entityId: 'e1', period: '2026-06', status: 'OPEN', closeable: true, lights: [], reopenCount: 0, staleAnchor: false, pendingReview: true },
    loading: false, error: undefined, refetch: vi.fn(),
  }),
}));

it('choosing an anchor proposal in the navigation opens the collapsed close flow on the anchor step', async () => {
  appQueryClient.clear();
  vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody());
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([{ id: 'e1', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' }]);
  vi.spyOn(endpoints, 'getChainView').mockResolvedValue(chainView({
    signers: [meSigner(), otherSigner()], anchorThreshold: 2, anchorVotesNeeded: 2,
    proposals: [proposal({
      id: '7', iCanApprove: true,
      action: { kind: 'anchor', manifestHash: '0xMH', merkleRoot: '0xMR', periodId: '2026-06', baseSeq: 0, supersedesSeq: 0, snapshotId: 's1' },
    })],
  }));
  vi.spyOn(endpoints, 'getJournal').mockResolvedValue([]);
  vi.spyOn(endpoints, 'getAnchors').mockResolvedValue({ anchors: [], inclusionProof: null });
  render(<AppProviders><MemoryRouter><App /></MemoryRouter></AppProviders>);
  const details = await waitFor(() => {
    const d = document.querySelector('details.close-steps-secondary') as HTMLDetailsElement | null;
    if (!d) throw new Error('flow not rendered');
    return d;
  });
  expect(details.open).toBe(false);
  await userEvent.click(await screen.findByRole('button', { name: '1 proposal waiting for you' }));
  await userEvent.click(screen.getByRole('button', { name: /^Approve: anchor 2026-06/ }));
  await waitFor(() => expect(details.open).toBe(true));
  expect(await screen.findByText('Awaiting your review')).toBeInTheDocument();
  await waitFor(() => expect(document.getElementById('anchor-step-title')).toHaveFocus());
});
