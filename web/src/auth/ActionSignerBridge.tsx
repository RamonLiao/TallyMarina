import { useEffect } from 'react';
import { setActionSigner } from '../api/client';
import { useSigningCredential } from '../signing/SigningCredentialContext';

/**
 * Registers the approval signer for the signing credential, and only while that credential can sign. The reported
 * address is the credential's own address, so signature and address always come from the same credential; the
 * effect re-runs (re-registers) when the selection changes and clears the signer otherwise. dApp Kit's current
 * account plays no part: connecting another wallet does not change who signs.
 */
export function ActionSignerBridge() {
  const { credential, status, signPersonalMessage } = useSigningCredential();
  const address = status === 'ready' ? credential?.address ?? null : null;

  useEffect(() => {
    if (address === null) { setActionSigner(null); return; }
    setActionSigner(async (statement) => {
      // One value, read once: the address reported is the address signed as (never the selection at call time).
      const { signature } = await signPersonalMessage(new TextEncoder().encode(statement), address);
      return { signature, address };
    });
    return () => setActionSigner(null);
  }, [address, signPersonalMessage]);

  return null;
}
