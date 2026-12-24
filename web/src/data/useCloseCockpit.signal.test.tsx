// WHY: the cockpit is read once on mount; a chain action (submit, approve that anchors, withdraw) changes what it
// shows ("Awaiting review", "Anchored"). It must be re-read when an action completes, wherever it was taken.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useCloseCockpit } from './useCloseCockpit';
import { notifyChainActionDone } from './cockpitSignal';
import * as endpoints from '../api/endpoints';
import { createAppQueryClient } from '../api/queryClient';
import { useChainAction } from '../api/chain';
import { StubSigningCredentialProvider, GOOGLE_CRED } from '../signing/testUtils';
import { chainView } from '../test/chainFixtures';

vi.mock('@mysten/dapp-kit-react', () => ({ useDAppKit: () => ({}), useWallets: () => [], useCurrentAccount: () => null }));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: () => false }));

const payload = { lights: [], status: 'OPEN', anchored: false, staleAnchor: false, closeable: false, reopenCount: 0, restatementReason: null, reasonCode: null, anchorStaleness: null, pendingReview: false };
import type { Spy } from '../test/chainFixtures';
let read: Spy;
beforeEach(() => { read = vi.spyOn(endpoints, 'getCloseCockpit').mockResolvedValue(payload as never); });
afterEach(() => { vi.restoreAllMocks(); });

it('re-reads when a chain action is reported done, and stops listening on unmount', async () => {
  const { result, unmount } = renderHook(() => useCloseCockpit('e1', 'p1'));
  await waitFor(() => expect(result.current.data).toBeDefined());
  expect(read).toHaveBeenCalledTimes(1);
  act(() => notifyChainActionDone('e1'));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  act(() => notifyChainActionDone('other-company'));
  await new Promise((r) => setTimeout(r, 20));
  expect(read).toHaveBeenCalledTimes(2);
  unmount();
  act(() => notifyChainActionDone('e1'));
  await new Promise((r) => setTimeout(r, 20));
  expect(read).toHaveBeenCalledTimes(2);
});

describe('useChainAction reports completion', () => {
  function run(execute: () => Promise<unknown>) {
    vi.spyOn(endpoints, 'prepareChainTx').mockResolvedValue({ bytes: 'B', digest: 'D' });
    vi.spyOn(endpoints, 'executeChainTx').mockImplementation(execute as never);
    vi.spyOn(endpoints, 'getChainView').mockResolvedValue(chainView());
    const qc = createAppQueryClient({ retry: false });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}><StubSigningCredentialProvider available={[GOOGLE_CRED]}>{children}</StubSigningCredentialProvider></QueryClientProvider>
    );
    const cockpit = renderHook(() => useCloseCockpit('e1', 'p1'), { wrapper });
    const action = renderHook(() => useChainAction('e1'), { wrapper });
    return { cockpit, action };
  }
  it.each([
    ['succeeds', async () => ({ status: 'SUCCEEDED', chain: chainView(), anchor: null })],
    ['is still processing (202)', async () => ({ status: 'SUBMITTED' })],
    ['aborts', async () => { throw new Error('boom'); }],
  ])('the cockpit is re-read after an action that %s', async (_n, exec) => {
    const { cockpit, action } = run(exec);
    await waitFor(() => expect(cockpit.result.current.data).toBeDefined());
    const before = read.mock.calls.length;
    await act(async () => { await action.result.current.run({ kind: 'createChain' }).catch(() => undefined); });
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(before));
  });
});
