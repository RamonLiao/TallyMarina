// WHY: a period whose anchor waits for a second signer is neither open nor anchored. The cockpit must say so next to
// the status, and must not say it when nothing waits (a chip that is always there is noise).
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CloseCockpit } from './CloseCockpit';

const { cockpit } = vi.hoisted(() => ({ cockpit: { pendingReview: false as boolean | undefined } }));
vi.mock('../../data/useCloseCockpit', () => ({
  useCloseCockpit: () => ({
    data: {
      lights: [{ key: 'je', status: 'green', label: 'JE', real: true }], status: 'OPEN', anchored: false, staleAnchor: false, closeable: true,
      reopenCount: 0, restatementReason: null, reasonCode: null, anchorStaleness: null, pendingReview: cockpit.pendingReview,
    },
    loading: false, error: undefined, refetch: vi.fn(),
  }),
}));
vi.mock('../../app/WorkspaceContext', () => ({ useWorkspace: () => ({ setWorkspace: vi.fn() }) }));
vi.mock('../../app/EntityContext', () => ({ useEntityCtx: () => ({ setStep: vi.fn(), periodId: '2026-06' }) }));

describe('awaiting review chip', () => {
  it('shows "Awaiting review" in the period ribbon, after the status chip, when a snapshot of the period is pending review', () => {
    cockpit.pendingReview = true;
    const { container } = render(<CloseCockpit entityId="e1" />);
    const chip = screen.getByText('Awaiting review');
    expect(chip).toHaveClass('review-chip');
    const ribbon = container.querySelector('.period-ribbon')!;
    expect(ribbon).toContainElement(chip);
    expect(Array.from(ribbon.children).indexOf(chip)).toBeGreaterThan(Array.from(ribbon.children).indexOf(screen.getByText('Active')));
  });

  it('shows nothing when no snapshot waits (false), and tolerates an older server that does not send the field', () => {
    cockpit.pendingReview = false;
    const first = render(<CloseCockpit entityId="e1" />);
    expect(screen.queryByText('Awaiting review')).toBeNull();
    first.unmount();
    cockpit.pendingReview = undefined;
    render(<CloseCockpit entityId="e1" />);
    expect(screen.queryByText('Awaiting review')).toBeNull();
  });
});
