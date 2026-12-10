import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render } from '@testing-library/react';

// Deliberately NOT mocked: the bridge must not need dApp Kit at all. If it called useCurrentAccount/useDAppKit
// outside a DAppKitProvider these tests would throw.

import { ActionSignerBridge } from './ActionSignerBridge';
import { signedFetchJson, setActionSigner } from '../api/client';
import { GOOGLE_CRED, WALLET_CRED, StubSigningCredentialProvider } from '../signing/testUtils';
import type { StubSigningProps } from '../signing/testUtils';

/** Drives the real signedFetchJson so we observe exactly what the server would receive. */
async function approveAndCaptureHeaders(): Promise<Record<string, string>> {
  const spy = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(JSON.stringify({ nonce: 'n', statement: 'STMT', expiresAt: 1 }), { status: 200 }))
    .mockResolvedValueOnce(new Response('{}', { status: 200 }));
  await signedFetchJson('/x', { method: 'POST', body: '{}' });
  return (spy.mock.calls[1]![1] as { headers: Record<string, string> }).headers;
}
const prepareOnly = () => vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
  new Response(JSON.stringify({ nonce: 'n', statement: 'S', expiresAt: 1 }), { status: 200 }));

const signPersonalMessage = vi.fn();
const ui = (props: Partial<StubSigningProps> = {}) => (
  <StubSigningCredentialProvider signPersonalMessage={signPersonalMessage} {...props}><ActionSignerBridge /></StubSigningCredentialProvider>
);

beforeEach(() => {
  vi.restoreAllMocks();
  signPersonalMessage.mockReset();
  signPersonalMessage.mockImplementation(async () => ({ signature: 'sig-from-signing-credential' }));
});
afterEach(() => { setActionSigner(null); });

describe('ActionSignerBridge', () => {
  it('registers a signer that signs the statement with the signing credential and reports ITS address', async () => {
    render(ui());
    const h = await approveAndCaptureHeaders();
    expect(new TextDecoder().decode(signPersonalMessage.mock.calls[0]![0] as Uint8Array)).toBe('STMT');
    expect(h['x-action-address']).toBe(GOOGLE_CRED.address);
    expect(h['x-action-signature']).toBe('sig-from-signing-credential');
  });

  it('the address it reports is the address it asks to sign as: one read, never one credential named and another signing', async () => {
    // WHY: the server checks the signature against the reported address; a signature by another credential than the
    // one reported is either refused or, worse, attributed to the wrong credential.
    render(ui({ available: [GOOGLE_CRED, WALLET_CRED], selected: WALLET_CRED.address }));
    const h = await approveAndCaptureHeaders();
    expect(signPersonalMessage).toHaveBeenCalledTimes(1);
    expect(signPersonalMessage.mock.calls[0]![1]).toBe(WALLET_CRED.address);
    expect(h['x-action-address']).toBe(WALLET_CRED.address);
  });

  it('after the user selects another credential signs with it and reports its address', async () => {
    // WHY: a stale closure would report one credential's address next to another's signature; the server rejects it
    // or, worse, attributes the approval to the wrong credential.
    const { getByLabelText } = render(
      <StubSigningCredentialProvider available={[GOOGLE_CRED, WALLET_CRED]} signPersonalMessage={signPersonalMessage}>
        <ActionSignerBridge />
        <Select />
      </StubSigningCredentialProvider>,
    );
    act(() => { getByLabelText('use wallet').click(); });
    await vi.waitFor(async () => {
      signPersonalMessage.mockClear();
      const h = await approveAndCaptureHeaders();
      expect(h['x-action-address']).toBe(WALLET_CRED.address);
    });
  });

  it('registers no signer while the credential cannot sign (needs sign-in again / wallet not authorized / none)', async () => {
    for (const status of ['needsReauth', 'walletNotAuthorized', 'none'] as const) {
      const { unmount } = render(ui({ status }));
      prepareOnly();
      await expect(signedFetchJson('/x', { method: 'POST', body: '{}' })).rejects.toMatchObject({ code: 'NO_SIGNER' });
      unmount();
    }
    expect(signPersonalMessage).not.toHaveBeenCalled();
  });

  it('clears the signer when the credential stops being usable', async () => {
    const { rerender } = render(ui());
    rerender(ui({ status: 'needsReauth' }));
    prepareOnly();
    await expect(signedFetchJson('/x', { method: 'POST', body: '{}' })).rejects.toMatchObject({ code: 'NO_SIGNER' });
  });

  it('clears the signer on unmount', async () => {
    const { unmount } = render(ui());
    unmount();
    prepareOnly();
    await expect(signedFetchJson('/x', { method: 'POST', body: '{}' })).rejects.toMatchObject({ code: 'NO_SIGNER' });
  });
});

import { useSigningCredential } from '../signing/SigningCredentialContext';
function Select() {
  const { select } = useSigningCredential();
  return <button type="button" aria-label="use wallet" onClick={() => select(WALLET_CRED.address)} />;
}
