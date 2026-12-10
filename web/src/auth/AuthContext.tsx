import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useDAppKit } from '@mysten/dapp-kit-react';
import { useQueryClient } from '@tanstack/react-query';
import { setUnauthenticatedHandler } from '../api/client';
import { getMe, postLogout } from '../api/endpoints';
import type { AccountDTO } from '../api/types';
import { ApiClientError } from '../api/client';
import { disconnectGoogleWallet, loginWithGoogle } from './loginWithGoogle';

export type AuthStatus = 'loading' | 'anonymous' | 'authenticated';

export interface AuthValue {
  status: AuthStatus;
  account: AccountDTO | null;
  /** True after a sign-out whose server call failed: local state is cleared but the cookie may still be valid. */
  logoutUnconfirmed: boolean;
  login(): Promise<void>;
  logout(): Promise<void>;
}

const AuthCtx = createContext<AuthValue | null>(null);

/**
 * The server session is the only source of "logged in". A connected wallet proves nothing here:
 * dApp Kit auto-reconnects on load, and that must never skip the login page.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const dAppKit = useDAppKit();
  const queryClient = useQueryClient();
  const [state, setState] = useState<{ status: AuthStatus; account: AccountDTO | null }>({
    status: 'loading', account: null,
  });
  // In-memory only (never storage); cleared by the next successful login.
  const [logoutUnconfirmed, setLogoutUnconfirmed] = useState(false);

  // Read by the 401 handler below, which is registered once and must see the status at the time of the 401.
  const statusRef = useRef<AuthStatus>('loading');
  statusRef.current = state.status;

  useEffect(() => {
    let cancelled = false;
    // Registered before /auth/me so its own 401 flows through the same path.
    setUnauthenticatedHandler(() => {
      // Session lost: the previous account's cached data must not be shown to whoever signs in next.
      queryClient.clear();
      // The Google (Enoki) session must not outlive the server session. Only when we WERE signed in: the 401 of the
      // first /auth/me (or of the OAuth callback page) belongs to a login that may be in progress.
      if (statusRef.current === 'authenticated') void disconnectGoogleWallet(dAppKit).catch(() => { /* local sign-out must still happen */ });
      setState({ status: 'anonymous', account: null });
    });
    getMe().then(
      (me) => { if (!cancelled) setState({ status: 'authenticated', account: me.account }); },
      // 401 and unreachable API alike: without a confirmed session we are not logged in.
      () => { if (!cancelled) setState({ status: 'anonymous', account: null }); },
    );
    return () => { cancelled = true; setUnauthenticatedHandler(null); };
  }, [queryClient, dAppKit]);

  const login = useCallback(async () => {
    const account = await loginWithGoogle(dAppKit);
    // Before the new account is ever observed as authenticated.
    queryClient.clear();
    setLogoutUnconfirmed(false);
    setState({ status: 'authenticated', account });
  }, [dAppKit, queryClient]);

  const logout = useCallback(async () => {
    let confirmed = true;
    try {
      await postLogout();
    } catch (e) {
      // 401: the server already has no session for this cookie, which is what sign-out wants.
      confirmed = e instanceof ApiClientError && e.status === 401;
    }
    try { await dAppKit.disconnectWallet(); } catch { /* nothing selected to disconnect */ }
    // The selected wallet may not be the Enoki one; its Google session must not outlive the sign-out.
    try { await disconnectGoogleWallet(dAppKit); } catch { /* local sign-out must still happen */ }
    // One account's cached data must not appear for the next one on a shared browser.
    queryClient.clear();
    setLogoutUnconfirmed(!confirmed);
    setState({ status: 'anonymous', account: null });
  }, [dAppKit, queryClient]);

  const value = useMemo<AuthValue>(
    () => ({ ...state, logoutUnconfirmed, login, logout }),
    [state, logoutUnconfirmed, login, logout],
  );
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

export function useAuth(): AuthValue {
  const v = useContext(AuthCtx);
  if (!v) throw new Error('useAuth must be used inside <AuthProvider>');
  return v;
}
