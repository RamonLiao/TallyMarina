import { vi } from 'vitest';
import { setActionSigner } from '../api/client';

/** Prepare answers {nonce,statement}; every later request answers `finalBody`. Registers a fake signer. */
export function stubSignedServer(finalBody: unknown = {}, finalStatus = 200) {
  setActionSigner(async (statement) => ({ signature: `sig(${statement})`, address: '0xabc' }));
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const h = (init.headers ?? {}) as Record<string, string>;
    if (h['x-action-prepare'] === '1') {
      return new Response(JSON.stringify({ nonce: 'n1', statement: 'STATEMENT', expiresAt: 1 }), { status: 200 });
    }
    return new Response(JSON.stringify(finalBody), { status: finalStatus });
  });
  vi.stubGlobal('fetch', fetchMock);
  const finalCalls = () => fetchMock.mock.calls.filter((c) => !((c[1].headers ?? {}) as Record<string, string>)['x-action-prepare']);
  return { fetchMock, finalCalls };
}

export function cleanupSignedServer() {
  setActionSigner(null);
  vi.unstubAllGlobals();
}
