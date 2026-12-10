/**
 * S8 harness — proves the e2e wiring of sub-project 1b without any chain UI:
 * the e2e API serves a fake chain + fake gas sponsor, and the test wallet signs the sponsored bytes through the app's
 * REAL signing seam (src/signing/walletAccess.ts: Transaction.from(bytes) in, byte-for-byte guard out).
 * WHY it matters: Tasks 10-12 walk the chain UI in a browser; if this wiring is broken they fail for the wrong reason.
 */
import type { Page } from '@playwright/test';
import { API_URL, expect, googleWalletAddress, loginAs, test, walletCalls } from './fixtures/auth';
import { TEST_GOOGLE_WALLET_NAME } from './fixtures/wallet';

interface ChainView { enabled: boolean; signers?: Array<{ address: string }> }

/** The app's own wallet lookup and signer, run in the page: the same code path the approval screen uses. */
const signInPage = (page: Page, address: string, bytes: string): Promise<{ signature: string }> =>
  page.evaluate(`(async () => {
    const { dAppKit } = await import('/src/wallet/dapp-kit.ts');
    const { findAccountOwner, signTransactionWith } = await import('/src/signing/walletAccess.ts');
    const ref = findAccountOwner(dAppKit.stores.$wallets.get(), ${JSON.stringify(address)}, 'zklogin');
    if (!ref) throw new Error('no wallet owns the credential');
    return signTransactionWith(ref, ${JSON.stringify(bytes)}, 'sui:' + dAppKit.stores.$currentNetwork.get());
  })()`) as Promise<{ signature: string }>;

test('a member enables the chain through the fake sponsor with a transaction the test wallet signed', async ({ page }) => {
  await loginAs(page, { email: 'harness@e2e.test', sub: 'sub-harness' });
  const created = await page.request.post(`${API_URL}/entities`, { data: { displayName: 'Harness Co' } });
  expect(created.status(), await created.text()).toBe(201);
  const id = ((await created.json()) as { entity: { id: string } }).entity.id;
  const base = `${API_URL}/entities/${encodeURIComponent(id)}/chain`;
  const credential = googleWalletAddress(page);

  const before = (await (await page.request.get(base)).json()) as ChainView;
  expect(before.enabled).toBe(false);

  const prepared = await page.request.post(`${base}/tx`, { data: { sender: credential, intent: { kind: 'createChain' } } });
  expect(prepared.status(), await prepared.text()).toBe(200);
  const tx = (await prepared.json()) as { bytes: string; digest: string };
  expect(tx.bytes).toBeTruthy();
  expect(tx.digest).toBeTruthy();

  const { signature } = await signInPage(page, credential, tx.bytes);
  expect(signature).toBeTruthy();
  expect(await walletCalls(page)).toContain(`${TEST_GOOGLE_WALLET_NAME}:signTransaction`);

  const executed = await page.request.post(`${base}/tx/execute`, { data: { digest: tx.digest, signature } });
  expect(executed.status(), await executed.text()).toBeLessThan(300);

  const after = (await (await page.request.get(base)).json()) as ChainView;
  expect(after.enabled).toBe(true);
  expect(after.signers?.map((s) => s.address)).toEqual([credential]);
});
