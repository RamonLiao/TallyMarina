import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useDAppKit, useWallets } from '@mysten/dapp-kit-react';
import { isEnokiWallet } from '@mysten/enoki';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { useMe } from '../api/hooks';
import { useAuth } from '../auth/AuthContext';
import { credentialLabel } from './labels';
import { findAccountOwner, signPersonalMessageWith, signTransactionWith } from './walletAccess';

export interface SigningCredential { address: string; kind: 'zklogin' | 'wallet'; label: string }
export type SigningStatus = 'ready' | 'needsReauth' | 'walletNotAuthorized' | 'none';

export interface SigningCredentialValue {
  /** The credential the app signs with now; null when signed out or the account has none. */
  credential: SigningCredential | null;
  status: SigningStatus;
  /** The account's unrevoked credentials (from /auth/me), whether or not their wallet is connected. */
  available: SigningCredential[];
  /** Remembers `address` (only the address, per account) as the signing credential. Unknown addresses are ignored. */
  select(address: string): void;
  /** needsReauth / none: Google sign-in again. walletNotAuthorized: connect the external wallet again. Rejects when not completed. */
  restore(): Promise<void>;
  /**
   * Sign as `address`, which must be one of `available` and ready in this browser at call time; otherwise this rejects
   * with SigningUnavailableError and no wallet is asked. The current selection plays no part: a caller that named a
   * credential (the confirm box) passes its address, so a later change of selection never changes who signs.
   */
  signPersonalMessage(message: Uint8Array, address: string): Promise<{ signature: string }>;
  signSponsoredBytes(bytesB64: string, address: string): Promise<{ signature: string }>;
}

/** Signing was asked for an address that cannot sign now. `CREDENTIAL_NOT_OWNED`: not one of the account's credentials. `NO_SIGNER`: no wallet in this browser exposes it. */
export class SigningUnavailableError extends Error {
  readonly code: 'CREDENTIAL_NOT_OWNED' | 'NO_SIGNER';
  constructor(code: 'CREDENTIAL_NOT_OWNED' | 'NO_SIGNER', message: string) {
    super(message);
    this.name = 'SigningUnavailableError';
    this.code = code;
  }
}

/** Internal: the hook's value plus whether this account's /auth/me has been read (not part of the documented hook shape). */
export type SigningContextValue = SigningCredentialValue & { loaded: boolean };
export const SigningCredentialContext = createContext<SigningContextValue | null>(null);

export const signingStorageKey = (accountId: string) => `subledger.signingCredential.${accountId}`;

function readStored(accountId: string | null): string | null {
  if (!accountId) return null;
  try { return localStorage.getItem(signingStorageKey(accountId)); } catch { return null; }
}
function writeStored(accountId: string, address: string | null): void {
  try {
    if (address === null) localStorage.removeItem(signingStorageKey(accountId));
    else localStorage.setItem(signingStorageKey(accountId), address);
  } catch { /* storage unavailable: the selection simply does not persist */ }
}
// Which wallet last signed for an external credential, so "Reconnect wallet" can ask THAT one even when the browser
// has several (dApp Kit always registers Slush next to whatever extension is installed). A name only; no key material.
const walletHintKey = (accountId: string, address: string) => `subledger.signingWallet.${accountId}.${normalizeSuiAddress(address)}`;
function readWalletHint(accountId: string, address: string): string | null {
  try { return localStorage.getItem(walletHintKey(accountId, address)); } catch { return null; }
}
function writeWalletHint(accountId: string, address: string, walletName: string): void {
  try { if (localStorage.getItem(walletHintKey(accountId, address)) !== walletName) localStorage.setItem(walletHintKey(accountId, address), walletName); } catch { /* the hint is optional */ }
}
const sameAddress = (a: string, b: string) => normalizeSuiAddress(a) === normalizeSuiAddress(b);

/**
 * The credential the app signs with is chosen here and nowhere else: dApp Kit's current account (which any
 * "Connect wallet" changes) is never read for signing. Signing finds the wallet that exposes the credential's
 * address (see walletAccess.ts) and fails rather than use any other account.
 */
export function SigningCredentialProvider({ children }: { children: ReactNode }) {
  const dAppKit = useDAppKit();
  const wallets = useWallets();
  const { account, login } = useAuth();
  const me = useMe();
  const accountId = account?.id ?? null;
  const [, bump] = useState(0);

  const available = useMemo<SigningCredential[]>(
    () => (accountId && me.data?.account.id === accountId
      ? me.data.credentials.map((c) => ({ address: c.address, kind: c.kind, label: credentialLabel(c) }))
      : []),
    [accountId, me.data],
  );

  const stored = readStored(accountId);
  const credential = useMemo<SigningCredential | null>(() => {
    if (available.length === 0) return null;
    const chosen = stored ? available.find((c) => sameAddress(c.address, stored)) : undefined;
    return chosen ?? available.find((c) => c.kind === 'zklogin') ?? available[0]!;
  }, [available, stored]);

  // A stored choice that is no longer one of the account's credentials (revoked, or from a stale write) is dropped.
  const loaded = accountId !== null && me.data?.account.id === accountId;
  useEffect(() => {
    if (loaded && accountId && stored && !available.some((c) => sameAddress(c.address, stored))) {
      writeStored(accountId, null);
      bump((n) => n + 1);
    }
  }, [loaded, accountId, stored, available]);


  const owner = credential ? findAccountOwner(wallets, credential.address, credential.kind) : null;
  const status: SigningStatus = !credential
    ? 'none'
    : owner ? 'ready' : credential.kind === 'zklogin' ? 'needsReauth' : 'walletNotAuthorized';
  const ownerName = credential?.kind === 'wallet' ? owner?.wallet.name ?? null : null;
  useEffect(() => {
    if (accountId && credential && ownerName) writeWalletHint(accountId, credential.address, ownerName);
  }, [accountId, credential, ownerName]);

  // Restoring reads the latest selection at call time; signing reads the latest credentials and wallets at call time.
  const live = useRef({ credential, available, accountId, login });
  live.current = { credential, available, accountId, login };

  const select = useCallback((address: string) => {
    const { available: list, accountId: id } = live.current;
    const hit = list.find((c) => sameAddress(c.address, address));
    if (!id || !hit) return;
    writeStored(id, hit.address);
    bump((n) => n + 1);
  }, []);

  // The account that signs is the wallet account of exactly `address`, or none: never the selection as it is now.
  const target = useCallback((address: string) => {
    // The account's credentials as they are NOW: one revoked (or a sign-out) since the action started must not sign.
    const c = live.current.available.find((x) => sameAddress(x.address, address));
    if (!c) throw new SigningUnavailableError('CREDENTIAL_NOT_OWNED', 'That signing credential is no longer linked to your account. Choose another under Signing credentials.');
    // Looked up in the wallets as they are NOW: a wallet that dropped the account since the last render must not sign.
    const ref = findAccountOwner(dAppKit.stores.$wallets.get(), c.address, c.kind);
    if (!ref) throw new SigningUnavailableError('NO_SIGNER', `${c.label} is not available for signing in this browser.`);
    return { ref, chain: `sui:${dAppKit.stores.$currentNetwork.get()}` as const };
  }, [dAppKit]);

  const signPersonalMessage = useCallback(async (message: Uint8Array, address: string) => {
    const { ref, chain } = target(address);
    return signPersonalMessageWith(ref, message, chain);
  }, [target]);

  const signSponsoredBytes = useCallback(async (bytesB64: string, address: string) => {
    const { ref, chain } = target(address);
    return signTransactionWith(ref, bytesB64, chain);
  }, [target]);

  const restore = useCallback(async () => {
    const c = live.current.credential;
    if (!c || c.kind === 'zklogin') { await live.current.login(); return; }
    const external = dAppKit.stores.$wallets.get().filter((w) => !isEnokiWallet(w));
    const hint = live.current.accountId ? readWalletHint(live.current.accountId, c.address) : null;
    const hinted = hint ? external.find((w) => w.name === hint) : undefined;
    if (hinted) { await dAppKit.connectWallet({ wallet: hinted }); return; }
    // No known wallet: prefer wallets that are connected at all (they only lack this address); otherwise any registered one.
    const connected = external.filter((w) => w.accounts.length > 0);
    const pool = connected.length > 0 ? connected : external;
    if (pool.length === 0) throw new Error('No wallet extension detected in this browser.');
    if (pool.length > 1) throw new Error('More than one wallet is available. Connect the right one with "Add external wallet".');
    await dAppKit.connectWallet({ wallet: pool[0]! });
  }, [dAppKit]);

  const value = useMemo<SigningContextValue>(
    () => ({ credential, status, available, select, restore, signPersonalMessage, signSponsoredBytes, loaded }),
    [credential, status, available, select, restore, signPersonalMessage, signSponsoredBytes, loaded],
  );
  return <SigningCredentialContext.Provider value={value}>{children}</SigningCredentialContext.Provider>;
}

export function useSigningContext(): SigningContextValue {
  const v = useContext(SigningCredentialContext);
  if (!v) throw new Error('useSigningCredential / SigningRestore must be used inside <SigningCredentialProvider>');
  return v;
}

export function useSigningCredential(): SigningCredentialValue {
  const { loaded: _loaded, ...value } = useSigningContext();
  return value;
}
