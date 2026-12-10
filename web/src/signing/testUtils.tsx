import { useMemo, useState, type ReactNode } from 'react';
import { SigningCredentialContext, type SigningContextValue, type SigningCredential, type SigningStatus } from './SigningCredentialContext';
import { credentialLabel } from './labels';

export const GOOGLE_ADDRESS = `0x${'1'.repeat(64)}`;
export const WALLET_ADDRESS = `0x${'a'.repeat(64)}`;
export const cred = (kind: SigningCredential['kind'], address: string): SigningCredential => ({ address, kind, label: credentialLabel({ kind, address }) });
export const GOOGLE_CRED = cred('zklogin', GOOGLE_ADDRESS);
export const WALLET_CRED = cred('wallet', WALLET_ADDRESS);

export interface StubSigningProps {
  /** Default: only the Google credential. */
  available?: SigningCredential[];
  /** Address selected at the start; default is the first of `available`. */
  selected?: string;
  /** Default 'ready'. */
  status?: SigningStatus;
  signPersonalMessage?: SigningContextValue['signPersonalMessage'];
  signSponsoredBytes?: SigningContextValue['signSponsoredBytes'];
  restore?: SigningContextValue['restore'];
  /** Whether the account's credentials have been read; default true. False hides the restore line. */
  loaded?: boolean;
  children: ReactNode;
}

/**
 * Stands in for SigningCredentialProvider in component tests: no wallet, no network. `select` really switches the
 * credential (so a test can click a picker and see the result); everything else is what the props say.
 */
export function StubSigningCredentialProvider({
  available = [GOOGLE_CRED], selected, status = 'ready', signPersonalMessage, signSponsoredBytes, restore, loaded = true, children,
}: StubSigningProps) {
  const [picked, setPicked] = useState(selected ?? available[0]?.address ?? null);
  const value = useMemo<SigningContextValue>(() => {
    const credential = available.find((c) => c.address === picked) ?? available[0] ?? null;
    return {
      credential: credential && status !== 'none' ? credential : null,
      status: credential ? status : 'none',
      available,
      select: setPicked,
      loaded,
      restore: restore ?? (async () => {}),
      signPersonalMessage: signPersonalMessage ?? (async (_m: Uint8Array, address: string) => ({ signature: `sig-by-${address}` })),
      signSponsoredBytes: signSponsoredBytes ?? (async (_b: string, address: string) => ({ signature: `tx-sig-by-${address}` })),
    };
  }, [available, picked, status, signPersonalMessage, signSponsoredBytes, restore, loaded]);
  return <SigningCredentialContext.Provider value={value}>{children}</SigningCredentialContext.Provider>;
}
