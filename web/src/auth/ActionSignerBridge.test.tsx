import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/react';

let currentAccount: { address: string } | null = null;
const signPersonalMessage = vi.fn();
vi.mock('@mysten/dapp-kit-react', () => ({
  useDAppKit: () => ({ signPersonalMessage }),
  useCurrentAccount: () => currentAccount,
}));

import { ActionSignerBridge } from './ActionSignerBridge';
import { signedFetchJson, setActionSigner } from '../api/client';

const A = { address: '0xaaa' };
const B = { address: '0xbbb' };

/** Drives the real signedFetchJson so we observe exactly what the server would receive. */
async function approveAndCaptureHeaders(): Promise<Record<string, string>> {
  const spy = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(JSON.stringify({ nonce: 'n', statement: 'STMT', expiresAt: 1 }), { status: 200 }))
    .mockResolvedValueOnce(new Response('{}', { status: 200 }));
  await signedFetchJson('/x', { method: 'POST', body: '{}' });
  return (spy.mock.calls[1]![1] as { headers: Record<string, string> }).headers;
}

beforeEach(() => {
  vi.restoreAllMocks();
  signPersonalMessage.mockReset();
  signPersonalMessage.mockImplementation(async (args: { account?: { address: string } }) => ({
    bytes: 'b', signature: `sig-by-${args.account?.address}`,
  }));
  currentAccount = null;
});
afterEach(() => { setActionSigner(null); });

describe('ActionSignerBridge', () => {
  it('registers a signer that signs the statement with the connected account and reports its address', async () => {
    currentAccount = A;
    render(<ActionSignerBridge />);
    const h = await approveAndCaptureHeaders();
    const arg = signPersonalMessage.mock.calls[0]![0] as { message: Uint8Array; account: unknown };
    expect(new TextDecoder().decode(arg.message)).toBe('STMT');
    expect(arg.account).toBe(A);
    expect(h['x-action-address']).toBe('0xaaa');
    expect(h['x-action-signature']).toBe('sig-by-0xaaa');
  });

  it('clears the signer when the wallet disconnects', async () => {
    currentAccount = A;
    const { rerender } = render(<ActionSignerBridge />);
    currentAccount = null;
    rerender(<ActionSignerBridge />);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ nonce: 'n', statement: 'S', expiresAt: 1 }), { status: 200 }));
    await expect(signedFetchJson('/x', { method: 'POST', body: '{}' })).rejects.toMatchObject({ code: 'NO_SIGNER' });
    expect(signPersonalMessage).not.toHaveBeenCalled();
  });

  it('clears the signer on unmount', async () => {
    currentAccount = A;
    const { unmount } = render(<ActionSignerBridge />);
    unmount();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ nonce: 'n', statement: 'S', expiresAt: 1 }), { status: 200 }));
    await expect(signedFetchJson('/x', { method: 'POST', body: '{}' })).rejects.toMatchObject({ code: 'NO_SIGNER' });
  });

  it('after an account switch signs with the NEW account and reports its address', async () => {
    // WHY: a stale closure would sign with B's wallet key... and claim A's address (or vice versa),
    // producing a signature the server rejects or, worse, attributing the approval to the wrong credential.
    currentAccount = A;
    const { rerender } = render(<ActionSignerBridge />);
    currentAccount = B;
    rerender(<ActionSignerBridge />);
    const h = await approveAndCaptureHeaders();
    expect((signPersonalMessage.mock.calls[0]![0] as { account: unknown }).account).toBe(B);
    expect(h['x-action-address']).toBe('0xbbb');
    expect(h['x-action-signature']).toBe('sig-by-0xbbb');
  });
});
