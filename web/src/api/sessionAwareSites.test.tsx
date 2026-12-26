import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { setUnauthenticatedHandler } from './client';
import { useReconciliation } from '../data/useReconciliation';
import { useCloseCockpit } from '../data/useCloseCockpit';
import { AssetRegistryPanel } from '../workspaces/onboarding/AssetRegistryPanel';

// These sites used a bare fetch(): no session cookie (always 401 after login was introduced) and no bounce to /login.
const UNAUTH = () => new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'login required' } }), { status: 401 });
const handler = vi.fn();

beforeEach(() => { handler.mockReset(); setUnauthenticatedHandler(handler); });
afterEach(() => { setUnauthenticatedHandler(null); vi.restoreAllMocks(); });

function creds(spy: { mock: { calls: unknown[][] } }, i = 0) {
  return (spy.mock.calls[i]![1] as RequestInit | undefined)?.credentials;
}

it('useReconciliation sends the session cookie and reports UNAUTHENTICATED', async () => {
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => UNAUTH());
  const { result } = renderHook(() => useReconciliation('e1', '2026-06'));
  await waitFor(() => expect(result.current.error).toBeDefined());
  expect(creds(spy)).toBe('include');
  expect(handler).toHaveBeenCalledTimes(1);
  expect(result.current.error).toBe('reconciliation 401'); // error text unchanged from the raw-fetch version
});

it('useCloseCockpit sends the session cookie and reports UNAUTHENTICATED', async () => {
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => UNAUTH());
  const { result } = renderHook(() => useCloseCockpit('e1', 'p1'));
  await waitFor(() => expect(result.current.error).toBe('close-cockpit 401'));
  expect(creds(spy)).toBe('include');
  expect(handler).toHaveBeenCalledTimes(1);
});

describe('AssetRegistryPanel', () => {
  it('list: sends the session cookie and reports UNAUTHENTICATED', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => UNAUTH());
    render(<AssetRegistryPanel entityId="e1" />);
    expect(await screen.findByText('Could not load the asset registry.')).toBeInTheDocument();
    expect(creds(spy)).toBe('include');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('register: sends the session cookie and reports UNAUTHENTICATED', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => new Response(JSON.stringify({ assets: [] }), { status: 200 }))
      .mockImplementation(async () => UNAUTH());
    render(<AssetRegistryPanel entityId="e1" />);
    await screen.findByText(/every asset/i);
    await userEvent.type(screen.getByLabelText(/coin type/i), '0x2::sui::SUI');
    await act(async () => { await userEvent.click(screen.getByRole('button', { name: /probe/i })); });
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect((spy.mock.calls[1]![1] as RequestInit).method).toBe('POST');
    expect(creds(spy, 1)).toBe('include');
  });
});
