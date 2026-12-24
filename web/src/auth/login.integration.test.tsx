import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';

// Real AuthProvider + real loginWithGoogle; only Enoki, dApp Kit and the network are faked.
const calls: string[] = [];
const sessions = new Map<unknown, { jwt?: string }>();
const google = {
  provider: 'google',
  features: { 'standard:disconnect': { disconnect: async () => { calls.push('disconnect'); sessions.delete(google); } } },
};
const kit = {
  stores: { $wallets: { get: () => [google] } },
  // Like Enoki: connecting while a session exists returns at once and leaves the old session in place.
  connectWallet: vi.fn(async () => { calls.push('connect'); if (!sessions.has(google)) sessions.set(google, { jwt: 'NEW' }); return { accounts: [] }; }),
  signPersonalMessage: vi.fn(async () => ({ signature: 'SIG' })),
  disconnectWallet: vi.fn(async () => {}),
};
vi.mock('@mysten/dapp-kit-react', () => ({ useDAppKit: () => kit }));
vi.mock('@mysten/enoki', () => ({
  isEnokiWallet: () => true,
  isGoogleWallet: () => true,
  getSession: async (w: unknown) => sessions.get(w) ?? null,
}));
vi.mock('@wallet-standard/ui', () => ({
  getWalletFeature: (w: { features: Record<string, unknown> }, name: string) => w.features[name],
}));

import { fetchJson } from '../api/client';
import { AuthProvider, useAuth } from './AuthContext';

const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
const UNAUTH = { error: { code: 'UNAUTHENTICATED', message: 'login required' } };

it('after the session is lost (401) the next sign-in still connects afresh and posts the new jwt, not the stale one', async () => {
  // WHY: Enoki still holds the old Google session; the 12h server idle-out sends the user to /login without
  // disconnecting it. Reusing that JWT yields INVALID_ID_TOKEN forever (or signs in the previous user).
  sessions.set(google, { jwt: 'OLD' });
  let me = true;
  const posted: unknown[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const u = String(url);
    if (u.endsWith('/auth/me')) return me ? json(200, { account: { id: 'a', email: 'a@b.co' }, credentials: [] }) : json(401, UNAUTH);
    if (u.endsWith('/auth/login-challenge')) return json(200, { nonce: 'N', statement: 'S', expiresAt: 1 });
    if (u.endsWith('/auth/login')) { posted.push(JSON.parse(String(init!.body))); return json(200, { account: { id: 'b', email: 'b@b.co' } }); }
    return json(401, UNAUTH);
  });
  const qc = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}><AuthProvider>{children}</AuthProvider></QueryClientProvider>
  );
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));

  me = false;
  await act(async () => { await fetchJson('/entities').catch(() => {}); });
  expect(result.current.status).toBe('anonymous');

  await act(async () => { await result.current.login(); });

  // The first disconnect is the sign-out of the lost session; the second belongs to the new sign-in (which always
  // starts from a clean Google session), and only then does it connect.
  expect(calls).toEqual(['disconnect', 'disconnect', 'connect']);
  expect(posted).toEqual([{ jwt: 'NEW', nonce: 'N', signature: 'SIG' }]);
  expect(result.current.status).toBe('authenticated');
});
