// web/src/workspaces/close/ReopenDialog.test.tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReopenDialog } from './ReopenDialog';
import { stubSignedServer, cleanupSignedServer } from '../../test/signedFetchHarness';
import { setActionSigner } from '../../api/client';

afterEach(() => { cleanupSignedServer(); });

describe('ReopenDialog', () => {
  it('says that separation of duties is not enforced, and gates step 2 on reason', () => {
    render(<ReopenDialog entityId="e1" periodId="2026-Q2" onChanged={vi.fn()} onClose={vi.fn()} />);
    // WHY: the server records the signed-in person as both requester and approver. The two steps are a
    // ritual, not a control, and the ribbon must say so for as long as that is true.
    expect(screen.getByText(/Separation of duties is not enforced/)).toHaveTextContent('the person who requests a reopen also approves it');
    expect(screen.queryByText(/mock-until-auth|identity system/i)).toBeNull();
    // WHY: SoD ritual must FEEL gated even while mocked — approve disabled until reason typed.
    expect(screen.getByRole('button', { name: /approve & reopen/i })).toBeDisabled();
  });

  it('renders optional affected amount estimate input', () => {
    render(<ReopenDialog entityId="e1" periodId="2026-Q2" onChanged={vi.fn()} onClose={vi.fn()} />);
    // WHY: affectedAmountEstimate is an ASC 250/IAS 8 audit-nice-to-have; must be present in the UI
    //      so reviewers can supply the restatement magnitude without a separate out-of-band step.
    expect(screen.getByPlaceholderText(/minor units/i)).toBeInTheDocument();
  });

  it('typing amount does not affect approve-gating (amount is optional)', async () => {
    render(<ReopenDialog entityId="e1" periodId="2026-Q2" onChanged={vi.fn()} onClose={vi.fn()} />);
    const amountInput = screen.getByPlaceholderText(/minor units/i);
    await userEvent.type(amountInput, '150000');
    // WHY: optional field must never gate the SoD ritual — approve still disabled without reason.
    expect(screen.getByRole('button', { name: /approve & reopen/i })).toBeDisabled();
  });

  it('POSTs the periodId being reopened', async () => {
    // WHY: /period/reopen still falls back to the server's DEFAULT_PERIOD when periodId is
    // absent. Omitting it means an operator reopening 2026-Q3 silently reopens 2026-Q2 —
    // an anchored period unlocked without anyone asking for it.
    const { finalCalls } = stubSignedServer();
    const onChanged = vi.fn();
    render(<ReopenDialog entityId="e1" periodId="2026-Q3" onChanged={onChanged} onClose={vi.fn()} />);

    await userEvent.type(screen.getByPlaceholderText(/restatement reason/i), 'misposted lot');
    await userEvent.click(screen.getByRole('button', { name: /request reopen/i }));
    await userEvent.click(screen.getByRole('button', { name: /approve & reopen/i }));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const body = JSON.parse(finalCalls()[0]![1].body as string) as { periodId: string };
    expect(body.periodId).toBe('2026-Q3');
    expect(String(finalCalls()[0]![0])).toMatch(/\/entities\/e1\/period\/reopen$/);
    expect(finalCalls()[0]![1].headers).toMatchObject({ 'x-action-nonce': 'n1', 'x-action-address': '0xabc' });
  });

  async function approve() {
    await userEvent.type(screen.getByPlaceholderText(/restatement reason/i), 'misposted lot');
    await userEvent.click(screen.getByRole('button', { name: /request reopen/i }));
    await userEvent.click(screen.getByRole('button', { name: /approve & reopen/i }));
  }

  it('shows the sign-in-again message when no signer is registered', async () => {
    const { fetchMock } = stubSignedServer();
    setActionSigner(null);
    const onChanged = vi.fn(); const onClose = vi.fn();
    render(<ReopenDialog entityId="e1" periodId="2026-Q3" onChanged={onChanged} onClose={onClose} />);
    await approve();
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign in again with Google to approve this action.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onChanged).not.toHaveBeenCalled(); expect(onClose).not.toHaveBeenCalled();
  });

  it('a cancelled signature keeps the dialog open and retryable, with no final request', async () => {
    const { fetchMock } = stubSignedServer();
    setActionSigner(async () => { throw new Error('User rejected'); });
    const onChanged = vi.fn(); const onClose = vi.fn();
    render(<ReopenDialog entityId="e1" periodId="2026-Q3" onChanged={onChanged} onClose={onClose} />);
    await approve();
    expect(await screen.findByRole('alert')).toHaveTextContent('Signing was cancelled.');
    expect(screen.getByRole('button', { name: /approve & reopen/i })).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onChanged).not.toHaveBeenCalled(); expect(onClose).not.toHaveBeenCalled();
  });

  it('does not call fetch itself: it goes through reopenPeriod', async () => {
    const endpoints = await import('../../api/endpoints');
    const spy = vi.spyOn(endpoints, 'reopenPeriod').mockResolvedValue({});
    const rawFetch = vi.fn();
    vi.stubGlobal('fetch', rawFetch);
    const onChanged = vi.fn();
    render(<ReopenDialog entityId="e1" periodId="2026-Q3" onChanged={onChanged} onClose={vi.fn()} />);
    await approve();
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(spy).toHaveBeenCalledWith('e1', expect.objectContaining({ periodId: '2026-Q3', restatementReason: 'misposted lot' }));
    expect(rawFetch).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
