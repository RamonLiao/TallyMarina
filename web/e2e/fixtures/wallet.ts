import type { Page } from '@playwright/test';

export interface MockWalletOptions {
  /** Must be a valid normalized Sui address (0x + 64 hex chars). */
  address: string;
  /**
   * Controls what signPersonalMessage resolves with.
   * - 'success'  → returns { bytes: '<hex>', signature: '<hex>' }
   * - 'garbage'  → returns an invalid signature string
   * - 'hang'     → never resolves (simulates busy/timeout)
   */
  signResult?: 'success' | 'garbage' | 'hang';
  /**
   * When true, seed dapp-kit's selected-wallet localStorage key so it
   * auto-reconnects to the mock wallet on load — bypassing the connect
   * dialog (which is fragile/unreliable headless). dapp-kit's autoConnect
   * defaults to true and restores `${walletId}:${address}`.
   */
  autoConnect?: boolean;
}

/**
 * Injects a Wallet-Standard mock wallet into the page via addInitScript
 * so it runs BEFORE app scripts. dapp-kit-react v2 will find it in the
 * wallet registry and show it in the connect dialog.
 *
 * Full feature set is required — dapp-kit filters out wallets missing
 * sui:signTransaction / sui:signAndExecuteTransaction.
 */
export async function installMockWallet(
  page: Page,
  { address, signResult = 'success', autoConnect = false }: MockWalletOptions,
): Promise<void> {
  await page.addInitScript(
    ({ addr, sigMode, auto }: { addr: string; sigMode: string; auto: boolean }) => {
      // dapp-kit reconnects to `${walletId}:${address}` on load (autoConnect
      // defaults to true). walletId falls back to the wallet name ("Mock Wallet").
      if (auto) {
        try {
          window.localStorage.setItem(
            'mysten-dapp-kit:selected-wallet-and-address',
            `Mock Wallet:${addr}`,
          );
        } catch {
          // localStorage unavailable — connect dialog fallback still applies
        }
      }
      // ── Wallet Standard mock ──────────────────────────────────────────────
      const accounts = [
        {
          address: addr,
          publicKey: new Uint8Array(32),
          chains: ['sui:testnet'],
          features: [
            'standard:connect',
            'standard:events',
            'sui:signPersonalMessage',
            'sui:signTransaction',
            'sui:signAndExecuteTransaction',
          ],
          label: 'Mock Wallet Account',
          icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
        },
      ];

      let _listeners: Record<string, Array<(params: unknown) => void>> = {};

      const wallet = {
        version: '1.0.0' as const,
        name: 'Mock Wallet',
        icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>' as `data:image/${'svg+xml' | 'webp' | 'png'};base64,${string}`,
        chains: ['sui:testnet' as `${string}:${string}`],
        accounts,
        features: {
          'standard:connect': {
            version: '1.0.0' as const,
            connect: async () => ({ accounts }),
          },
          'standard:disconnect': {
            version: '1.0.0' as const,
            disconnect: async () => {},
          },
          'standard:events': {
            version: '1.0.0' as const,
            on: (event: string, cb: (params: unknown) => void) => {
              (_listeners[event] = _listeners[event] || []).push(cb);
              return () => {
                _listeners[event] = (_listeners[event] || []).filter(
                  (fn) => fn !== cb,
                );
              };
            },
          },
          'sui:signPersonalMessage': {
            version: '1.0.0' as const,
            signPersonalMessage: async (_params: unknown) => {
              if (sigMode === 'hang') {
                return new Promise(() => {}); // never resolves
              }
              if (sigMode === 'garbage') {
                return { bytes: 'bad', signature: 'not-a-real-sig' };
              }
              // success — return plausible hex stubs
              return {
                bytes: '68656c6c6f',
                signature:
                  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              };
            },
          },
          'sui:signTransaction': {
            version: '2.0.0' as const,
            signTransaction: async (_params: unknown) => ({
              bytes: '00',
              signature: 'AAAA',
            }),
          },
          'sui:signAndExecuteTransaction': {
            version: '2.0.0' as const,
            signAndExecuteTransaction: async (_params: unknown) => ({
              digest: '0x0000000000000000000000000000000000000000000000000000000000000000',
              bytes: '00',
              signature: 'AAAA',
              effects: '00',
            }),
          },
        },
      };

      // Register via Wallet Standard event (for any listener already present)
      window.dispatchEvent(
        new CustomEvent('wallet-standard:register-wallet', {
          detail: (api: { register: (w: typeof wallet) => void }) => {
            api.register(wallet);
          },
          bubbles: false,
          cancelable: false,
        }),
      );

      // This init script runs BEFORE the app mounts, so the register-wallet
      // event above has no listener yet and is lost. The Wallet Standard
      // contract: when the app initializes it dispatches `app-ready` with a
      // register callback — respond to it so the mock is (re)registered and
      // becomes connectable / auto-connectable.
      window.addEventListener(
        'wallet-standard:app-ready',
        (e: Event) => {
          const detail = (e as CustomEvent).detail as
            | { register?: (w: typeof wallet) => void }
            | undefined;
          detail?.register?.(wallet);
        },
        false,
      );

      // Also attach to window for frameworks that poll window on mount
      (window as unknown as Record<string, unknown>).__mockWallet__ = wallet;
    },
    { addr: address, sigMode: signResult, auto: autoConnect },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Test wallets for the identity e2e (see fixtures/auth.ts for how they are driven).
//
// Two wallet-standard wallets are registered from an init script:
//   - "E2E Google (test)": carries `enoki:getMetadata` (provider google) and `enoki:getSession`, so the app's REAL
//     `isEnokiWallet` / `isGoogleWallet` accept it. `enoki:getSession` returns a token the fake IdP signed for this
//     wallet's address, and only while the wallet is "connected".
//   - "E2E Wallet": a plain (non-Enoki) wallet, the stand-in for an extension wallet.
// Private keys never enter the page: signing is delegated to Node through `window.__e2e_sign`.
// The connected flag is kept in the page's localStorage (address + public key only, no token, no key) so a
// reload keeps the wallet connected the way Enoki's own stored session does.
// ─────────────────────────────────────────────────────────────────────────────

export const TEST_GOOGLE_WALLET_NAME = 'E2E Google (test)';
export const TEST_EXTERNAL_WALLET_NAME = 'E2E Wallet';

export interface TestWalletBinding {
  /** Called by the page at connect time: the identity (address + public key) currently behind this wallet. */
  identity(name: string): Promise<{ address: string; publicKey: string }>;
  /** A fresh token from the fake IdP for this wallet's address, or null when the wallet has no token (non-Enoki). */
  token(name: string): Promise<string | null>;
  /** Signs a personal message with the wallet's Ed25519 key. `message` is base64. */
  sign(name: string, address: string, message: string): Promise<{ bytes: string; signature: string }>;
  /** Signs serialized transaction bytes (base64) with the wallet's Ed25519 key. Returns the bytes it signed and the signature. */
  signTransaction(name: string, address: string, bytes: string): Promise<{ bytes: string; signature: string }>;
}

export async function installTestWallets(page: Page, binding: TestWalletBinding): Promise<void> {
  await page.exposeFunction('__e2e_identity', (name: string) => binding.identity(name));
  await page.exposeFunction('__e2e_token', (name: string) => binding.token(name));
  await page.exposeFunction('__e2e_sign', (name: string, address: string, message: string) =>
    binding.sign(name, address, message));
  await page.exposeFunction('__e2e_sign_tx', (name: string, address: string, bytes: string) =>
    binding.signTransaction(name, address, bytes));

  await page.addInitScript(
    ({ googleName, externalName }: { googleName: string; externalName: string }) => {
      type W = Record<string, (...a: never[]) => unknown>;
      const w = window as unknown as W & Record<string, unknown>;
      const ICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=';
      const b64ToBytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
      const bytesToB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
      const log: string[] = [];
      (w as Record<string, unknown>)['__e2e_calls'] = log;

      function makeWallet(name: string, enoki: boolean) {
        const key = `e2e-wallet:${name}`;
        const listeners: Array<(p: unknown) => void> = [];
        const read = (): { address: string; publicKey: string } | null => {
          try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; }
        };
        const toAccount = (s: { address: string; publicKey: string }) => ({
          address: s.address,
          publicKey: b64ToBytes(s.publicKey),
          chains: ['sui:testnet', 'sui:mainnet'],
          features: ['sui:signPersonalMessage', 'sui:signTransaction', 'sui:signAndExecuteTransaction'],
          label: name,
          icon: ICON,
        });
        const emit = () => { const accounts = wallet.accounts; listeners.forEach((l) => l({ accounts })); };
        const notSupported = async () => { throw new Error('not supported in e2e'); };

        const features: Record<string, unknown> = {
          'standard:connect': {
            version: '1.0.0',
            connect: async (input?: { silent?: boolean }) => {
              log.push(`${name}:connect${input?.silent ? ':silent' : ''}`);
              if (read() === null && !input?.silent) {
                const id = await (w['__e2e_identity'] as unknown as (n: string) => Promise<{ address: string; publicKey: string }>)(name);
                localStorage.setItem(key, JSON.stringify(id));
                emit();
              }
              return { accounts: wallet.accounts };
            },
          },
          'standard:disconnect': {
            version: '1.0.0',
            disconnect: async () => {
              log.push(`${name}:disconnect`);
              localStorage.removeItem(key);
              emit();
            },
          },
          'standard:events': {
            version: '1.0.0',
            on: (event: string, cb: (p: unknown) => void) => {
              if (event !== 'change') return () => {};
              listeners.push(cb);
              return () => { const i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1); };
            },
          },
          'sui:signPersonalMessage': {
            version: '1.1.0',
            signPersonalMessage: async ({ message, account }: { message: Uint8Array; account: { address: string } }) => {
              log.push(`${name}:signPersonalMessage`);
              const s = read();
              if (!s) throw new Error('wallet not connected');
              if (account?.address !== s.address) throw new Error(`account ${account?.address} is not the connected account`);
              return (w['__e2e_sign'] as unknown as (n: string, a: string, m: string) => Promise<{ bytes: string; signature: string }>)(
                name, s.address, bytesToB64(message));
            },
          },
          'sui:signTransaction': {
            version: '2.0.0',
            // Like a wallet: serialize the Transaction it was handed (the app passes `Transaction.from(sponsoredBytes)`),
            // sign those bytes, return them with the signature. The app compares them with what the server issued.
            signTransaction: async ({ transaction, account }: { transaction: { build(): Promise<Uint8Array> }; account: { address: string } }) => {
              log.push(`${name}:signTransaction`);
              const s = read();
              if (!s) throw new Error('wallet not connected');
              if (account?.address !== s.address) throw new Error(`account ${account?.address} is not the connected account`);
              const built = await transaction.build();
              return (w['__e2e_sign_tx'] as unknown as (n: string, a: string, b: string) => Promise<{ bytes: string; signature: string }>)(
                name, s.address, bytesToB64(built));
            },
          },
          'sui:signAndExecuteTransaction': { version: '2.0.0', signAndExecuteTransaction: notSupported },
        };
        if (enoki) {
          features['enoki:getMetadata'] = { version: '1.0.0', getMetadata: () => ({ provider: 'google' }) };
          features['enoki:getSession'] = {
            version: '1.0.0',
            getSession: async () => {
              log.push(`${name}:getSession`);
              if (read() === null) return null;
              const jwt = await (w['__e2e_token'] as unknown as (n: string) => Promise<string | null>)(name);
              return jwt ? { jwt } : null;
            },
          };
        }
        const wallet = {
          version: '1.0.0',
          name,
          icon: ICON,
          chains: ['sui:testnet', 'sui:mainnet'],
          get accounts() { const s = read(); return s ? [toAccount(s)] : []; },
          features,
        };
        return wallet;
      }

      const wallets = [makeWallet(googleName, true), makeWallet(externalName, false)];
      const seen = new WeakSet<object>();
      const registerAll = (api: { register: (w: unknown) => void }) => {
        if (seen.has(api)) return; // one registration per registry, however many events reach us
        seen.add(api);
        wallets.forEach((x) => api.register(x));
      };
      window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: registerAll }));
      window.addEventListener('wallet-standard:app-ready', (e: Event) => {
        registerAll((e as CustomEvent).detail as { register: (w: unknown) => void });
      });
    },
    { googleName: TEST_GOOGLE_WALLET_NAME, externalName: TEST_EXTERNAL_WALLET_NAME },
  );
}
