import type { ReactNode } from 'react';
import { vi } from 'vitest';

// Mock bodies for vi.mock factories: `vi.mock('@mysten/dapp-kit-react', async () => (await import('./identityMocks')).dappKitMock)`.
export const wallet = { account: null as { address: string } | null, current: null as { name: string } | null };
export const kit = {
  disconnectWallet: vi.fn(async () => {}),
  connectWallet: vi.fn(async () => {}),
  signPersonalMessage: vi.fn(async () => ({ signature: 'sig', bytes: 'b' })),
  stores: { $wallets: { get: () => [] as unknown[] } },
};
export const dappKitMock = {
  DAppKitProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useDAppKit: () => kit,
  useWallets: () => [],
  useCurrentAccount: () => wallet.account,
  useCurrentWallet: () => wallet.current,
};
export const enokiMock = { isEnokiWallet: () => false, isGoogleWallet: () => false, getSession: async () => null };
export const dappKitModuleMock = { enokiConfigured: true, dAppKit: {} };
export const login = { loginWithGoogle: vi.fn(), disconnectGoogleWallet: vi.fn(async () => {}) };
export const loginModuleMock = login;

