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
import { monthsOf } from './helpers';

const WEB_URL = 'http://localhost:5173';
const DEMO_ENTITY = 'acme:pilot-001';
// Screenshots are opt-in: set E2E_SHOTS_DIR to a directory to get them (read here, in test code only).
const SHOTS_DIR = process.env['E2E_SHOTS_DIR'];
const ADDRESS = `0x${'ab'.repeat(32)}`;

async function shot(page: Page, name: string, width = 1280): Promise<void> {
  if (!SHOTS_DIR) return;
  await page.setViewportSize({ width, height: 800 });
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
  await expect(page.getByLabel('Company').locator('option:checked')).toHaveText(name);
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
    await expect(b.page.getByLabel('Company').locator('option')).toHaveText(['Acme Treasury']);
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
const WORKSPACE_READY: Record<string, (main: Locator, month: string) => Locator> = {
  Close: (m, month) => m.getByText(`No revaluable positions in ${month}.`),
  Exceptions: (m) => m.getByRole('heading', { name: /Clear seas/ }),
  Reconciliation: (m, month) => m.getByRole('heading', { name: `Nothing to reconcile in ${month}` }),
  Audit: (m, month) => m.getByRole('heading', { name: `No transactions in ${month}` }),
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

  const { entities } = (await apiJson<{ entities: Array<{ id: string; displayName: string }> }>(page, '/entities')).body;
  const month = (await monthsOf(page, entities.find((e) => e.displayName === 'Walk Co')!.id)).activePeriodId;

  const labels = (await nav(page).getByRole('button').allInnerTexts()).map((l) => l.trim());
  expect(labels.length).toBeGreaterThanOrEqual(9);
  expect(labels.filter((l) => !(l in WORKSPACE_READY)), 'workspaces in the nav without a readiness marker in this test').toEqual([]);
  for (const label of labels) {
    await openWorkspace(page, label);
    await expect(WORKSPACE_READY[label]!(main, month), `${label}: its content or empty state is shown`).toBeVisible();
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
  await expect(page.getByLabel('Company').locator('option:checked')).toHaveText('Acme Pilot 001');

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

test('Review Focus 2: a signing credential that cannot sign is never a dead hint: the restore action is on the sign-off path and works', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, DEMO_MEMBER);
  // Session cookie untouched; the Google wallet forgets its own session, so after the reload nothing can sign.
  await page.evaluate((n) => localStorage.removeItem(`e2e-wallet:${n}`), TEST_GOOGLE_WALLET_NAME);
  await page.reload();
  await expect(page.locator('.account-menu-email')).toHaveText(DEMO_MEMBER.email);
  expect((await apiJson<{ account: { email: string } }>(page, '/auth/me')).status).toBe(200);

  const id = await openReview(page);
  const steps = page.locator('details.close-steps-secondary');
  const restore = steps.getByRole('button', { name: 'Sign in with Google again' });
  await expect(steps.getByText('Your Google sign-in has expired for signing.')).toBeVisible();
  await expect(restore).toBeVisible();
  await shot(page, '07-sign-in-again-restore');

  // Approve is still offered; the server's NO_SIGNER answer does not leave a red dead end, the restore stays.
  await steps.getByLabel('Final event type').fill('DIGITAL_ASSET_RECEIPT');
  await steps.getByLabel('Final purpose').fill('RECEIVABLE_SETTLEMENT');
  await steps.getByRole('button', { name: 'Approve' }).click();
  await expect(restore).toBeVisible();
  await expect(steps.getByRole('alert')).toHaveCount(0);
  expect(await eventStatus(page, id), 'the approval was not applied').toBe('NEEDS_REVIEW');
  expect((await walletCalls(page)).filter((c) => c.endsWith(':signPersonalMessage'))).toEqual([]);

  // The hint is clickable and fixes it: sign in again (the real login flow), the restore line is gone.
  await restore.click();
  await expect(restore).toHaveCount(0, { timeout: 15_000 });
  // (The approval itself is not repeated: the demo company's fixture has a limited number of events for this file.)
  await expect(steps.getByRole('button', { name: 'Approve' })).toBeEnabled();
  await expect(steps.getByRole('alert')).toHaveCount(0);
  expect(await eventStatus(page, id), 'still open for the next, signed, approval').toBe('NEEDS_REVIEW');
  expect((await walletCalls(page)).filter((c) => c === `${TEST_GOOGLE_WALLET_NAME}:signPersonalMessage`).length, 'only the login signature').toBe(1);
});

test('an external wallet can be linked, chosen as the signing credential, and then signs an approval', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, DEMO_MEMBER);
  await openWorkspace(page, 'Settings');
  const decideHeaders: Array<Record<string, string>> = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/decide')) decideHeaders.push(r.headers()); });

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
  // Connecting the wallet did not change who signs: the marker is still on the Google credential.
  const google = creds.getByRole('row').filter({ hasText: 'Google sign-in' });
  await expect(google).toContainText('Used for signing');
  await expect(linked).not.toContainText('Used for signing');
  await expect(page.getByText(/Currently connected/)).toHaveCount(0);

  // Choose the external credential: the marker moves.
  const choice = page.getByRole('group', { name: 'Used for signing' });
  await choice.getByRole('radio', { name: /External wallet/ }).check();
  await expect(linked).toContainText('Used for signing');
  await expect(google).not.toContainText('Used for signing');
  await shot(page, '08-signing-credentials-linked');

  // The chosen credential signs the approval, and the server sees ITS address.
  const id = await openReview(page);
  expect(await eventStatus(page, id)).toBe('NEEDS_REVIEW');
  const steps = page.locator('details.close-steps-secondary');
  await steps.getByLabel('Final event type').fill('DIGITAL_ASSET_RECEIPT');
  await steps.getByLabel('Final purpose').fill('RECEIVABLE_SETTLEMENT');
  await steps.getByRole('button', { name: 'Approve' }).click();
  await expect.poll(() => eventStatus(page, id)).toBe('APPROVED');
  await expect(steps.getByRole('alert')).toHaveCount(0);
  expect(decideHeaders.at(-1)!['x-action-address']).toBe(external);
  const calls = await walletCalls(page);
  expect(calls.filter((c) => c === `${TEST_EXTERNAL_WALLET_NAME}:signPersonalMessage`).length).toBeGreaterThanOrEqual(2); // link + approval
  expect(calls.filter((c) => c === `${TEST_GOOGLE_WALLET_NAME}:signPersonalMessage`).length, 'only the login signature').toBe(1);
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

// ---- Settings tables: nothing is pushed out of its card, at any width ----
// WHY: a 66-character address, a 60-character email and a 60-character label used to widen the tables past the
// card, so Remove / Revoke / Leave company were out of reach (and invisible on a phone). jsdom computes no CSS, so
// "inside the card", "no sideways scroll" and "still a table to a screen reader" can only be proved here.

interface Box { x: number; y: number; width: number; height: number }
const WIDTHS = [1280, 1024, 769, 768, 375, 320] as const;
const TABLES = ['Members', 'Open invitations', 'Bookkeeping addresses', 'Signing credentials'] as const;
const inside = (b: Box, c: Box) => b.x >= c.x - 0.5 && b.y >= c.y - 0.5 && b.x + b.width <= c.x + c.width + 0.5 && b.y + b.height <= c.y + c.height + 0.5;
const fmt = (b: Box) => `[x ${b.x.toFixed(1)}..${(b.x + b.width).toFixed(1)}, y ${b.y.toFixed(1)}..${(b.y + b.height).toFixed(1)}]`;
const settle = (page: Page) => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

/** Every button of the table (any aria-hidden one included: it is laid out, so it must fit too) with its card. */
async function controlsOf(page: Page, table: string): Promise<{ card: Box; controls: Array<{ name: string; box: Box }> }> {
  return page.evaluate((label) => {
    const t = document.querySelector(`table[aria-label="${label}"]`)!;
    const r = (el: Element) => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; };
    const hidden = (el: Element) => el.closest('[aria-hidden="true"]') !== null;
    return {
      card: r(t.closest('.st-panel')!),
      controls: [...t.querySelectorAll('button')].map((b) => ({
        name: `${hidden(b) ? 'reserved ' : ''}${b.getAttribute('aria-label') ?? b.textContent ?? '?'}`.trim(),
        box: r(b),
      })),
    };
  }, table);
}

/** Position of every cell of the table: arming or copying must not move any of them. */
const cellsOf = (page: Page, table: string): Promise<string[]> => page.evaluate((label) => {
  const t = document.querySelector(`table[aria-label="${label}"]`)!;
  return [...t.querySelectorAll('td')].map((td) => {
    if (td.getClientRects().length === 0) return 'not rendered'; // an empty cell the stacked layout hides
    const b = td.getBoundingClientRect(); // page coordinates: focusing a button may scroll the page, which is not a layout move
    return `${(td.textContent ?? '').slice(0, 12)}|${(b.x + scrollX).toFixed(1)},${(b.y + scrollY).toFixed(1)},${b.width.toFixed(1)},${b.height.toFixed(1)}`;
  });
}, table);

/** Cells that must stay on one line (Kind, Joined, Ownership) and every button label: all their text sits at one height (the `.st-mark` line aside). */
const wrappedTexts = (page: Page): Promise<string[]> => page.evaluate(() => {
  const bad: string[] = [];
  const els = [
    ...document.querySelectorAll('td[data-label="Kind"], td[data-label="Joined"], td[data-label="Ownership"]'),
    ...document.querySelectorAll('table button:not([aria-hidden] button)'),
  ];
  for (const el of els) {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const tops = new Set<number>();
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (!(n.textContent ?? '').trim()) continue;
      // "Used for signing" is a deliberate second line in the Kind cell (UI design A.1), not a wrapped label.
      if (n.parentElement?.closest('.st-mark')) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const rect of range.getClientRects()) tops.add(Math.round(rect.top / 4));
    }
    if (tops.size > 1) bad.push(`${el.getAttribute('data-label') ?? el.getAttribute('aria-label') ?? el.textContent}`);
  }
  return bad;
});

test('Settings tables: every control stays inside its card at every width, nothing scrolls sideways, arming moves nothing, and each table stays a table to a screen reader', async ({ page, browser }) => {
  test.setTimeout(180_000);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: WEB_URL });
  const longEmail = (c: string) => `${c.repeat(51)}@e2e.test`; // 60 characters
  const owner = longEmail('o');
  const colleague = longEmail('c');
  const invitee = longEmail('i');
  expect(owner).toHaveLength(60);
  const longAddress = `0x${'1a2b3c4d5e6f7a8b'.repeat(4)}`;
  expect(longAddress).toHaveLength(66);
  const longLabel = 'Treasury hot wallet for supplier payments and payroll runs 2026'.slice(0, 60);
  expect(longLabel).toHaveLength(60);

  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, { email: owner, sub: 'sub-wide-owner' });
  await createCompany(page, 'Wide Table Co');

  // A colleague with a 60-character email joins by signing in with the invited address.
  await openWorkspace(page, 'Settings');
  await page.getByLabel('Email', { exact: true }).fill(colleague);
  await page.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Invitation recorded.' })).toBeVisible();
  const b = await newPerson(browser);
  try {
    await loginAs(b.page, { email: colleague, sub: 'sub-wide-colleague' });
    await expect(b.page.getByLabel('Company').locator('option')).toHaveText(['Wide Table Co']);
  } finally {
    await b.context.close();
  }
  await page.reload();
  await openWorkspace(page, 'Settings');
  await expect(page.getByRole('table', { name: 'Members' }).getByRole('row')).toHaveCount(3); // header + owner + colleague

  // One open invitation, a 66-character address with a 60-character label, and an external wallet next to the Google one.
  await page.getByLabel('Email', { exact: true }).fill(invitee);
  await page.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Open invitations' }).getByRole('row')).toHaveCount(2);
  await page.getByLabel('Address', { exact: true }).fill(longAddress);
  await page.getByLabel('Label', { exact: true }).fill(longLabel);
  await page.getByRole('button', { name: 'Add address' }).click();
  await expect(page.getByRole('table', { name: 'Bookkeeping addresses' }).getByRole('row')).toHaveCount(2);
  await page.getByRole('button', { name: 'Add external wallet' }).click();
  await page.getByRole('group', { name: 'External wallets' }).getByRole('button', { name: TEST_EXTERNAL_WALLET_NAME }).click();
  await page.getByRole('button', { name: 'Link this wallet' }).click();
  const credentials = page.getByRole('table', { name: 'Signing credentials' });
  await expect(credentials.getByRole('row').filter({ hasText: 'External wallet' })).toHaveCount(1);
  await expect(credentials.getByRole('row').filter({ hasText: 'Google sign-in' })).toHaveCount(1);
  await expect(page.getByRole('alert')).toHaveCount(0);

  const failures: string[] = [];
  const actionButtons = (table: string) => page.getByRole('table', { name: table }).getByRole('button', { name: /^(Leave company|Remove|Revoke)/ });

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await settle(page);
    const at = (what: string) => `${width}px: ${what}`;

    // 1. every control, armed or not, lies inside its card; the page does not scroll sideways.
    for (const table of TABLES) {
      const { card, controls } = await controlsOf(page, table);
      expect(controls.length, at(`${table} has controls`)).toBeGreaterThan(0);
      for (const c of controls) if (!inside(c.box, card)) failures.push(at(`${table}: "${c.name}" ${fmt(c.box)} is outside its card ${fmt(card)}`));
    }
    const scroll = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
    }));
    if (scroll.doc > 0 || scroll.body > 0) failures.push(at(`the page scrolls sideways (document +${scroll.doc}px, body +${scroll.body}px)`));
    const wrapped = await wrappedTexts(page);
    if (wrapped.length) failures.push(at(`text wraps onto two lines: ${wrapped.join(', ')}`));
    // The table wrapper itself must not be the thing that scrolls (that is how Remove used to hide).
    const clipped = await page.evaluate(() => [...document.querySelectorAll('table')].filter((t) => t.parentElement!.scrollWidth > t.parentElement!.clientWidth + 1).map((t) => t.getAttribute('aria-label')));
    if (clipped.length) failures.push(at(`a table scrolls inside its wrapper: ${clipped.join(', ')}`));

    // 2. arming each destructive action: Confirm and Cancel inside the card, no cell moves; Escape disarms and returns focus.
    for (const table of TABLES) {
      const buttons = actionButtons(table);
      const count = await buttons.count();
      for (let i = 0; i < count; i++) {
        const trigger = buttons.nth(i);
        const name = (await trigger.getAttribute('aria-label')) ?? '?';
        const before = await cellsOf(page, table);
        await trigger.click();
        await expect(page.getByRole('button', { name: 'Cancel' })).toBeFocused();
        const { card, controls } = await controlsOf(page, table);
        for (const c of controls) if (!inside(c.box, card)) failures.push(at(`${table}, armed "${name}": "${c.name}" ${fmt(c.box)} is outside its card ${fmt(card)}`));
        const after = await cellsOf(page, table);
        if (JSON.stringify(before) !== JSON.stringify(after)) failures.push(at(`${table}: arming "${name}" moved a cell\n   before ${before.join(' ; ')}\n   after  ${after.join(' ; ')}`));
        if (width === 1280 || width === 375) if (i === 0 && table === 'Bookkeeping addresses') await shot(page, `settings-armed-${width}`, width);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('table', { name: table }).getByRole('button', { name: 'Cancel' })).toHaveCount(0);
        await expect(page.getByRole('table', { name: table }).getByRole('button', { name }).first()).toBeFocused();
      }
    }

    // 3. Copy: reachable, inside the card, and showing its result moves nothing.
    for (const table of ['Bookkeeping addresses', 'Signing credentials'] as const) {
      const copies = page.getByRole('table', { name: table }).getByRole('button', { name: 'Copy address' });
      const count = await copies.count();
      expect(count, at(`${table} has Copy controls`)).toBeGreaterThan(0);
      for (let i = 0; i < count; i++) {
        const before = await cellsOf(page, table);
        await copies.nth(i).click();
        await expect(copies.nth(i)).toHaveAttribute('data-state', 'copied');
        const { card, controls } = await controlsOf(page, table);
        for (const c of controls) if (!inside(c.box, card)) failures.push(at(`${table}, "Copied": "${c.name}" ${fmt(c.box)} is outside its card ${fmt(card)}`));
        if (JSON.stringify(before) !== JSON.stringify(await cellsOf(page, table))) failures.push(at(`${table}: showing "Copied" moved a cell`));
        await expect(copies.nth(i)).toHaveAttribute('data-state', 'idle', { timeout: 4000 });
      }
    }

    // 4. The address reads short; hovering floats the whole of it inside the viewport, and Escape takes it away.
    const shortForm = page.getByRole('table', { name: 'Bookkeeping addresses' }).getByText(`${longAddress.slice(0, 6)}…${longAddress.slice(-4)}`);
    await expect(shortForm).toBeVisible();
    await shortForm.hover();
    const float = page.getByRole('tooltip');
    await expect(float).toHaveText(longAddress);
    const floated = (await float.boundingBox())!;
    if (!inside(floated, { x: 0, y: 0, width, height: 900 })) failures.push(at(`the float ${fmt(floated)} leaves the viewport`));
    await float.hover(); // it can be pointed at without vanishing
    await expect(float).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(float).toHaveCount(0);
    await page.mouse.move(0, 0);

    if ([1280, 1024, 769, 375].includes(width)) await shot(page, `settings-${width}`, width);
  }
  expect(failures, failures.join('\n')).toEqual([]);

  // 5. At 375 the real browser's accessibility tree still has four tables with column headers and cells.
  await page.setViewportSize({ width: 375, height: 900 });
  await settle(page);
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = (await cdp.send('Accessibility.getFullAXTree')) as { nodes: Array<{ nodeId: string; role?: { value: string }; name?: { value: string }; childIds?: string[] }> };
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const countRoles = (id: string, acc: Record<string, number>): Record<string, number> => {
    const n = byId.get(id)!;
    const role = n.role?.value ?? '';
    acc[role] = (acc[role] ?? 0) + 1;
    for (const c of n.childIds ?? []) countRoles(c, acc);
    return acc;
  };
  // header cells + body cells; an empty action cell (the Google credential has no Remove) is display:none and not in the tree.
  const expected: Record<(typeof TABLES)[number], { columnheader: number; cell: number }> = {
    Members: { columnheader: 3, cell: 6 },
    'Open invitations': { columnheader: 3, cell: 3 },
    'Bookkeeping addresses': { columnheader: 5, cell: 5 },
    'Signing credentials': { columnheader: 3, cell: 5 },
  };
  for (const table of TABLES) {
    const node = nodes.find((n) => n.role?.value === 'table' && n.name?.value === table);
    expect(node, `${table} is a table in the accessibility tree at 375px`).toBeDefined();
    const roles = countRoles(node!.nodeId, {});
    expect(roles['columnheader'], `${table}: column headers`).toBe(expected[table].columnheader);
    expect(roles['cell'], `${table}: cells`).toBe(expected[table].cell);
  }
  await cdp.detach();
  expect(await page.evaluate(() => document.querySelectorAll('thead').length)).toBe(4);
});

test('the legacy-address note is fully visible under its address in the demo company, in table and stacked layouts', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginAs(page, DEMO_MEMBER);
  await openWorkspace(page, 'Settings');
  const note = page.getByRole('table', { name: 'Bookkeeping addresses' }).locator('.st-legacy');
  await expect(note.first()).toBeVisible();
  const failures: string[] = [];
  for (const width of [1280, 1100, 769, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await settle(page);
    const m = await note.first().evaluate((el) => {
      const r = el.getBoundingClientRect();
      const c = el.closest('.st-panel')!.getBoundingClientRect();
      const a = el.previousElementSibling!.getBoundingClientRect(); // the AddressText above the note
      return { scroll: el.scrollWidth - el.clientWidth, text: el.textContent, r: { x: r.x, y: r.y, width: r.width, height: r.height }, c: { x: c.x, y: c.y, width: c.width, height: c.height }, belowAddress: r.top >= a.bottom - 0.5 };
    });
    if (m.scroll > 0) failures.push(`${width}px: the note is cut off (scrollWidth exceeds its width by ${m.scroll}px)`);
    if (!inside(m.r, m.c)) failures.push(`${width}px: the note ${fmt(m.r)} is outside its card ${fmt(m.c)}`);
    if (!m.belowAddress) failures.push(`${width}px: the note is not under the address`);
    if (width === 1280) await shot(page, 'settings-demo-legacy-1280', 1280);
  }
  expect(failures, failures.join('\n')).toEqual([]);
});
