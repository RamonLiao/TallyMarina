// WHY: "Awaiting review" must appear right after Submit and go away right after the approval that anchors or a
// Withdraw, without a remount; a stale chip above "Anchored on-chain" contradicts the screen.
import { it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { CloseCockpit } from './CloseCockpit';
import { notifyChainActionDone } from '../../data/cockpitSignal';
import * as endpoints from '../../api/endpoints';

vi.mock('../../app/WorkspaceContext', () => ({ useWorkspace: () => ({ setWorkspace: vi.fn() }) }));
vi.mock('../../app/EntityContext', () => ({ useEntityCtx: () => ({ setStep: vi.fn(), periodId: '2026-06' }) }));
afterEach(() => { vi.restoreAllMocks(); });

const cockpit = (pendingReview: boolean) => ({
  lights: [], status: 'OPEN', anchored: !pendingReview, staleAnchor: false, closeable: true, reopenCount: 0,
  restatementReason: null, reasonCode: null, anchorStaleness: null, pendingReview,
}) as never;

it('the chip follows chain actions: appears after submit, disappears after the anchoring approval and after a withdraw', async () => {
  const read = vi.spyOn(endpoints, 'getCloseCockpit').mockResolvedValue(cockpit(false));
  render(<CloseCockpit entityId="e1" />);
  await screen.findByText('Active');
  expect(screen.queryByText('Awaiting review')).toBeNull();
  for (const [pending, label] of [[true, 'submit'], [false, 'approval that anchors'], [true, 'submit again'], [false, 'withdraw']] as const) {
    read.mockResolvedValue(cockpit(pending));
    act(() => notifyChainActionDone('e1'));
    await waitFor(() => (pending ? expect(screen.getByText('Awaiting review')).toBeInTheDocument() : expect(screen.queryByText('Awaiting review')).toBeNull()), { timeout: 2000 });
    void label;
  }
});
