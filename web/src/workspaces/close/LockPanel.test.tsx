// web/src/workspaces/close/LockPanel.test.tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LockPanel } from './LockPanel';
import { stubSignedServer, cleanupSignedServer } from '../../test/signedFetchHarness';
import { setActionSigner } from '../../api/client';

afterEach(() => { cleanupSignedServer(); });

const base = {
  lights: [{ key: 'recon', status: 'red' as const, label: 'Reconciliation', real: true }],
  status: 'OPEN' as const,
  anchored: false,
  staleAnchor: false,
  closeable: false,
  reopenCount: 0,
  restatementReason: null,
  reasonCode: null,
  anchorStaleness: null,
  pendingReview: false,
};

describe('LockPanel', () => {
  it('disables Lock and NAMES the blocker (not a tooltip)', () => {
    render(<LockPanel data={base} entityId="e1" periodId="2026-06" onChanged={vi.fn()} />);
    expect(screen.getByRole('button', { name: /lock/i })).toBeDisabled();
    // WHY: blocker must be visible inline on touch — assert the name is in a status region.
    expect(screen.getByRole('status')).toHaveTextContent(/recon/i);
  });

  it('enables Lock when closeable and OPEN', () => {
    render(<LockPanel data={{ ...base, lights: [], closeable: true }} entityId="e1" periodId="2026-06" onChanged={vi.fn()} />);
    expect(screen.getByRole('button', { name: /lock/i })).toBeEnabled();
  });

  it('POSTs the periodId being locked', async () => {
    // WHY: /period/lock 400s with PERIOD_ID_REQUIRED on an empty body. A lock that never
    // reaches the server leaves the period OPEN, and every later Freeze dies on
    // 409 PERIOD_NOT_LOCKED with no visible cause.
    const { finalCalls } = stubSignedServer();
    const onChanged = vi.fn();
    render(<LockPanel data={{ ...base, lights: [], closeable: true }} entityId="e1" periodId="2026-06" onChanged={onChanged} />);

    await userEvent.click(screen.getByRole('button', { name: /lock/i }));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const body = JSON.parse(finalCalls()[0]![1].body as string) as { periodId: string };
    expect(body.periodId).toBe('2026-06');
  });

  it('signs the lock: prepare then a final POST to the entity-scoped path carrying the signature headers', async () => {
    const { fetchMock, finalCalls } = stubSignedServer();
    render(<LockPanel data={{ ...base, lights: [], closeable: true }} entityId="e 1" periodId="2026-06" onChanged={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /lock/i }));
    await waitFor(() => expect(finalCalls()).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(finalCalls()[0]![0])).toMatch(/\/entities\/e%201\/period\/lock$/);
    expect(finalCalls()[0]![1].headers).toMatchObject({ 'x-action-nonce': 'n1', 'x-action-address': '0xabc' });
  });

  it('shows the sign-in-again message when no signer is registered, and sends no final request', async () => {
    const { fetchMock } = stubSignedServer();
    setActionSigner(null);
    const onChanged = vi.fn();
    render(<LockPanel data={{ ...base, lights: [], closeable: true }} entityId="e1" periodId="2026-06" onChanged={onChanged} />);
    await userEvent.click(screen.getByRole('button', { name: /lock/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign in again with Google to approve this action.');
    expect(fetchMock).toHaveBeenCalledTimes(1); // prepare only
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('a cancelled signature leaves the button retryable, shows the cancel message and sends no final request', async () => {
    const { fetchMock } = stubSignedServer();
    setActionSigner(async () => { throw new Error('User rejected'); });
    const onChanged = vi.fn();
    render(<LockPanel data={{ ...base, lights: [], closeable: true }} entityId="e1" periodId="2026-06" onChanged={onChanged} />);
    await userEvent.click(screen.getByRole('button', { name: /lock/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Signing was cancelled.');
    expect(screen.getByRole('button', { name: /lock/i })).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('a signer failure (not a cancel) shows "Signing failed..." and the button is enabled again', async () => {
    const { fetchMock } = stubSignedServer();
    setActionSigner(async () => { throw new Error('Failed to retrieve an active session.'); });
    const onChanged = vi.fn();
    render(<LockPanel data={{ ...base, lights: [], closeable: true }} entityId="e1" periodId="2026-06" onChanged={onChanged} />);
    await userEvent.click(screen.getByRole('button', { name: /lock/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Signing failed. Sign in again with Google and retry.');
    expect(screen.getByRole('button', { name: /lock/i })).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('does not call fetch itself: all traffic goes through the client (spy on the endpoint function)', async () => {
    const endpoints = await import('../../api/endpoints');
    const spy = vi.spyOn(endpoints, 'lockPeriod').mockResolvedValue({});
    const rawFetch = vi.fn();
    vi.stubGlobal('fetch', rawFetch);
    const onChanged = vi.fn();
    render(<LockPanel data={{ ...base, lights: [], closeable: true }} entityId="e1" periodId="2026-06" onChanged={onChanged} />);
    await userEvent.click(screen.getByRole('button', { name: /lock/i }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(spy).toHaveBeenCalledWith('e1', '2026-06');
    expect(rawFetch).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
