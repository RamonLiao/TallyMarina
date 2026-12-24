import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useChainBalance } from './useChainBalance';

const getBalance = vi.fn();
// The client the app is configured with (wallet/dapp-kit.ts). Only the transport-independent core API is used.
const client = { core: { getBalance } };
vi.mock('@mysten/dapp-kit-react', () => ({ useCurrentClient: () => client }));

const SUI = '0x2::sui::SUI';
beforeEach(() => { getBalance.mockReset(); });

it('reads the SUI balance through the core API, whatever transport the client uses', async () => {
  // WHY: the public JSON-RPC endpoint is shut down. A read that depends on that transport's method or
  // response shape shows "unavailable" for every wallet.
  getBalance.mockResolvedValue({ balance: { coinType: SUI, balance: '5000000000', coinBalance: '5000000000', addressBalance: '0' } });
  const { result } = renderHook(() => useChainBalance('0xabc', SUI));
  await waitFor(() => expect(result.current.state).toBe('live'));
  expect(result.current.balanceMinor).toBe('5000000000');
  expect(getBalance).toHaveBeenCalledWith({ owner: '0xabc', coinType: SUI });
});

it('fails loud: a read that fails is "unavailable", never a silent zero', async () => {
  getBalance.mockRejectedValue(new Error('network'));
  const { result } = renderHook(() => useChainBalance('0xabc', SUI));
  await waitFor(() => expect(result.current.state).toBe('unavailable'));
  expect(result.current.balanceMinor).toBeUndefined();
});

it('a response without a balance is "unavailable", not undefined shown as live', async () => {
  getBalance.mockResolvedValue({ totalBalance: '5000000000' });
  const { result } = renderHook(() => useChainBalance('0xabc', SUI));
  await waitFor(() => expect(result.current.state).toBe('unavailable'));
});

it('does not read for another coin or without a wallet', () => {
  expect(renderHook(() => useChainBalance('0xabc', '0xbeef::usdc::USDC')).result.current.state).toBe('idle');
  expect(renderHook(() => useChainBalance(null, SUI)).result.current.state).toBe('idle');
  expect(getBalance).not.toHaveBeenCalled();
});
