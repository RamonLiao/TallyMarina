/**
 * The signing credential is chosen by the user and stays put when dApp Kit's current account changes.
 * Fakes: the registered wallets (wallet-standard shaped, one object per wallet, features as spies) and the dApp Kit
 * hooks over them. Real: AuthProvider, the query layer, the provider under test, loginWithGoogle's disconnect.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { Transaction } from '@mysten/sui/transactions';
import { toBase64 } from '@mysten/sui/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// dApp Kit hands out UI-registry accounts; the wallet-standard feature must receive the wallet's own (raw) account.
const RAW = new WeakSet<object>();
const acct = (address: string) => { const raw = { address }; RAW.add(raw); return { address, raw }; };
interface FakeWallet {
  name: string;
  isEnoki: boolean;
  accounts: Array<{ address: string; raw: { address: string } }>;
  features: Record<string, unknown>;
}
const signPersonalMessageOf = (w: () => FakeWallet) =>
  vi.fn(async ({ account }: { message: Uint8Array; account: { address: string } }) => {
    if (!RAW.has(account)) throw new Error('account is not one of the wallet\'s own accounts');
    return { bytes: 'b', signature: `sig-by-${account.address}-via-${w().name}` };
  });

let registered: FakeWallet[] = [];
let currentAccount: { address: string } | null = null;
const listeners = new Set<() => void>();
const setRegistered = (w: FakeWallet[]) => { registered = w; listeners.forEach((l) => l()); };
const kit = {
  connectWallet: vi.fn(async () => {}),
  disconnectWallet: vi.fn(async () => {}),
  signPersonalMessage: vi.fn(async () => ({ signature: 'dapp-kit-current-account-signature', bytes: 'b' })),
  stores: { $wallets: { get: () => registered }, $currentNetwork: { get: () => 'testnet' } },
};
vi.mock('@mysten/dapp-kit-react', async () => {
  const React = await import('react');
  return {
    useDAppKit: () => kit,
    useWallets: () => React.useSyncExternalStore((cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => registered),
    useCurrentAccount: () => currentAccount,
  };
});
vi.mock('@mysten/enoki', () => ({
  isEnokiWallet: (w: FakeWallet) => w.isEnoki,
  isGoogleWallet: (w: FakeWallet) => w.isEnoki,
  getSession: async () => null,
}));
vi.mock('@wallet-standard/ui-registry', () => ({
  getWalletAccountForUiWalletAccount: (a: { raw: object }) => a.raw,
}));
vi.mock('@wallet-standard/ui', () => ({
  getWalletFeature: (w: FakeWallet, name: string) => {
    if (!(name in w.features)) throw new Error(`feature ${name} missing on ${w.name}`);
    return w.features[name];
  },
}));
vi.mock('../auth/loginWithGoogle', async (orig) => ({ ...(await orig<typeof import('../auth/loginWithGoogle')>()), loginWithGoogle: vi.fn() }));

import * as endpoints from '../api/endpoints';
import { fetchJson } from '../api/client';
import { createAppQueryClient } from '../api/queryClient';
import { AuthProvider } from '../auth/AuthContext';
import { loginWithGoogle } from '../auth/loginWithGoogle';
import { SigningRestore } from './SigningCredentialPicker';
import { SigningCredentialProvider, signingStorageKey, useSigningCredential, type SigningCredentialValue } from './SigningCredentialContext';
import { useChainAction } from '../api/chain';
import type { Spy } from '../test/chainFixtures';

const GOOGLE = `0x${'1'.repeat(64)}`;
const EXT = `0x${'a'.repeat(64)}`;
const OTHER_EXT = `0x${'b'.repeat(64)}`;
const ACCOUNT_ID = 'acc-me';
const ME = {
  account: { id: ACCOUNT_ID, email: 'me@x.co' },
  credentials: [
    { address: GOOGLE, kind: 'zklogin' as const, addedAt: '2026-12-01T00:00:00.000Z' },
    { address: EXT, kind: 'wallet' as const, addedAt: '2026-12-02T00:00:00.000Z' },
  ],
};
const KEY = signingStorageKey(ACCOUNT_ID);

let googleWallet: FakeWallet;
let slush: FakeWallet;
let signTransaction: ReturnType<typeof vi.fn>;
const mkWallet = (name: string, isEnoki: boolean, addresses: string[]): FakeWallet => {
  const w: FakeWallet = { name, isEnoki, accounts: addresses.map(acct), features: {} };
  w.features['sui:signPersonalMessage'] = { signPersonalMessage: signPersonalMessageOf(() => w) };
  w.features['sui:signTransaction'] = { signTransaction: vi.fn() };
  w.features['standard:disconnect'] = { disconnect: vi.fn(async () => { w.accounts = []; }) };
  return w;
};
const personalSpy = (w: FakeWallet) => (w.features['sui:signPersonalMessage'] as { signPersonalMessage: ReturnType<typeof vi.fn> }).signPersonalMessage;
const txSpy = (w: FakeWallet) => (w.features['sui:signTransaction'] as { signTransaction: ReturnType<typeof vi.fn> }).signTransaction;

let latest: SigningCredentialValue;
function Probe() { latest = useSigningCredential(); return <output aria-label="probe">{latest.credential?.address ?? 'none'}|{latest.status}</output>; }
function mount() {
  const qc = createAppQueryClient({ retry: false });
  const tree = (
    <QueryClientProvider client={qc}><AuthProvider><SigningCredentialProvider><Probe /></SigningCredentialProvider></AuthProvider></QueryClientProvider>
  );
  return { qc, ...render(tree) };
}
const probe = () => screen.getByLabelText('probe').textContent;
const settled = async (expected: string) => { await waitFor(() => expect(probe()).toBe(expected)); };

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  kit.connectWallet.mockReset(); kit.connectWallet.mockResolvedValue(undefined);
  kit.signPersonalMessage.mockClear();
  vi.mocked(loginWithGoogle).mockReset();
  googleWallet = mkWallet('Google', true, [GOOGLE]);
  slush = mkWallet('Slush', false, [EXT]);
  currentAccount = { address: GOOGLE };
  registered = [googleWallet, slush];
  vi.spyOn(endpoints, 'getMe').mockResolvedValue(ME);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('which credential is selected', () => {
  it('defaults to the Google credential and lists the account\'s credentials with their labels', async () => {
    mount();
    await settled(`${GOOGLE}|ready`);
    expect(latest.credential).toEqual({ address: GOOGLE, kind: 'zklogin', label: 'Google sign-in · 0x1111…1111' });
    expect(latest.available.map((c) => c.label)).toEqual(['Google sign-in · 0x1111…1111', 'External wallet · 0xaaaa…aaaa']);
  });

  it('select() stores only the address under the per-account key and survives a refresh', async () => {
    const first = mount();
    await settled(`${GOOGLE}|ready`);
    act(() => latest.select(EXT));
    await settled(`${EXT}|ready`);
    expect(localStorage.getItem(KEY)).toBe(EXT);
    expect(Object.keys(localStorage).filter((k) => k.startsWith('subledger.signingCredential.'))).toEqual([KEY]);
    first.unmount();
    mount(); // "refresh"
    await settled(`${EXT}|ready`);
  });

  it('select() ignores an address that is not one of the account\'s credentials', async () => {
    // WHY: a stored address that is not the account's would later be cleared as stale anyway; never let it become the signer.
    mount();
    await settled(`${GOOGLE}|ready`);
    const write = vi.spyOn(Storage.prototype, 'setItem');
    act(() => latest.select(OTHER_EXT));
    expect(write).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(latest.credential?.address).toBe(GOOGLE);
  });

  it('compares addresses after normalization (stored upper case still selects the listed credential)', async () => {
    localStorage.setItem(KEY, `0x${'A'.repeat(64)}`);
    mount();
    await settled(`${EXT}|ready`);
  });

  it('a stored address that is no longer one of the account\'s credentials (revoked) falls back to Google and clears the stored value', async () => {
    // WHY: a revoked wallet must not stay the signing credential; the server would answer CREDENTIAL_NOT_OWNED on every action.
    localStorage.setItem(KEY, EXT);
    vi.spyOn(endpoints, 'getMe').mockResolvedValue({ ...ME, credentials: [ME.credentials[0]!] });
    mount();
    await settled(`${GOOGLE}|ready`);
    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull());
  });

  it('a selection stored for another account is not used', async () => {
    localStorage.setItem(signingStorageKey('someone-else'), EXT);
    mount();
    await settled(`${GOOGLE}|ready`);
    expect(localStorage.getItem(signingStorageKey('someone-else'))).toBe(EXT);
  });

  it('with no Google credential the first remaining credential is the default', async () => {
    vi.spyOn(endpoints, 'getMe').mockResolvedValue({ ...ME, credentials: [ME.credentials[1]!] });
    mount();
    await settled(`${EXT}|ready`);
  });
});

describe('the connected wallet does not move the signing credential (C7)', () => {
  it('connecting an external wallet changes dApp Kit\'s current account, not the credential or the signing account', async () => {
    mount();
    await settled(`${GOOGLE}|ready`);
    const before = latest.credential;
    // what dAppKit.connectWallet does to the app: its current account becomes the external wallet's.
    currentAccount = { address: EXT };
    await act(async () => { await kit.connectWallet(); setRegistered([...registered]); });
    expect(latest.credential).toEqual(before);
    expect(latest.credential?.address).toBe(GOOGLE);
    await act(async () => { await latest.signPersonalMessage(new TextEncoder().encode('statement'), GOOGLE); });
    expect(personalSpy(googleWallet)).toHaveBeenCalledTimes(1);
    expect(personalSpy(googleWallet).mock.calls[0]![0].account.address).toBe(GOOGLE);
    expect(personalSpy(slush)).not.toHaveBeenCalled();
    expect(kit.signPersonalMessage).not.toHaveBeenCalled(); // dApp Kit's own "sign with the current account" is never used
  });

  it('signs with the wallet that owns the selected credential, whatever dApp Kit currently points at', async () => {
    mount();
    await settled(`${GOOGLE}|ready`);
    act(() => latest.select(EXT));
    await settled(`${EXT}|ready`);
    currentAccount = { address: GOOGLE };
    const message = new TextEncoder().encode('statement');
    let out!: { signature: string };
    await act(async () => { out = await latest.signPersonalMessage(message, EXT); });
    expect(out.signature).toBe(`sig-by-${EXT}-via-Slush`);
    expect(personalSpy(slush).mock.calls[0]![0].message).toBe(message);
    expect(personalSpy(googleWallet)).not.toHaveBeenCalled();
  });
});

describe('status', () => {
  it('needsReauth when the Google wallet holds no session; walletNotAuthorized for an external wallet that is not connected', async () => {
    googleWallet.accounts = [];
    slush.accounts = [];
    mount();
    await settled(`${GOOGLE}|needsReauth`);
    act(() => latest.select(EXT));
    await settled(`${EXT}|walletNotAuthorized`);
  });

  it('a wallet exposing a different account than the selected address is walletNotAuthorized and is never asked to sign', async () => {
    // WHY: signing with "whatever account the wallet has" would attribute an approval to an address the user did not choose.
    slush.accounts = [acct(OTHER_EXT)];
    localStorage.setItem(KEY, EXT);
    mount();
    await settled(`${EXT}|walletNotAuthorized`);
    await expect(latest.signPersonalMessage(new Uint8Array([1]), EXT)).rejects.toThrow();
    await expect(latest.signSponsoredBytes('AAAA', EXT)).rejects.toThrow();
    expect(personalSpy(slush)).not.toHaveBeenCalled();
    expect(txSpy(slush)).not.toHaveBeenCalled();
    expect(personalSpy(googleWallet)).not.toHaveBeenCalled();
  });

  it('an address exposed only by a wallet of the wrong kind does not count (an external wallet cannot stand in for the Google credential)', async () => {
    googleWallet.accounts = [];
    slush.accounts = [acct(GOOGLE)];
    mount();
    await settled(`${GOOGLE}|needsReauth`);
    await expect(latest.signPersonalMessage(new Uint8Array([1]), GOOGLE)).rejects.toThrow();
    expect(personalSpy(slush)).not.toHaveBeenCalled();
  });

  it('becomes ready when the wallet appears later (a wallet that registers or reconnects after mount)', async () => {
    slush.accounts = [];
    localStorage.setItem(KEY, EXT);
    mount();
    await settled(`${EXT}|walletNotAuthorized`);
    act(() => setRegistered([googleWallet, { ...slush, accounts: [acct(EXT)] }]));
    await settled(`${EXT}|ready`);
  });

  it('none when the session cannot be confirmed (signed out) and when the account has no credential', async () => {
    vi.spyOn(endpoints, 'getMe').mockRejectedValue(new Error('401'));
    const out = mount();
    await settled('none|none');
    out.unmount();
    vi.spyOn(endpoints, 'getMe').mockResolvedValue({ ...ME, credentials: [] });
    mount();
    await settled('none|none');
    expect(latest.available).toEqual([]);
  });
});

describe('restore', () => {
  it('needsReauth: runs the Google sign-in flow', async () => {
    googleWallet.accounts = [];
    vi.mocked(loginWithGoogle).mockResolvedValue(ME.account);
    mount();
    await settled(`${GOOGLE}|needsReauth`);
    await act(async () => { await latest.restore(); });
    expect(loginWithGoogle).toHaveBeenCalledTimes(1);
  });

  it('walletNotAuthorized: asks the external wallet to connect again', async () => {
    slush.accounts = [];
    localStorage.setItem(KEY, EXT);
    mount();
    await settled(`${EXT}|walletNotAuthorized`);
    await act(async () => { await latest.restore(); });
    expect(kit.connectWallet).toHaveBeenCalledTimes(1);
    expect((kit.connectWallet.mock.calls[0] as unknown as [{ wallet: FakeWallet }])[0].wallet).toBe(slush);
    expect(loginWithGoogle).not.toHaveBeenCalled();
  });

  it('walletNotAuthorized with several wallets: the wallet that last signed for this credential is the one asked again', async () => {
    // WHY: dApp Kit always registers Slush next to the installed extension; "more than one wallet" is the normal case.
    const other = mkWallet('Other', false, []);
    setRegistered([googleWallet, other, slush]);
    localStorage.setItem(KEY, EXT);
    mount();
    await settled(`${EXT}|ready`); // slush signs: its name is remembered
    act(() => setRegistered([googleWallet, other, { ...slush, accounts: [] }]));
    await settled(`${EXT}|walletNotAuthorized`);
    await act(async () => { await latest.restore(); });
    expect((kit.connectWallet.mock.calls[0] as unknown as [{ wallet: FakeWallet }])[0].wallet.name).toBe('Slush');
  });

  it('walletNotAuthorized with several wallets and none connected: connects nothing, says which way to go', async () => {
    // WHY: guessing a wallet would prompt the wrong extension; the user picks one under "Add external wallet".
    slush.accounts = [];
    const other = mkWallet('Other', false, []);
    setRegistered([googleWallet, slush, other]);
    localStorage.setItem(KEY, EXT);
    mount();
    await settled(`${EXT}|walletNotAuthorized`);
    await expect(latest.restore()).rejects.toThrow(/Add external wallet/);
    expect(kit.connectWallet).not.toHaveBeenCalled();
  });

  it('walletNotAuthorized with several wallets: the one that is connected at all is asked again', async () => {
    slush.accounts = [acct(OTHER_EXT)];
    const other = mkWallet('Other', false, []);
    setRegistered([googleWallet, other, slush]);
    localStorage.setItem(KEY, EXT);
    mount();
    await settled(`${EXT}|walletNotAuthorized`);
    await act(async () => { await latest.restore(); });
    expect((kit.connectWallet.mock.calls[0] as unknown as [{ wallet: FakeWallet }])[0].wallet).toBe(slush);
  });

  it('walletNotAuthorized with no external wallet installed rejects', async () => {
    slush.accounts = [];
    setRegistered([googleWallet]);
    localStorage.setItem(KEY, EXT);
    mount();
    await settled(`${EXT}|walletNotAuthorized`);
    await expect(latest.restore()).rejects.toThrow(/No wallet extension/);
  });

  it('a restore that fails rejects (the caller shows "Nothing was signed")', async () => {
    googleWallet.accounts = [];
    vi.mocked(loginWithGoogle).mockRejectedValue(new Error('popup closed'));
    mount();
    await settled(`${GOOGLE}|needsReauth`);
    await expect(latest.restore()).rejects.toThrow('popup closed');
  });
});

describe('session lost', () => {
  it('a 401 signs the Enoki wallet out and the status becomes none', async () => {
    // WHY: Enoki keeps its own session; if it survived a lost server session, the next sign-in could reuse someone else's key.
    mount();
    await settled(`${GOOGLE}|ready`);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'login required' } }), { status: 401 }));
    await act(async () => { await fetchJson('/anything').catch(() => {}); });
    await waitFor(() => expect((googleWallet.features['standard:disconnect'] as { disconnect: ReturnType<typeof vi.fn> }).disconnect).toHaveBeenCalledTimes(1));
    await settled('none|none');
  });
});

describe('signSponsoredBytes', () => {
  const buildBytes = async (gasBudget: number) => {
    const tx = new Transaction();
    tx.setSender(GOOGLE);
    tx.setGasPrice(1000);
    tx.setGasBudget(gasBudget);
    tx.setGasPayment([{ objectId: `0x${'c'.repeat(64)}`, version: '1', digest: '11111111111111111111111111111111' }]);
    tx.moveCall({ target: '0x2::clock::timestamp_ms', arguments: [tx.pure.u64(7)] });
    return toBase64(await tx.build());
  };

  it('hands the sponsored transaction to the selected credential\'s wallet and returns its signature', async () => {
    const issued = await buildBytes(1_000_000);
    txSpy(googleWallet).mockImplementation(async ({ account }: { account: { address: string } }) => {
      if (!RAW.has(account)) throw new Error('account is not one of the wallet\'s own accounts');
      return { bytes: issued, signature: `tx-sig-by-${account.address}` };
    });
    mount();
    await settled(`${GOOGLE}|ready`);
    let out!: { signature: string };
    await act(async () => { out = await latest.signSponsoredBytes(issued, GOOGLE); });
    expect(out).toEqual({ signature: `tx-sig-by-${GOOGLE}` });
    const arg = txSpy(googleWallet).mock.calls[0]![0] as { account: { address: string }; chain: string; transaction: unknown };
    expect(arg.account.address).toBe(GOOGLE);
    expect(arg.chain).toBe('sui:testnet');
    expect(arg.transaction).toBeInstanceOf(Transaction);
    expect(txSpy(slush)).not.toHaveBeenCalled();
  });

  it('refuses to return a signature when the wallet signed different bytes than the server issued', async () => {
    // WHY: Enoki rebuilds the transaction before signing; a signature over other bytes would not match the sponsored
    // transaction (and must never be sent to the server as if it did).
    const issued = await buildBytes(1_000_000);
    const rebuilt = await buildBytes(2_000_000);
    expect(rebuilt).not.toBe(issued);
    txSpy(googleWallet).mockResolvedValue({ bytes: rebuilt, signature: 'sig-over-other-bytes' });
    mount();
    await settled(`${GOOGLE}|ready`);
    await expect(latest.signSponsoredBytes(issued, GOOGLE)).rejects.toThrow(/different bytes/i);
  });

  it('does not touch the wallet when the status is not ready', async () => {
    googleWallet.accounts = [];
    mount();
    await settled(`${GOOGLE}|needsReauth`);
    await expect(latest.signSponsoredBytes(await buildBytes(1), GOOGLE)).rejects.toThrow();
    expect(txSpy(googleWallet)).not.toHaveBeenCalled();
  });

  it('refuses an address that is not one of the account\'s credentials, without touching any wallet', async () => {
    // WHY: the address to sign as comes from the caller; only the account's own credentials may ever sign.
    slush.accounts = [acct(EXT), acct(OTHER_EXT)];
    mount();
    await settled(`${GOOGLE}|ready`);
    await expect(latest.signSponsoredBytes(await buildBytes(1), OTHER_EXT)).rejects.toThrow();
    await expect(latest.signPersonalMessage(new Uint8Array([1]), OTHER_EXT)).rejects.toThrow();
    expect(txSpy(slush)).not.toHaveBeenCalled();
    expect(personalSpy(slush)).not.toHaveBeenCalled();
    expect(txSpy(googleWallet)).not.toHaveBeenCalled();
  });
});

describe('one chain action is signed by the credential it started with (the one the confirm box named)', () => {
  // WHY: the server prepared bytes whose sender is the credential named in the confirm box. If another credential's
  // wallet signed them (the user switched in the picker, or the first one was revoked meanwhile), the chain would refuse
  // them after a "submitted" message, and for the Google credential the user would never even see a prompt.
  let issued: string;
  let release!: () => void;
  let execute: Spy;
  let action: ReturnType<typeof useChainAction>;
  function ActionProbe() { action = useChainAction('e1'); return null; }
  const mountWithAction = () => {
    const qc = createAppQueryClient({ retry: false });
    render(
      <QueryClientProvider client={qc}><AuthProvider><SigningCredentialProvider><Probe /><ActionProbe /></SigningCredentialProvider></AuthProvider></QueryClientProvider>,
    );
    return qc;
  };
  beforeEach(async () => {
    const tx = new Transaction();
    tx.setSender(EXT);
    tx.setGasPrice(1000);
    tx.setGasBudget(1_000_000);
    tx.setGasPayment([{ objectId: `0x${'c'.repeat(64)}`, version: '1', digest: '11111111111111111111111111111111' }]);
    tx.moveCall({ target: '0x2::clock::timestamp_ms', arguments: [tx.pure.u64(7)] });
    issued = toBase64(await tx.build());
    for (const w of [googleWallet, slush]) {
      txSpy(w).mockImplementation(async ({ account }: { account: { address: string } }) => ({ bytes: issued, signature: `tx-sig-by-${account.address}-via-${w.name}` }));
    }
    vi.spyOn(endpoints, 'getChainView').mockResolvedValue({} as never);
    vi.spyOn(endpoints, 'getAnchors').mockResolvedValue({ anchors: [], inclusionProof: null });
    vi.spyOn(endpoints, 'prepareChainTx').mockImplementation(() => new Promise((r) => { release = () => r({ bytes: issued, digest: 'DIGEST-A' }); }));
    execute = vi.spyOn(endpoints, 'executeChainTx').mockResolvedValue({ status: 'SUCCEEDED', chain: {} as never, anchor: null });
  });

  async function startAs(address: string) {
    localStorage.setItem(KEY, address);
    const qc = mountWithAction();
    await settled(`${address}|ready`);
    let run!: Promise<unknown>;
    act(() => { run = action.run({ kind: 'createChain' }).catch((e: unknown) => e); });
    await waitFor(() => expect(endpoints.prepareChainTx).toHaveBeenCalledWith('e1', { sender: address, intent: { kind: 'createChain' } }));
    return { qc, finish: async () => { let out: unknown; await act(async () => { release(); out = await run; }); return out; } };
  }

  it('the selection switched A -> B while the server prepared: A\'s wallet signs, and execute carries A\'s signature', async () => {
    const { finish } = await startAs(EXT);
    act(() => latest.select(GOOGLE));
    await settled(`${GOOGLE}|ready`);
    await finish();
    expect(txSpy(slush)).toHaveBeenCalledTimes(1);
    expect((txSpy(slush).mock.calls[0]![0] as { account: { address: string } }).account.address).toBe(EXT);
    expect(txSpy(googleWallet)).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith('e1', { digest: 'DIGEST-A', signature: `tx-sig-by-${EXT}-via-Slush` });
  });

  it('A was revoked while the server prepared: nothing is signed or executed, and the reason is readable', async () => {
    const { qc, finish } = await startAs(EXT);
    vi.mocked(endpoints.getMe).mockResolvedValue({ ...ME, credentials: [ME.credentials[0]!] });
    await act(async () => { await qc.refetchQueries({ queryKey: ['me'], type: 'all' }); });
    await settled(`${GOOGLE}|ready`); // the selection fell back to the Google credential
    const err = await finish();
    expect(txSpy(googleWallet)).not.toHaveBeenCalled();
    expect(txSpy(slush)).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect((err as Error).message).toBe('That signing credential is no longer linked to your account. Choose another under Signing credentials.');
    await waitFor(() => expect(action.error?.message).toBe((err as Error).message));
  });

  it('A\'s wallet dropped the account while the server prepared (B selected meanwhile): nothing is signed or executed', async () => {
    const { finish } = await startAs(EXT);
    act(() => { latest.select(GOOGLE); setRegistered([googleWallet, { ...slush, accounts: [] }]); });
    await settled(`${GOOGLE}|ready`);
    const err = await finish();
    expect(txSpy(googleWallet)).not.toHaveBeenCalled();
    expect(txSpy(slush)).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect((err as Error).message).toBe('The credential used for signing cannot sign right now. Restore it and try again.');
  });
});

describe('SigningRestore while the account is not loaded', () => {
  const mountRestore = () => {
    const qc = createAppQueryClient({ retry: false });
    return render(
      <QueryClientProvider client={qc}><AuthProvider><SigningCredentialProvider><SigningRestore /></SigningCredentialProvider></AuthProvider></QueryClientProvider>,
    );
  };
  const line = /no signing credential|expired for signing|not connected in this browser/;

  it('shows no restore line while /auth/me is still loading', async () => {
    // WHY: "no credential" is not known yet; the button would start a full Google re-login for nothing.
    vi.spyOn(endpoints, 'getMe').mockReturnValue(new Promise(() => {}));
    mountRestore();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText(line)).toBeNull();
    expect(screen.queryByRole('button', { name: /Sign in with Google again|Reconnect wallet/ })).toBeNull();
  });

  it('shows no restore line when the credentials could not be read (that is not a credential problem)', async () => {
    // the shell's credential read is the first /auth/me call (child effects run first), the session check the second
    vi.spyOn(endpoints, 'getMe').mockRejectedValueOnce(new Error('network')).mockResolvedValue(ME);
    mountRestore();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(line)).toBeNull();
  });

  it('shows the "no signing credential" line once loaded with no credential', async () => {
    vi.spyOn(endpoints, 'getMe').mockResolvedValue({ ...ME, credentials: [] });
    mountRestore();
    expect(await screen.findByText('There is no signing credential for this account.')).toBeInTheDocument();
  });
});
