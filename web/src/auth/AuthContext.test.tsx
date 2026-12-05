import type { ReactNode } from 'react';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';

const kit = { disconnectWallet: vi.fn(async () => {}) };
vi.mock('@mysten/dapp-kit-react', () => ({ useDAppKit: () => kit }));
vi.mock('./loginWithGoogle', () => ({ loginWithGoogle: vi.fn() }));

import { fetchJson } from '../api/client';
import { AuthProvider, useAuth } from './AuthContext';
import { loginWithGoogle } from './loginWithGoogle';

const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status });
const ME = { account: { id: 'acc-1', email: 'a@b.co' }, credentials: [] };
const UNAUTH = { error: { code: 'UNAUTHENTICATED', message: 'login required' } };

let qc: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={qc}><AuthProvider>{children}</AuthProvider></QueryClientProvider>;
}
function fetchUrls(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.map((c) => `${(c[1] as RequestInit | undefined)?.method ?? 'GET'} ${String(c[0]).replace(/^https?:\/\/[^/]+/, '')}`);
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  qc = new QueryClient();
});

it('is authenticated when GET /auth/me succeeds', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(200, ME));
  const { result } = renderHook(() => useAuth(), { wrapper });
  expect(result.current.status).toBe('loading');
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  expect(result.current.account).toEqual({ id: 'acc-1', email: 'a@b.co' });
});

it('is anonymous when GET /auth/me is 401', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(401, UNAUTH));
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('anonymous'));
  expect(result.current.account).toBeNull();
});

it('is anonymous (not stuck loading) when /auth/me cannot be reached', async () => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network down'));
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('anonymous'));
});

it('becomes anonymous when any request reports UNAUTHENTICATED', async () => {
  // WHY: the cookie can expire mid-session; the next API call must bounce the user to /login
  // instead of leaving a working-looking shell whose every call fails.
  let me = true;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    String(url).endsWith('/auth/me') && me ? json(200, ME) : json(401, UNAUTH));
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  me = false;
  await act(async () => { await fetchJson('/entities').catch(() => {}); });
  expect(result.current.status).toBe('anonymous');
  expect(result.current.account).toBeNull();
});

it('logout calls POST /auth/logout, disconnects the wallet, clears the query cache and becomes anonymous', async () => {
  const order: string[] = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (String(url).endsWith('/auth/logout')) { order.push('logout'); return json(204); }
    return json(200, ME);
  });
  kit.disconnectWallet.mockImplementation(async () => { order.push('disconnect'); });
  vi.spyOn(qc, 'clear').mockImplementation(() => { order.push('clear'); });
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));

  await act(async () => { await result.current.logout(); });

  expect(fetchUrls(spy)).toContain('POST /auth/logout');
  expect(order).toEqual(['logout', 'disconnect', 'clear']);
  expect(result.current.status).toBe('anonymous');
});

it("logout empties react-query's cache so the next account on a shared browser does not see it", async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    String(url).endsWith('/auth/logout') ? json(204) : json(200, ME));
  qc.setQueryData(['entities'], [{ id: 'previous-tenant-entity' }]);
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  await act(async () => { await result.current.logout(); });
  expect(qc.getQueryData(['entities'])).toBeUndefined();
});

it('logout still clears local state when the request fails with a network error', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (String(url).endsWith('/auth/logout')) throw new TypeError('network down');
    return json(200, ME);
  });
  qc.setQueryData(['entities'], [1]);
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  await act(async () => { await result.current.logout(); });
  expect(kit.disconnectWallet).toHaveBeenCalled();
  expect(qc.getQueryData(['entities'])).toBeUndefined();
  expect(result.current.status).toBe('anonymous');
});

it('login runs the Google flow and becomes authenticated with the returned account', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(401, UNAUTH));
  vi.mocked(loginWithGoogle).mockResolvedValue({ id: 'acc-2', email: 'new@b.co' });
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('anonymous'));
  await act(async () => { await result.current.login(); });
  expect(loginWithGoogle).toHaveBeenCalledWith(kit);
  expect(result.current.status).toBe('authenticated');
  expect(result.current.account).toEqual({ id: 'acc-2', email: 'new@b.co' });
});

it('a failed login stays anonymous and rethrows so the page can show it', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(401, UNAUTH));
  vi.mocked(loginWithGoogle).mockRejectedValue(new Error('popup closed'));
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('anonymous'));
  await act(async () => { await expect(result.current.login()).rejects.toThrow('popup closed'); });
  expect(result.current.status).toBe('anonymous');
});

it('useAuth outside a provider fails loudly', () => {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  function Probe() { useAuth(); return null; }
  expect(() => render(<Probe />)).toThrow(/AuthProvider/);
  err.mockRestore();
});
