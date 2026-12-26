// WHY: a failed cockpit re-read must leave the screen (and anything typed on it) in place, say so, and offer a retry.
import { it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CloseCockpit } from './CloseCockpit';
import { useCloseCockpit } from '../../data/useCloseCockpit';

vi.mock('../../data/useCloseCockpit', () => ({ useCloseCockpit: vi.fn() }));
vi.mock('../../app/WorkspaceContext', () => ({ useWorkspace: () => ({ setWorkspace: vi.fn() }) }));
vi.mock('../../app/EntityContext', () => ({ useEntityCtx: () => ({ setStep: vi.fn(), periodId: '2026-06' }) }));

const data = {
  lights: [], status: 'OPEN' as const, anchored: false, staleAnchor: false, closeable: false, reopenCount: 0,
  restatementReason: null, reasonCode: null, anchorStaleness: null, pendingReview: false,
};

it('shows the last known state, the error and a working retry', async () => {
  const refetch = vi.fn(async () => undefined);
  vi.mocked(useCloseCockpit).mockReturnValue({ data, loading: false, error: 'Failed to fetch', refetch });
  render(<CloseCockpit entityId="e1" />);
  expect(screen.getByText('Active')).toBeInTheDocument();
  expect(screen.getByText(/Could not refresh the close status/)).toHaveTextContent('Showing the last known state.');
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(refetch).toHaveBeenCalledTimes(1);
});

it('with nothing read yet it still offers a retry and does not claim a last known state', () => {
  vi.mocked(useCloseCockpit).mockReturnValue({ data: undefined, loading: false, error: 'close-cockpit 500', refetch: vi.fn() });
  render(<CloseCockpit entityId="e1" />);
  expect(screen.getByText('No cockpit data.')).toBeInTheDocument();
  expect(screen.getByText(/Could not refresh/)).not.toHaveTextContent('last known');
  expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
});
