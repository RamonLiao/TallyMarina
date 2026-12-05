/**
 * S7 — identity and tenancy through a real browser against a real API process.
 *
 * Only the identity provider is fake (services/api/test/e2e/server.ts + the test wallets in fixtures/wallet.ts):
 * the id-token verifier, signature verifier, sessions, membership checks and the two-phase approval run for real.
 */
import { join } from 'node:path';
import type { Browser, Locator, Page, Request } from '@playwright/test';
import {
  API_URL, DEMO_MEMBER, blockedRequests, expect, externalWalletAddress, loginAs, prepare, signOut, test, walletCalls,
} from './fixtures/auth';
import { TEST_EXTERNAL_WALLET_NAME, TEST_GOOGLE_WALLET_NAME } from './fixtures/wallet';

const WEB_URL = 'http://localhost:5173';
const DEMO_ENTITY = 'acme:pilot-001';
// Screenshots are opt-in: set E2E_SHOTS_DIR to a directory to get them (read here, in test code only).
const SHOTS_DIR = process.env['E2E_SHOTS_DIR'];
const ADDRESS = `0x${'ab'.repeat(32)}`;

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS_DIR) return;
  await page.setViewportSize({ width: 1280, height: 800 });
  // Entry animations (the empty states fade in) must have finished, or the picture shows a blank body.
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
  await page.screenshot({ path: join(SHOTS_DIR, `${name}.png`), fullPage: true });
}

const nav = (page: Page) => page.getByRole('navigation', { name: 'Workspaces' });
const openWorkspace = async (page: Page, label: string) => {
  const b = nav(page).getByRole('button', { name: label, exact: true });
  await b.click();
  await expect(b).toHaveAttribute('aria-current', 'page');
};

async function createCompany(page: Page, name: string): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Create your company' })).toBeVisible();
  await page.getByLabel('Company name').fill(name);
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page.getByLabel('Entity').locator('option:checked')).toHaveText(name);
}

/** A second person on their own browser (own cookies, own wallets). Closed by the caller. */
async function newPerson(browser: Browser) {
  const context = await browser.newContext({ baseURL: WEB_URL });
  const page = await context.newPage();
  await prepare(page);
  return { context, page };
}

async function apiJson<T>(page: Page, path: string): Promise<{ status: number; body: T }> {
  const res = await page.request.get(`${API_URL}${path}`);
  return { status: res.status(), body: (await res.json()) as T };
}

/** Close workspace -> step-by-step flow -> Ingest -> Classify -> Review; returns the id of the event under review. */
async function openReview(page: Page): Promise<string> {
  await openWorkspace(page, 'Close');
  const steps = page.locator('details.close-steps-secondary');
  await steps.locator('summary').click();
  await steps.getByRole('button', { name: 'Ingest fixture' }).click();
  await steps.getByRole('button', { name: /Go to review/ }).click();
  await expect(steps.getByRole('heading', { name: 'Review' })).toBeVisible();
  const id = (await steps.locator('p.mono').first().innerText()).trim();
  expect(id).toMatch(/^evt-/);
  return id;
}

const eventStatus = async (page: Page, id: string): Promise<string | undefined> =>
  (await apiJson<{ events: Array<{ id: string; status: string }> }>(page, `/entities/${encodeURIComponent(DEMO_ENTITY)}/events`))
    .body.events.find((e) => e.id === id)?.status;

test('C1: sign in, create a company, invite a colleague, bind an address, colleague sees the same company', async ({ page, browser }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  await page.goto('/login');
  await expect(page.getByRole('button', { name: 'Sign in with Google' })).toBeVisible();
  await shot(page, '01-login');

  await loginAs(page, { email: 'a@e2e.test', sub: 'sub-a' });
  await expect(page.getByRole('heading', { name: 'Create your company' })).toBeVisible();
  await shot(page, '02-create-company');
  await createCompany(page, 'Acme Treasury');

  await openWorkspace(page, 'Settings');
  await page.getByLabel('Email', { exact: true }).fill('b@e2e.test');
  await page.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(page.getByText('No email is sent.', { exact: false })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Invitation recorded.' })).toBeVisible();

  await page.getByLabel('Address', { exact: true }).fill(ADDRESS);
  await page.getByLabel('Label', { exact: true }).fill('Hot wallet');
  await page.getByRole('button', { name: 'Add address' }).click();
  const addresses = page.getByRole('table', { name: 'Bookkeeping addresses' });
  const row = addresses.getByRole('row').filter({ hasText: ADDRESS });
  await expect(row).toHaveCount(1);
  await expect(row.getByText('Unverified')).toBeVisible();

  // Real browser DELETE (no body), then add the same address again.
  await row.getByRole('button', { name: 'Remove Hot wallet' }).click();
  await row.getByRole('button', { name: 'Confirm Remove Hot wallet' }).click();
  await expect(addresses.getByRole('row').filter({ hasText: ADDRESS })).toHaveCount(0);
  await page.getByLabel('Address', { exact: true }).fill(ADDRESS);
  await page.getByLabel('Label', { exact: true }).fill('Hot wallet');
  await page.getByRole('button', { name: 'Add address' }).click();
  await expect(addresses.getByRole('row').filter({ hasText: ADDRESS })).toHaveCount(1);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await shot(page, '03-settings-three-panels');

  // B, on their own browser, signs in with the invited address.
  const b = await newPerson(browser);
  try {
    await loginAs(b.page, { email: 'b@e2e.test', sub: 'sub-b' });
    await expect(b.page.getByLabel('Entity').locator('option')).toHaveText(['Acme Treasury']);
    await openWorkspace(b.page, 'Settings');
    await expect(b.page.getByRole('table', { name: 'Bookkeeping addresses' }).getByRole('row').filter({ hasText: ADDRESS })).toHaveCount(1);
    // header row + A + B
    await expect(b.page.getByRole('table', { name: 'Members' }).getByRole('row')).toHaveCount(3);
    await expect(b.page.getByRole('table', { name: 'Members' })).toContainText('a@e2e.test');
    await expect(b.page.getByRole('table', { name: 'Members' })).toContainText('b@e2e.test');
    expect(blockedRequests(b.page)).toEqual([]);
  } finally {
    await b.context.close();
  }
});

test('a stranger cannot see the company', async ({ page, browser }) => {
  await loginAs(page, { email: 'a2@e2e.test', sub: 'sub-a2' });
  await createCompany(page, 'Private Holdings');
  const created = await apiJson<{ entities: Array<{ id: string; displayName: string }> }>(page, '/entities');
  const id = created.body.entities.find((e) => e.displayName === 'Private Holdings')?.id;
  expect(id, 'the company A created is listed for A').toBeTruthy();

  // Positive control: the 404 below is about C, not about a broken URL.
  expect((await page.request.get(`${API_URL}/entities/${encodeURIComponent(id!)}/events`)).status()).toBe(200);

  const c = await newPerson(browser);
  try {
    await loginAs(c.page, { email: 'c@e2e.test', sub: 'sub-c' });
    await expect(c.page.getByRole('heading', { name: 'Create your company' })).toBeVisible();
    await expect(c.page.getByText('Private Holdings')).toHaveCount(0);
    const res = await c.page.request.get(`${API_URL}/entities/${encodeURIComponent(id!)}/events`);
    expect(res.status()).toBe(404);
    expect((await apiJson<{ entities: unknown[] }>(c.page, '/entities')).body.entities).toEqual([]);
  } finally {
    await c.context.close();
  }
});

/**
 * Positive readiness marker per workspace: the workspace BODY's real content or its explicit empty state for a
 * company with no data. Keyed by nav label; the walk fails if the nav has a label that is not in this map.
 */
const WORKSPACE_READY: Record<string, (main: Locator) => Locator> = {
  Close: (m) => m.getByText('No revaluable positions in 2026-Q2.'),
  Exceptions: (m) => m.getByRole('heading', { name: /Clear seas/ }),
  Reconciliation: (m) => m.getByRole('heading', { name: /Books balanced/ }),
  Audit: (m) => m.getByRole('heading', { name: /Clear seas/ }),
  Reports: (m) => m.getByText('No data for this period.'),
  Policy: (m) => m.getByText('ACTIVE POLICY'),
  Export: (m) => m.getByRole('heading', { name: 'Nothing to export' }),
  Onboarding: (m) => m.getByText('No assets registered yet.', { exact: false }),
  Settings: (m) => m.getByRole('heading', { name: 'Signing credentials' }),
};

test('C14: every workspace of a brand-new company shows content or an explicit empty state, with no console error, no failed request and no 5xx', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, { email: 'walker@e2e.test', sub: 'sub-walker' });

  // Listeners from right after sign-in, before the company exists: its first Close load is part of the walk.
  const consoleErrors: string[] = [];
  const serverErrors: string[] = [];
  const clientErrors: string[] = [];
  const inFlight = new Set<Request>();
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${m.text()} @ ${m.location().url}`); });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
  page.on('request', (r) => inFlight.add(r));
  page.on('requestfinished', (r) => inFlight.delete(r));
  page.on('requestfailed', (r) => inFlight.delete(r));
  page.on('response', (r) => {
    if (!r.url().startsWith(API_URL)) return;
    if (r.status() >= 500) serverErrors.push(`${r.status()} ${r.request().method()} ${r.url()}`);
    else if (r.status() >= 400) clientErrors.push(`${r.status()} ${r.request().method()} ${r.url()}`);
  });

  await createCompany(page, 'Walk Co');
  const main = page.getByRole('main');

  const labels = (await nav(page).getByRole('button').allInnerTexts()).map((l) => l.trim());
  expect(labels.length).toBeGreaterThanOrEqual(9);
  expect(labels.filter((l) => !(l in WORKSPACE_READY)), 'workspaces in the nav without a readiness marker in this test').toEqual([]);
  for (const label of labels) {
    await openWorkspace(page, label);
    await expect(WORKSPACE_READY[label]!(main), `${label}: its content or empty state is shown`).toBeVisible();
    await expect(main.getByRole('alert'), `${label} shows no alert`).toHaveCount(0);
    if (label === 'Exceptions') await shot(page, '06-empty-workspace-exceptions');
    if (label === 'Close') await shot(page, '05-empty-workspace-close');
  }
  await expect.poll(() => inFlight.size, { message: 'requests still in flight after the walk' }).toBe(0);

  expect(serverErrors, '5xx responses during the walk').toEqual([]);
  expect(clientErrors, '4xx responses during the walk').toEqual([]);
  expect(consoleErrors, 'console errors during the walk').toEqual([]);
});

test('a signed approval works through the real browser (prepare, sign, resubmit, CORS preflight)', async ({ page }) => {
  await loginAs(page, DEMO_MEMBER);
  await expect(page.getByLabel('Entity').locator('option:checked')).toHaveText('Acme Pilot 001');

  const headers: Array<Record<string, string>> = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/decide')) headers.push(r.headers()); });

  const id = await openReview(page);
  expect(await eventStatus(page, id)).toBe('NEEDS_REVIEW');
  const steps = page.locator('details.close-steps-secondary');
  await steps.getByLabel('Final event type').fill('DIGITAL_ASSET_RECEIPT');
  await steps.getByLabel('Final purpose').fill('RECEIVABLE_SETTLEMENT');
  await steps.getByRole('button', { name: 'Approve' }).click();

  // The decided event leaves the review queue; no error shown.
  await expect.poll(() => eventStatus(page, id)).toBe('APPROVED');
  await expect(steps.locator('p.mono').filter({ hasText: id })).toHaveCount(0);
  await expect(steps.getByRole('alert')).toHaveCount(0);

  // Two requests: the unsigned prepare, then the same request carrying the three x-action-* headers.
  expect(headers).toHaveLength(2);
  expect(headers[0]!['x-action-prepare']).toBe('1');
  expect(headers[1]!['x-action-nonce']).toBeTruthy();
  expect(headers[1]!['x-action-signature']).toBeTruthy();
  expect(headers[1]!['x-action-address']).toMatch(/^0x[0-9a-f]{64}$/);
});

test('Review Focus 2: a session without a connected wallet cannot approve and is told to sign in again', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, DEMO_MEMBER);
  // Session cookie untouched; dApp Kit forgets its selected wallet, so after the reload it has no connected account.
  await page.evaluate(() => localStorage.removeItem('mysten-dapp-kit:selected-wallet-and-address'));
  await page.reload();
  await expect(page.locator('.account-menu-email')).toHaveText(DEMO_MEMBER.email);
  expect((await apiJson<{ account: { email: string } }>(page, '/auth/me')).status).toBe(200);

  const id = await openReview(page);
  const steps = page.locator('details.close-steps-secondary');
  await steps.getByLabel('Final event type').fill('DIGITAL_ASSET_RECEIPT');
  await steps.getByLabel('Final purpose').fill('RECEIVABLE_SETTLEMENT');
  await steps.getByRole('button', { name: 'Approve' }).click();
  const alert = steps.getByRole('alert').filter({ hasText: 'Sign in again with Google to approve this action.' });
  await expect(alert).toBeVisible();
  await shot(page, '07-sign-in-again-alert');
  expect(await eventStatus(page, id), 'the approval was not applied').toBe('NEEDS_REVIEW');
  expect((await walletCalls(page)).filter((c) => c.endsWith(':signPersonalMessage'))).toEqual([]);
});

test('an external wallet can be linked and then signs an approval', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, DEMO_MEMBER);
  await openWorkspace(page, 'Settings');

  await page.getByRole('button', { name: 'Add external wallet' }).click();
  const picker = page.getByRole('group', { name: 'External wallets' });
  await expect(picker.getByRole('button', { name: TEST_EXTERNAL_WALLET_NAME })).toBeVisible();
  await expect(picker.getByRole('button', { name: TEST_GOOGLE_WALLET_NAME })).toHaveCount(0);
  await expect(picker.getByRole('button', { name: 'Sign in with Google' })).toHaveCount(0);
  await shot(page, '04-add-external-wallet-picker');

  await picker.getByRole('button', { name: TEST_EXTERNAL_WALLET_NAME }).click();
  await expect(picker).toHaveCount(0);
  await page.getByRole('button', { name: 'Link this wallet' }).click();
  const external = externalWalletAddress(page);
  const creds = page.getByRole('table', { name: 'Signing credentials' });
  const linked = creds.getByRole('row').filter({ hasText: 'External wallet' });
  await expect(linked).toHaveCount(1);
  await expect(linked).toContainText(external);
  await expect(page.getByText(`Currently connected: ${TEST_EXTERNAL_WALLET_NAME}`)).toBeVisible();
  await shot(page, '08-signing-credentials-linked');

  // The linked wallet signs an approval.
  const id = await openReview(page);
  expect(await eventStatus(page, id)).toBe('NEEDS_REVIEW');
  const steps = page.locator('details.close-steps-secondary');
  await steps.getByLabel('Final event type').fill('DIGITAL_ASSET_RECEIPT');
  await steps.getByLabel('Final purpose').fill('RECEIVABLE_SETTLEMENT');
  await steps.getByRole('button', { name: 'Approve' }).click();
  await expect.poll(() => eventStatus(page, id)).toBe('APPROVED');
  await expect(steps.getByRole('alert')).toHaveCount(0);
  expect((await walletCalls(page)).filter((c) => c === `${TEST_EXTERNAL_WALLET_NAME}:signPersonalMessage`).length).toBeGreaterThanOrEqual(2);
});

test('the Sign out button is legible on the top bar', async ({ page }) => {
  await loginAs(page, { email: 'legible@e2e.test', sub: 'sub-legible' });
  const color = await page.getByRole('button', { name: 'Sign out' }).evaluate((el) => getComputedStyle(el).color);
  const bar = await page.locator('header.topbar').evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(color, 'button text must differ from the top bar background').not.toBe(bar);
});

test('shared browser: a returning identity keeps one credential; the next person does not see the previous person\'s company', async ({ page }) => {
  await loginAs(page, { email: 'g1@e2e.test', sub: 'sub-g1' });
  await createCompany(page, 'G One Co');
  const mine = (await apiJson<{ entities: Array<{ id: string }> }>(page, '/entities')).body.entities[0]!.id;
  const googleRows = () => page.getByRole('table', { name: 'Signing credentials' }).getByRole('row').filter({ hasText: 'Google sign-in' });
  await openWorkspace(page, 'Settings');
  await expect(googleRows()).toHaveCount(1);

  // Same Google identity signs out and in again: same address, so still exactly one credential.
  await signOut(page);
  await loginAs(page, { email: 'g1@e2e.test', sub: 'sub-g1' });
  await openWorkspace(page, 'Settings');
  await expect(googleRows()).toHaveCount(1);
  expect((await apiJson<{ credentials: unknown[] }>(page, '/auth/me')).body.credentials).toHaveLength(1);

  await signOut(page);
  await page.goto('/app');
  await expect(page).toHaveURL(/\/login$/);
  expect((await page.request.get(`${API_URL}/auth/me`)).status()).toBe(401);

  await loginAs(page, { email: 'g2@e2e.test', sub: 'sub-g2' });
  await expect(page.getByRole('heading', { name: 'Create your company' })).toBeVisible();
  await expect(page.getByText('G One Co')).toHaveCount(0);
  expect((await page.request.get(`${API_URL}/entities/${encodeURIComponent(mine)}/events`)).status()).toBe(404);
  expect((await apiJson<{ entities: unknown[] }>(page, '/entities')).body.entities).toEqual([]);
});
