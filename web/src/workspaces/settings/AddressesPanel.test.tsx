import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import * as endpoints from '../../api/endpoints';
import type { AddressRowDTO } from '../../api/types';
import { renderSettings } from './testUtils';
import { AddressesPanel } from './AddressesPanel';

const A1 = `0x${'a'.repeat(64)}`;
const A2 = `0x${'b'.repeat(64)}`;
const row = (over: Partial<AddressRowDTO>): AddressRowDTO => ({
  id: 'ad1', chain: 'sui', address: A1, label: 'Treasury', addedBy: 'me@x.co', addedAt: '2026-12-01T00:00:00.000Z',
  ownership: { verified: false, verifiedAt: null }, ...over,
});

afterEach(() => { vi.restoreAllMocks(); });

function setup(rows: AddressRowDTO[]) {
  const list = vi.spyOn(endpoints, 'listAddresses').mockResolvedValue(rows);
  return { list, ...renderSettings(<AddressesPanel entityId="e1" />) };
}

it('renders Unverified for an address without attestation and Verified with one, and offers no Verify action', async () => {
  setup([
    row({ id: 'ad1', address: A1 }),
    row({ id: 'ad2', address: A2, label: 'Ops', ownership: { verified: true, verifiedAt: '2026-12-02T00:00:00.000Z' } }),
  ]);
  expect(await screen.findByText('Unverified')).toBeInTheDocument();
  expect(screen.getByText('Verified')).toBeInTheDocument();
  // Shown short to the eye only; the whole address is still text for assistive technology and select-and-copy.
  expect(screen.getAllByText(A1)[0]).toHaveClass('sr-only');
  expect(screen.getAllByText(`${A1.slice(0, 6)}…${A1.slice(-4)}`)[0]).toHaveAttribute('aria-hidden', 'true');
  expect(screen.getAllByText('me@x.co')).toHaveLength(2); // added-by
  expect(screen.queryByRole('button', { name: /verify/i })).not.toBeInTheDocument();
});

it('marks a non-canonical (legacy demo) address as unverifiable and shows it verbatim', async () => {
  setup([row({ address: '0xDEMO' })]);
  expect(await screen.findByText('0xDEMO')).toBeInTheDocument();
  expect(screen.getByText('Legacy demo address — cannot be verified.')).toBeInTheDocument();
});

it('does not flag a canonical address as legacy', async () => {
  setup([row({})]);
  await screen.findByText(A1);
  expect(screen.queryByText(/Legacy demo address/)).not.toBeInTheDocument();
});

it('adds a pasted address with its label', async () => {
  const { list } = setup([]);
  const bind = vi.spyOn(endpoints, 'bindAddress').mockResolvedValue(row({}));
  await screen.findByLabelText('Address');
  await userEvent.type(screen.getByLabelText('Address'), A1);
  await userEvent.type(screen.getByLabelText('Label'), 'Treasury');
  await userEvent.click(screen.getByRole('button', { name: 'Add address' }));
  await waitFor(() => expect(bind).toHaveBeenCalledWith('e1', { address: A1, label: 'Treasury' }));
  await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(1));
});

it('shows a specific message for INVALID_ADDRESS and for ADDRESS_ALREADY_BOUND', async () => {
  setup([]);
  const bind = vi.spyOn(endpoints, 'bindAddress').mockRejectedValue(new ApiClientError('INVALID_ADDRESS', 'raw', 400));
  await screen.findByLabelText('Address');
  await userEvent.type(screen.getByLabelText('Address'), 'nope');
  await userEvent.click(screen.getByRole('button', { name: 'Add address' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('That is not a valid Sui address.');
  bind.mockRejectedValue(new ApiClientError('ADDRESS_ALREADY_BOUND', 'raw', 409));
  await userEvent.click(screen.getByRole('button', { name: 'Add address' }));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("That address is already on this company's list."));
});

it('shows the server message for a rejected label (VALIDATION)', async () => {
  setup([]);
  vi.spyOn(endpoints, 'bindAddress').mockRejectedValue(new ApiClientError('VALIDATION', 'label must be at most 60 characters', 400));
  await userEvent.type(await screen.findByLabelText('Address'), A1);
  await userEvent.click(screen.getByRole('button', { name: 'Add address' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('label must be at most 60 characters');
});

it('renders a label containing <script> as text', async () => {
  setup([row({ label: '<script>window.__pwned = 1</script>' })]);
  expect(await screen.findByText('<script>window.__pwned = 1</script>')).toBeInTheDocument();
  expect(document.querySelector('script[src], body script')).toBeNull();
  expect(document.body.querySelectorAll('script')).toHaveLength(0);
});

it('removing an address needs a second click', async () => {
  setup([row({})]);
  const unbind = vi.spyOn(endpoints, 'unbindAddress').mockResolvedValue(undefined);
  await userEvent.click(await screen.findByRole('button', { name: 'Remove Treasury' }));
  expect(unbind).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Confirm Remove Treasury' }));
  await waitFor(() => expect(unbind).toHaveBeenCalledWith('e1', 'ad1'));
});
