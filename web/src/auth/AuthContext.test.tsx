import type { ReactNode } from 'react';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';

const kit = { disconnectWallet: vi.fn(async () => {}) };
vi.mock('@mysten/dapp-kit-react', () => ({ useDAppKit: () => kit }));
vi.mock('./loginWithGoogle', () => ({ loginWithGoogle: vi.fn(), disconnectGoogleWallet: vi.fn(async () => {}) }));

import { fetchJson } from '../api/client';
import { AuthProvider, useAuth } from './AuthContext';
import { disconnectGoogleWallet, loginWithGoogle } from './loginWithGoogle';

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

it('a session lost mid-use also signs the Enoki (Google) wallet out', async () => {
  // WHY: Enoki keeps its own session in the browser; if it outlived the server session, the next person on this
  // browser could be offered the previous person's key.
  let me = true;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    String(url).endsWith('/auth/me') && me ? json(200, ME) : json(401, UNAUTH));
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  expect(disconnectGoogleWallet).not.toHaveBeenCalled();
  me = false;
  await act(async () => { await fetchJson('/entities').catch(() => {}); });
  expect(disconnectGoogleWallet).toHaveBeenCalledTimes(1);
  expect(disconnectGoogleWallet).toHaveBeenCalledWith(kit);
  expect(result.current.status).toBe('anonymous');
});

it('a failing Enoki sign-out on session loss does not stop the local sign-out', async () => {
  let me = true;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    String(url).endsWith('/auth/me') && me ? json(200, ME) : json(401, UNAUTH));
  vi.mocked(disconnectGoogleWallet).mockRejectedValueOnce(new Error('wallet gone'));
  const unhandled: unknown[] = [];
  const onUnhandled = (r: unknown) => { unhandled.push(r); };
  process.on('unhandledRejection', onUnhandled);
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  me = false;
  await act(async () => { await fetchJson('/entities').catch(() => {}); });
  await new Promise((r) => setTimeout(r, 20)); // an unhandled rejection is reported on a later tick
  process.off('unhandledRejection', onUnhandled);
  expect(result.current.status).toBe('anonymous');
  expect(unhandled).toEqual([]);
});

it('the 401 of the first /auth/me (nobody signed in yet) does not touch the Enoki wallet', async () => {
  // WHY: the OAuth callback page runs this provider too, while the sign-in that opened it is still in progress.
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(401, UNAUTH));
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('anonymous'));
  expect(disconnectGoogleWallet).not.toHaveBeenCalled();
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

it("logout disconnects the Enoki Google wallet itself even when dApp Kit's selected wallet is another one", async () => {
  // WHY: dAppKit.disconnectWallet() only disconnects the SELECTED wallet. If the user connected another wallet
  // after signing in, Enoki's session and Google JWT would survive sign-out for the next person on this browser.
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    String(url).endsWith('/auth/logout') ? json(204) : json(200, ME));
  kit.disconnectWallet.mockRejectedValue(new Error('No wallet is connected.'));
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  await act(async () => { await result.current.logout(); });
  expect(disconnectGoogleWallet).toHaveBeenCalledWith(kit);
  expect(result.current.status).toBe('anonymous');
});

describe('query cache and session loss', () => {
  function track() {
    const seen: Array<[string, unknown]> = [];
    const hook = renderHook(() => {
      const a = useAuth();
      seen.push([a.status, qc.getQueryData(['entities'])]);
      return a;
    }, { wrapper });
    return { seen, ...hook };
  }

  it('clears the query cache when any request reports UNAUTHENTICATED', async () => {
    // WHY: react-query keeps data for 5 minutes and keeps previous data on a failed refetch; the next account
    // to sign in on this tab would otherwise see the previous account's lists.
    let me = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      String(url).endsWith('/auth/me') && me ? json(200, ME) : json(401, UNAUTH));
    const { result } = track();
    await waitFor(() => expect(result.current.status).toBe('authenticated'));
    qc.setQueryData(['entities'], [{ id: 'A-entity' }]);
    me = false;
    await act(async () => { await fetchJson('/entities').catch(() => {}); });
    expect(result.current.status).toBe('anonymous');
    expect(qc.getQueryData(['entities'])).toBeUndefined();
  });

  it('clears the query cache BEFORE the new account is first seen as authenticated', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(401, UNAUTH));
    vi.mocked(loginWithGoogle).mockResolvedValue({ id: 'acc-2', email: 'b@b.co' });
    const { result, seen } = track();
    await waitFor(() => expect(result.current.status).toBe('anonymous'));
    qc.setQueryData(['entities'], [{ id: 'A-entity' }]);
    await act(async () => { await result.current.login(); });
    const firstAuthed = seen.find(([status]) => status === 'authenticated');
    expect(firstAuthed).toBeDefined();
    expect(firstAuthed![1]).toBeUndefined();
  });
});

describe('unconfirmed sign-out', () => {
  async function loggedIn() {
    const hook = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(hook.result.current.status).toBe('authenticated'));
    return hook;
  }

  it('flags it when the logout request cannot reach the server, but still signs out locally', async () => {
    // WHY: the cookie may still be valid; the UI must not look like a clean sign-out.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/auth/logout')) throw new TypeError('network down');
      return json(200, ME);
    });
    const { result } = await loggedIn();
    await act(async () => { await result.current.logout(); });
    expect(result.current.status).toBe('anonymous');
    expect(result.current.logoutUnconfirmed).toBe(true);
  });

  it('flags it when the server answers the logout with a 500', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      String(url).endsWith('/auth/logout') ? json(500, { error: { code: 'INTERNAL', message: 'x' } }) : json(200, ME));
    const { result } = await loggedIn();
    await act(async () => { await result.current.logout(); });
    expect(result.current.status).toBe('anonymous');
    expect(result.current.logoutUnconfirmed).toBe(true);
  });

  it('does not flag a confirmed sign-out, and a later successful login clears an earlier flag', async () => {
    let failLogout = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/auth/logout')) return failLogout ? json(500) : json(204);
      return json(200, ME);
    });
    vi.mocked(loginWithGoogle).mockResolvedValue({ id: 'acc-2', email: 'b@b.co' });
    const { result } = await loggedIn();
    await act(async () => { await result.current.logout(); });
    expect(result.current.logoutUnconfirmed).toBe(true);
    await act(async () => { await result.current.login(); });
    expect(result.current.logoutUnconfirmed).toBe(false);
    failLogout = false;
    await act(async () => { await result.current.logout(); });
    expect(result.current.logoutUnconfirmed).toBe(false);
  });

  it('never stores the flag in web storage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      String(url).endsWith('/auth/logout') ? json(500) : json(200, ME));
    const { result } = await loggedIn();
    await act(async () => { await result.current.logout(); });
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
  });
});

it('useAuth outside a provider fails loudly', () => {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  function Probe() { useAuth(); return null; }
  expect(() => render(<Probe />)).toThrow(/AuthProvider/);
  err.mockRestore();
});
