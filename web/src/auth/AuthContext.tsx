import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useDAppKit } from '@mysten/dapp-kit-react';
import { useQueryClient } from '@tanstack/react-query';
import { setUnauthenticatedHandler } from '../api/client';
import { getMe, postLogout } from '../api/endpoints';
import type { AccountDTO } from '../api/types';
import { loginWithGoogle } from './loginWithGoogle';

export type AuthStatus = 'loading' | 'anonymous' | 'authenticated';

export interface AuthValue {
  status: AuthStatus;
  account: AccountDTO | null;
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

  useEffect(() => {
    let cancelled = false;
    // Registered before /auth/me so its own 401 flows through the same path.
    setUnauthenticatedHandler(() => setState({ status: 'anonymous', account: null }));
    getMe().then(
      (me) => { if (!cancelled) setState({ status: 'authenticated', account: me.account }); },
      // 401 and unreachable API alike: without a confirmed session we are not logged in.
      () => { if (!cancelled) setState({ status: 'anonymous', account: null }); },
    );
    return () => { cancelled = true; setUnauthenticatedHandler(null); };
  }, []);

  const login = useCallback(async () => {
    const account = await loginWithGoogle(dAppKit);
    setState({ status: 'authenticated', account });
  }, [dAppKit]);

  const logout = useCallback(async () => {
    try { await postLogout(); } catch { /* local sign-out must still happen */ }
    try { await dAppKit.disconnectWallet(); } catch { /* nothing to disconnect */ }
    // One account's cached data must not appear for the next one on a shared browser.
    queryClient.clear();
    setState({ status: 'anonymous', account: null });
  }, [dAppKit, queryClient]);

  const value = useMemo<AuthValue>(() => ({ ...state, login, logout }), [state, login, logout]);
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

export function useAuth(): AuthValue {
  const v = useContext(AuthCtx);
  if (!v) throw new Error('useAuth must be used inside <AuthProvider>');
  return v;
}
