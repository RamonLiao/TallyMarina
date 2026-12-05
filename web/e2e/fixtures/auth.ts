/**
 * Sign-in for the browser e2e. The identity provider is the fake IdP started by services/api/test/e2e/server.ts
 * (port 8788); the wallet is a test wallet (fixtures/wallet.ts) that the app's REAL `isEnokiWallet` and
 * `isGoogleWallet` accept. Everything after the token (signature check, session, membership) runs for real.
 */
import { test as base, expect, type Page } from '@playwright/test';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { installTestWallets, TEST_EXTERNAL_WALLET_NAME, TEST_GOOGLE_WALLET_NAME } from './wallet';

export const IDP_URL = 'http://127.0.0.1:8788';
export const API_URL = 'http://localhost:8787';
/** The name the real Enoki wallet registers under for Google (node_modules/@mysten/enoki wallet/providers). */
const REAL_ENOKI_GOOGLE_NAME = 'Sign in with Google';
export const DEMO_MEMBER = { email: 'demo@e2e.test', sub: 'sub-demo' } as const;

/** Hosts the app must never reach in a test. Any attempt is recorded and fails the test at teardown. */
const FORBIDDEN_HOSTS = /^https?:\/\/(accounts\.google\.com|([^/]+\.)?googleapis\.com|api\.enoki\.mystenlabs\.com)(\/|:|$)/;
/** Static assets the page loads from Google (web fonts). Aborted too, so the run is hermetic, but they are not auth traffic. */
const FONT_HOSTS = /^https?:\/\/(fonts\.googleapis\.com|fonts\.gstatic\.com)(\/|:|$)/;

interface Harness {
  page: Page;
  blocked: string[];
  google: { kp: Ed25519Keypair; email: string; sub: string } | null;
  external: Ed25519Keypair;
}

const harnesses = new WeakMap<Page, Harness>();
let created: Harness[] = [];

async function fetchToken(h: Harness): Promise<string> {
  if (!h.google) throw new Error('no Google identity set: call loginAs first');
  const res = await fetch(`${IDP_URL}/token`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sub: h.google.sub, email: h.google.email, address: h.google.kp.toSuiAddress() }),
  });
  if (!res.ok) throw new Error(`fake idp /token answered ${res.status}`);
  return ((await res.json()) as { jwt: string }).jwt;
}

/** Installs the test wallets, the Google/Enoki network block and the Node-side signer on `page` (once per page). */
export async function prepare(page: Page): Promise<void> {
  if (harnesses.has(page)) return;
  const h: Harness = { page, blocked: [], google: null, external: Ed25519Keypair.generate() };
  harnesses.set(page, h);
  created.push(h);

  await page.route(FORBIDDEN_HOSTS, (route) => {
    const url = route.request().url();
    if (!FONT_HOSTS.test(url)) h.blocked.push(url);
    void route.abort();
  });

  const keyFor = (name: string): Ed25519Keypair => {
    if (name === TEST_EXTERNAL_WALLET_NAME) return h.external;
    if (name === TEST_GOOGLE_WALLET_NAME && h.google) return h.google.kp;
    throw new Error(`no key for wallet "${name}"`);
  };
  await installTestWallets(page, {
    async identity(name) {
      const kp = keyFor(name);
      return { address: kp.toSuiAddress(), publicKey: kp.getPublicKey().toBase64() };
    },
    async token(name) {
      return name === TEST_GOOGLE_WALLET_NAME ? fetchToken(h) : null;
    },
    async sign(name, address, message) {
      const kp = keyFor(name);
      if (kp.toSuiAddress() !== address) throw new Error('signing address does not match the wallet key');
      return kp.signPersonalMessage(Uint8Array.from(Buffer.from(message, 'base64')));
    },
  });
}

function harness(page: Page): Harness {
  const h = harnesses.get(page);
  if (!h) throw new Error('prepare(page) has not run');
  return h;
}

/** Address of the external test wallet "E2E Wallet" of this page. */
export function externalWalletAddress(page: Page): string {
  return harness(page).external.toSuiAddress();
}

/** Address the Google test wallet currently signs with (the one in the ID token's sui_address claim). */
export function googleWalletAddress(page: Page): string {
  const g = harness(page).google;
  if (!g) throw new Error('no Google identity set');
  return g.kp.toSuiAddress();
}

/** Wallet feature calls the page made, in order (e.g. "E2E Google (test):disconnect"). */
export async function walletCalls(page: Page): Promise<string[]> {
  return page.evaluate(() => [...((window as unknown as { __e2e_calls?: string[] }).__e2e_calls ?? [])]);
}

/**
 * Why wallet selection is deterministic. The app's login takes the FIRST wallet of dApp Kit's wallet list that is
 * both Enoki and Google (`findGoogleWallet`). The list is the wallet-standard registry in registration order.
 * The test wallets register on the registry's `app-ready` handshake, which fires inside the first `getWallets()`
 * call. The real Enoki initializer's `registerEnokiWallets` makes that call itself, as its first statement, before
 * it registers anything, so the test wallet is always registered first.
 * This does not trust that reasoning: it imports the app's own modules (same instances the app uses, served by
 * the dev server), runs the app's own `findGoogleWallet` over the app's own wallet list, and asserts that the real
 * Enoki wallet IS registered (otherwise the ordering would be untested) and that the pick is the test wallet.
 */
export async function expectTestWalletIsTheAppsGoogleWallet(page: Page): Promise<void> {
  type Pick = { all: string[]; selected: string | null };
  const read = () => page.evaluate(`(async () => {
    const { dAppKit } = await import('/src/wallet/dapp-kit.ts');
    const { findGoogleWallet } = await import('/src/auth/loginWithGoogle.ts');
    const wallets = dAppKit.stores.$wallets.get();
    return { all: wallets.map((w) => w.name), selected: findGoogleWallet(wallets)?.name ?? null };
  })()`) as Promise<Pick>;
  await expect.poll(async () => (await read()).all, {
    message: 'the real Enoki Google wallet should be registered next to the test wallet',
  }).toContain(REAL_ENOKI_GOOGLE_NAME);
  const { all, selected } = await read();
  expect(selected, `wallet list: ${JSON.stringify(all)}`).toBe(TEST_GOOGLE_WALLET_NAME);
}

export async function loginAs(page: Page, o: { email: string; sub: string }): Promise<void> {
  await prepare(page);
  const h = harness(page);
  h.google = { kp: Ed25519Keypair.generate(), email: o.email, sub: o.sub };
  await page.goto('/login');
  const signIn = page.getByRole('button', { name: 'Sign in with Google' });
  await expect(signIn).toBeVisible();
  await expectTestWalletIsTheAppsGoogleWallet(page);
  const before = (await walletCalls(page)).length;
  await signIn.click();
  await page.waitForURL('**/app');
  await expect(page.locator('.account-menu-email')).toHaveText(o.email.toLowerCase());
  // The real login flow ran against the test wallet: disconnect first, then connect, then read the session.
  const calls = (await walletCalls(page)).slice(before).filter((c) => c.startsWith(TEST_GOOGLE_WALLET_NAME));
  const idx = (s: string) => calls.findIndex((c) => c === `${TEST_GOOGLE_WALLET_NAME}:${s}`);
  expect(idx('disconnect'), JSON.stringify(calls)).toBeGreaterThanOrEqual(0);
  expect(idx('connect'), JSON.stringify(calls)).toBeGreaterThan(idx('disconnect'));
  expect(idx('getSession'), JSON.stringify(calls)).toBeGreaterThan(idx('connect'));
}

export async function signOut(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL('**/login');
}

/** Requests the page attempted to Google / Enoki hosts (blocked). Must be empty at the end of every test. */
export function blockedRequests(page: Page): string[] {
  return [...harness(page).blocked];
}

/** `test` with an automatic teardown check: no page prepared by this module ever reached Google or Enoki. */
export const test = base.extend<{ noExternalAuthTraffic: void }>({
  noExternalAuthTraffic: [async ({}, use) => {
    created = [];
    await use();
    for (const h of created) expect(h.blocked, 'requests to Google/Enoki hosts were attempted').toEqual([]);
  }, { auto: true }],
});

export { expect };
