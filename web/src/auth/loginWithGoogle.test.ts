import { vi } from 'vitest';

// Enoki is mocked at the package boundary: wallets are plain objects tagged with
// `provider`, and getSession returns whatever the test sets in `sessions`.
const sessions = new Map<unknown, unknown>();
vi.mock('@mysten/enoki', () => ({
  isEnokiWallet: (w: { provider?: string }) => w.provider !== undefined,
  isGoogleWallet: (w: { provider?: string }) => w.provider === 'google',
  getSession: vi.fn(async (w: unknown) => sessions.get(w) ?? null),
}));
// getWalletFeature(handle, name) -> in tests a "handle" is a plain object with a `features` map.
vi.mock('@wallet-standard/ui', () => ({
  getWalletFeature: (w: { features: Record<string, unknown> }, name: string) => w.features[name],
}));
vi.mock('../api/endpoints', () => ({
  postLoginChallenge: vi.fn(),
  postLogin: vi.fn(),
}));

import { postLoginChallenge, postLogin } from '../api/endpoints';
import { disconnectGoogleWallet, loginWithGoogle } from './loginWithGoogle';

const calls: string[] = [];
const disconnect = vi.fn(async () => { calls.push('disconnect'); });
const standardFeatures = { 'standard:disconnect': { disconnect } };
const google = { name: 'Google', provider: 'google', features: standardFeatures };
const twitch = { name: 'Twitch', provider: 'twitch', features: standardFeatures };
const slush = { name: 'Slush', features: {} };

function makeKit(wallets: unknown[]) {
  return {
    stores: { $wallets: { get: () => wallets } },
    connectWallet: vi.fn(async (_args: { wallet: unknown }) => { calls.push('connect'); return { accounts: [] }; }),
    signPersonalMessage: vi.fn(async (_args: { message: Uint8Array }) => ({ bytes: 'b', signature: 'SIG-FROM-WALLET' })),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  sessions.clear();
  vi.mocked(postLoginChallenge).mockResolvedValue({ nonce: 'N-1', statement: 'STATEMENT-FOR-N-1', expiresAt: 1 });
  vi.mocked(postLogin).mockResolvedValue({ id: 'acc-1', email: 'a@b.co' });
});

it("posts the wallet's jwt, the challenge nonce and the signature over the returned statement", async () => {
  // WHY: the server verifies the signature against the exact statement it issued for this nonce;
  // signing anything else (e.g. the nonce alone) would make every login fail or, worse, sign a blank check.
  const kit = makeKit([slush, twitch, google]);
  sessions.set(google, { jwt: 'JWT-1', maxEpoch: 1, randomness: 'r', expiresAt: 1 });

  const account = await loginWithGoogle(kit as never);

  expect(account).toEqual({ id: 'acc-1', email: 'a@b.co' });
  expect(kit.connectWallet).toHaveBeenCalledWith({ wallet: google });
  const arg = kit.signPersonalMessage.mock.calls[0]![0] as { message: Uint8Array };
  expect(new TextDecoder().decode(arg.message)).toBe('STATEMENT-FOR-N-1');
  expect(postLogin).toHaveBeenCalledWith({ jwt: 'JWT-1', nonce: 'N-1', signature: 'SIG-FROM-WALLET' });
});

it('throws NO_ID_TOKEN when the wallet session has no jwt, without burning a challenge', async () => {
  const kit = makeKit([google]);
  sessions.set(google, { maxEpoch: 1, randomness: 'r', expiresAt: 1 });
  await expect(loginWithGoogle(kit as never)).rejects.toMatchObject({ name: 'ApiClientError', code: 'NO_ID_TOKEN' });
  expect(postLoginChallenge).not.toHaveBeenCalled();
  expect(postLogin).not.toHaveBeenCalled();
});

it('throws NO_ID_TOKEN when the wallet has no session at all', async () => {
  const kit = makeKit([google]);
  await expect(loginWithGoogle(kit as never)).rejects.toMatchObject({ code: 'NO_ID_TOKEN' });
});

it('throws when no Enoki Google wallet is registered, and does not pick a non-Google Enoki wallet', async () => {
  const kit = makeKit([slush, twitch]);
  await expect(loginWithGoogle(kit as never)).rejects.toMatchObject({ code: 'NO_GOOGLE_WALLET' });
  expect(kit.connectWallet).not.toHaveBeenCalled();
});

it('does not post a login when the user rejects the signature', async () => {
  const kit = makeKit([google]);
  sessions.set(google, { jwt: 'JWT-1' });
  kit.signPersonalMessage.mockRejectedValue(new Error('User rejected'));
  await expect(loginWithGoogle(kit as never)).rejects.toThrow('User rejected');
  expect(postLogin).not.toHaveBeenCalled();
});

it('never writes the jwt, nonce or signature to web storage', async () => {
  // WHY: any script on the origin can read web storage; the session is an httpOnly cookie precisely so
  // the token never needs to live anywhere JS can reach. (Enoki's own wallet storage is out of scope.)
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  const kit = makeKit([google]);
  sessions.set(google, { jwt: 'JWT-1' });
  await loginWithGoogle(kit as never);
  expect(setItem).not.toHaveBeenCalled();
  setItem.mockRestore();
});

it('disconnects a Google wallet that already holds a session BEFORE connecting, and posts the fresh jwt, never the stale one', async () => {
  // WHY: Enoki's connect() returns immediately when it already has accounts, and getSession then returns the
  // stored token. Without the disconnect, a second person on a shared browser (or the same user after expiry)
  // would post the previous person's JWT and no Google popup would open.
  const kit = makeKit([google]);
  sessions.set(google, { jwt: 'OLD' });
  kit.connectWallet.mockImplementation(async () => { calls.push('connect'); sessions.set(google, { jwt: 'NEW' }); return { accounts: [] }; });

  await loginWithGoogle(kit as never);

  expect(calls).toEqual(['disconnect', 'connect']);
  expect(postLogin).toHaveBeenCalledWith(expect.objectContaining({ jwt: 'NEW' }));
  expect(postLogin).not.toHaveBeenCalledWith(expect.objectContaining({ jwt: 'OLD' }));
});

it('does not post a token if the stale session could not be disconnected', async () => {
  const kit = makeKit([google]);
  sessions.set(google, { jwt: 'OLD' });
  disconnect.mockRejectedValueOnce(new Error('idb locked'));
  await expect(loginWithGoogle(kit as never)).rejects.toThrow('idb locked');
  expect(kit.connectWallet).not.toHaveBeenCalled();
  expect(postLogin).not.toHaveBeenCalled();
});

describe('disconnectGoogleWallet', () => {
  it('disconnects the Enoki Google wallet itself, not the dApp Kit selected one', async () => {
    // Path 1: the selected wallet is some other wallet; dAppKit.disconnectWallet() would leave Enoki's session behind.
    const kit = makeKit([slush, twitch, google]);
    await disconnectGoogleWallet(kit as never);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(kit.connectWallet).not.toHaveBeenCalled();
  });

  it('does nothing when no Google wallet is registered', async () => {
    await disconnectGoogleWallet(makeKit([slush]) as never);
    expect(disconnect).not.toHaveBeenCalled();
  });
});
