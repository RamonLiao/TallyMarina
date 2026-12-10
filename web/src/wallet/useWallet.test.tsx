import { renderHook, act } from '@testing-library/react';
import { vi, it, expect, beforeEach } from 'vitest';

const { useCurrentAccountMock, useCurrentWalletMock } = vi.hoisted(() => ({
  useCurrentWalletMock: vi.fn<[], { name: string; isEnoki: boolean } | null>(() => ({ name: 'Slush', isEnoki: false })),
  useCurrentAccountMock: vi.fn<[], { address: string } | null>(() => ({ address: '0xwallet' })),
}));

vi.mock('@mysten/dapp-kit-react', () => ({
  useCurrentAccount: useCurrentAccountMock,
  useCurrentWallet: useCurrentWalletMock,
}));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: (w: { isEnoki: boolean }) => w.isEnoki }));

import { useWallet } from './useWallet';

beforeEach(() => {
  useCurrentAccountMock.mockReset();
  useCurrentAccountMock.mockReturnValue({ address: '0xwallet' });
  useCurrentWalletMock.mockReset();
  useCurrentWalletMock.mockReturnValue({ name: 'Slush', isEnoki: false });
});

it('returns null address when useCurrentAccount returns null (null-safety regression guard)', () => {
  // This test MUST fail if the null-safety (`account?.address ?? null`) in useWallet is regressed.
  useCurrentAccountMock.mockReturnValue(null);
  const { result } = renderHook(() => useWallet());
  expect(result.current.address).toBeNull();
});

it('reads the connected wallet only: the hook offers no way to sign a transaction through it', () => {
  // WHY: on-chain actions are signed by the selected signing credential; a connected-account signer here would bring
  // back "whichever wallet is connected signs" (the bug the explicit credential replaced).
  expect(Object.keys(renderHook(() => useWallet()).result.current).sort()).toEqual(['address', 'external', 'walletName']);
});

it('external is true only for a connected wallet that is not an Enoki wallet', () => {
  expect(renderHook(() => useWallet()).result.current).toMatchObject({ external: true, walletName: 'Slush' });
  useCurrentWalletMock.mockReturnValue({ name: 'Google', isEnoki: true });
  expect(renderHook(() => useWallet()).result.current).toMatchObject({ external: false, walletName: 'Google' });
  useCurrentWalletMock.mockReturnValue(null);
  expect(renderHook(() => useWallet()).result.current).toMatchObject({ external: false, walletName: null });
});
