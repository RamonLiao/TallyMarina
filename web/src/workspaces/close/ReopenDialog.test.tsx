// web/src/workspaces/close/ReopenDialog.test.tsx
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReopenDialog } from './ReopenDialog';
import { stubSignedServer, cleanupSignedServer } from '../../test/signedFetchHarness';
import { setActionSigner, describeApprovalError } from '../../api/client';

afterEach(() => { cleanupSignedServer(); });

const reasonBox = () => screen.getByLabelText('Restatement reason (required)');
const submit = () => screen.getByRole('button', { name: 'Request reopen' });

function renderDialog() {
  const onStart = vi.fn(); const onSettled = vi.fn(async () => {}); const onClose = vi.fn();
  render(<ReopenDialog entityId="e1" periodId="2026-07" onStart={onStart} onSettled={onSettled} onClose={onClose} />);
  return { onStart, onSettled, onClose };
}
/** The text the card would show for what the form reported. */
const reported = (onSettled: { mock: { calls: unknown[][] } }) =>
  describeApprovalError((onSettled.mock.calls[0]![0] as { error: unknown }).error);

describe('ReopenDialog', () => {
  it('is a labelled form with words for reason codes, and needs a reason before it can be sent', async () => {
    renderDialog();
    expect(screen.getByRole('dialog', { name: 'Reopen period' })).toBeInTheDocument();
    expect(screen.getByLabelText('Reason code')).toHaveFocus();
    expect(screen.getByRole('option', { name: 'Error correction' })).toHaveValue('ERROR_CORRECTION');
    expect(reasonBox()).toHaveAttribute('maxlength', '512');
    expect(screen.getByLabelText('Affected amount estimate, minor units (optional)')).toHaveAttribute('maxlength', '64');
    await userEvent.type(screen.getByLabelText(/minor units/), '150000');
    await userEvent.type(reasonBox(), '   ');
    expect(submit()).toBeDisabled();
  });

  it('files a request for the shown period and approves nothing', async () => {
    // WHY: asking and approving are two acts by (usually) two people; one button must never do both.
    const { finalCalls } = stubSignedServer({}, 201);
    const { onStart, onSettled } = renderDialog();
    await userEvent.type(reasonBox(), ' misposted lot ');
    await userEvent.click(submit());
    await waitFor(() => expect(onSettled).toHaveBeenCalledWith(undefined));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(finalCalls()).toHaveLength(1);
    expect(String(finalCalls()[0]![0])).toMatch(/\/entities\/e1\/period\/reopen-requests$/);
    expect(JSON.parse(finalCalls()[0]![1].body as string)).toEqual(
      { periodId: '2026-07', restatementReason: 'misposted lot', reasonCode: 'ERROR_CORRECTION' });
    expect(finalCalls()[0]![1].headers).toMatchObject({ 'x-action-nonce': 'n1', 'x-action-address': '0xabc' });
  });

  it('reports the sign-in-again message when no signer is registered', async () => {
    const { fetchMock } = stubSignedServer();
    setActionSigner(null);
    const { onSettled, onClose } = renderDialog();
    await userEvent.type(reasonBox(), 'misposted lot');
    await userEvent.click(submit());
    await waitFor(() => expect(onSettled).toHaveBeenCalled());
    expect(reported(onSettled)).toBe('Sign in again with Google to approve this action.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a cancelled signature keeps the typed text and can be retried, with no final request', async () => {
    const { fetchMock } = stubSignedServer();
    setActionSigner(async () => { throw new Error('User rejected'); });
    const { onSettled } = renderDialog();
    await userEvent.type(reasonBox(), 'misposted lot');
    await userEvent.click(submit());
    await waitFor(() => expect(onSettled).toHaveBeenCalled());
    expect(reported(onSettled)).toBe('Signing was cancelled.');
    expect(reasonBox()).toHaveValue('misposted lot');
    expect(submit()).toHaveAttribute('aria-disabled', 'false');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('Escape and Cancel close it, but not while sending; rapid clicks send once', async () => {
    const { fetchMock } = stubSignedServer({}, 201);
    let release!: (v: { signature: string; address: string }) => void;
    setActionSigner(() => new Promise((res) => { release = res; }));
    const { onClose, onSettled } = renderDialog();
    await userEvent.type(reasonBox(), 'x');
    await userEvent.dblClick(submit());
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    release({ signature: 's', address: '0xabc' });
    await waitFor(() => expect(onSettled).toHaveBeenCalled());
    await userEvent.type(reasonBox(), '{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
