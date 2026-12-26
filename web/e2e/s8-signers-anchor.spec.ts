/**
 * S8 — on-chain signer list, two-person anchor approval, sponsored gas, signing with the login identity.
 *
 * Real browser, real API process, NO wallet extension. Test doubles: the fake identity provider and test wallets
 * (S7), and one fake chain + fake gas sponsor inside the API process (services/api/test/e2e/server.ts). Everything
 * else runs for real: sessions, membership, the signed-approval flow, the intent/prepare/execute routes, the
 * byte-for-byte guard on sponsored transaction bytes, and the app's own signing seam.
 *
 * Every test creates its own company: the fake chain's state is process-wide and keyed by company.
 * WHY it matters: this is the proof that a company can turn on-chain anchoring on, add a second signer and anchor a
 * period only with both people's signatures, each made with the identity that person logged in with.
 */
import type { Browser, Locator, Page } from '@playwright/test';
import { chooseMonth, expectBrassPill, monthButton, openBooks } from './helpers';
import { API_URL, expect, googleWalletAddress, loginAs, prepare, test, walletCalls } from './fixtures/auth';
import { TEST_GOOGLE_WALLET_NAME } from './fixtures/wallet';

const WEB_URL = 'http://localhost:5173';
const SUI = `0x${'0'.repeat(63)}2::sui::SUI`;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const nav = (page: Page) => page.getByRole('navigation', { name: 'Workspaces' });
const openWorkspace = async (page: Page, label: string) => {
  const b = nav(page).getByRole('button', { name: label, exact: true });
  await b.click();
  await expect(b).toHaveAttribute('aria-current', 'page');
};
const approvals = (page: Page) => page.getByRole('button', { name: /proposals? waiting for you$/ });

interface Person { page: Page; email: string; address: string }

async function signIn(page: Page, email: string, sub: string): Promise<Person> {
  await loginAs(page, { email, sub });
  return { page, email, address: googleWalletAddress(page) };
}

async function newPerson(browser: Browser, email: string, sub: string): Promise<Person & { close(): Promise<void> }> {
  const context = await browser.newContext({ baseURL: WEB_URL });
  const page = await context.newPage();
  await prepare(page);
  return { ...(await signIn(page, email, sub)), close: () => context.close() };
}

/**
 * Opens the confirm box a button just revealed, checks that it names `who`, confirms, and checks that the sponsored
 * transaction was prepared for exactly that address (the request's `sender`) and signed by that person's test wallet.
 * If signing silently fell back to another account, one of these three would differ.
 */
async function confirmAs(who: Person, confirmLabel: string): Promise<void> {
  const box = who.page.locator('.st-signconfirm');
  await expect(box).toBeVisible();
  await expect(box.locator('.st-signconfirm__title')).toHaveText(`Sign with Google sign-in · ${short(who.address)}?`);
  const walletBefore = (await walletCalls(who.page)).filter((c) => c === `${TEST_GOOGLE_WALLET_NAME}:signTransaction`).length;
  const prepared = who.page.waitForRequest((r) => r.method() === 'POST' && /\/chain\/tx$/.test(r.url()));
  await box.getByRole('button', { name: confirmLabel }).click();
  const sender = (JSON.parse((await prepared).postData() ?? '{}') as { sender?: string }).sender;
  expect(sender?.toLowerCase(), `${who.email} must be the sender of the sponsored transaction`).toBe(who.address.toLowerCase());
  await expect.poll(async () => (await walletCalls(who.page)).filter((c) => c === `${TEST_GOOGLE_WALLET_NAME}:signTransaction`).length)
    .toBe(walletBefore + 1);
}

async function createCompany(page: Page, name: string): Promise<string> {
  await expect(page.getByRole('heading', { name: 'Create your company' })).toBeVisible();
  await page.getByLabel('Company name').fill(name);
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page.getByLabel('Company').locator('option:checked')).toHaveText(name);
  const { entities } = (await (await page.request.get(`${API_URL}/entities`)).json()) as { entities: Array<{ id: string; displayName: string }> };
  const e = entities.find((x) => x.displayName === name);
  if (!e) throw new Error(`company ${name} not listed`);
  return e.id;
}

/** A enables on-chain anchoring, invites B, B signs in, A proposes adding B (a one-person company: effective at once). */
async function twoSignerCompany(browser: Browser, a: Person, tag: string) {
  const id = await createCompany(a.page, `Signers ${tag}`);
  await openWorkspace(a.page, 'Settings');

  const panel = a.page.locator('#signers-panel');
  await panel.getByRole('button', { name: 'Enable on-chain anchoring' }).click();
  await confirmAs(a, 'Sign and enable');
  await expect(panel.getByRole('status').filter({ hasText: 'On-chain anchoring is enabled.' })).toBeVisible();
  const signers = panel.getByRole('table', { name: 'On-chain signers' });
  await expect(signers.getByRole('row').filter({ hasText: a.email })).toHaveCount(1);

  const bEmail = `b-${tag}@e2e.test`;
  await a.page.getByLabel('Email', { exact: true }).fill(bEmail);
  await a.page.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(a.page.getByRole('status').filter({ hasText: 'Invitation recorded.' })).toBeVisible();

  const b = await newPerson(browser, bEmail, `sub-b-${tag}`);
  await expect(b.page.getByLabel('Company').locator('option')).toHaveText([`Signers ${tag}`]);

  // The candidate list was read before B existed.
  await a.page.reload();
  await openWorkspace(a.page, 'Settings');
  await panel.getByLabel('Credential').selectOption({ value: b.address });
  await panel.getByRole('button', { name: 'Propose adding' }).click();
  await confirmAs(a, 'Sign and propose');
  await expect(panel.getByRole('status').filter({ hasText: 'Proposed.' })).toBeVisible();
  await expect(signers.getByRole('row').filter({ hasText: bEmail })).toHaveCount(1);
  await expect(panel.getByText('Approvals to anchor a period').locator('xpath=following-sibling::dd[1]')).toHaveText('2');
  return { id, b };
}

/**
 * Books for last month, closed and locked: what a company needs before a snapshot can be anchored. Returns that month and
 * leaves it chosen.
 */
async function lockPeriod(page: Page, id: string): Promise<string> {
  const [month, current] = await openBooks(page, id, 1);
  const PERIOD = month!.periodId;
  const e = `${API_URL}/entities/${encodeURIComponent(id)}`;
  const post = async (path: string, data: unknown) => {
    const r = await page.request.post(`${e}${path}`, { data });
    expect(r.status(), `${path}: ${await r.text()}`).toBeLessThan(300);
  };
  await post('/assets', { coinType: '0x2::sui::SUI', decimals: 9, symbol: 'SUI', reason: 'e2e manual registration' });
  const base = {
    schemaVersion: 'v1', eventGroupId: null, entityId: id, bookId: 'main', wallet: '0xacmeTreasury', coinType: SUI,
    assetDecimals: 9, considerationAsset: null, considerationQtyMinor: null, considerationDecimals: null, eventIndex: 0,
  };
  await post('/events', { event: { ...base, eventId: 'evt-open', rawPayloadHash: 'h-open', txDigest: 'D-open', eventType: 'OPENING_LOT',
    counterparty: null, quantityMinor: '1000000000000', eventTime: `${PERIOD}-01T09:00:00Z`, economicPurpose: 'OPENING_BALANCE',
    ownershipChange: false, openingCostMinor: '1000000' } });
  await post('/events', { event: { ...base, eventId: 'evt-receipt', rawPayloadHash: 'h-rcpt', txDigest: 'D-rcpt', eventType: 'DIGITAL_ASSET_RECEIPT',
    counterparty: '0xcustomerA', quantityMinor: '5000000000', eventTime: `${PERIOD}-02T09:00:00Z`, economicPurpose: 'RECEIVABLE_SETTLEMENT',
    ownershipChange: true } });

  // Ingest -> classify -> a person decides the receipt (a signed approval, as in S7).
  await page.reload();
  await openWorkspace(page, 'Close');
  const steps = page.locator('details.close-steps-secondary');
  await steps.locator('summary').click();
  await steps.getByRole('button', { name: 'Ingest fixture' }).click();
  await steps.getByRole('button', { name: /Go to review/ }).click();
  await expect(steps.getByRole('heading', { name: 'Review' })).toBeVisible();
  await steps.getByLabel('Final event type').fill('DIGITAL_ASSET_RECEIPT');
  await steps.getByLabel('Final purpose').fill('RECEIVABLE_SETTLEMENT');
  await steps.getByRole('button', { name: 'Approve' }).click();
  await expect(steps.getByRole('button', { name: /Post the journal/ })).toBeVisible();

  // Prices must exist for the exact dates (event day, period end) or the rules and the revaluation refuse.
  await post('/prices', { coinType: '0x2::sui::SUI', asOf: `${PERIOD}-02`, price: '1.20' });
  await post('/prices', { coinType: '0x2::sui::SUI', asOf: month!.endDate, price: '1.50' });
  await post('/run-rules', { periodId: PERIOD });
  await post('/revaluation/run', { periodId: PERIOD });

  // The only break left is the statement mock; a person resolves it, then locks.
  await page.reload();
  await openWorkspace(page, 'Reconciliation');
  await page.locator('.recon-workspace tbody tr').first().click();
  await page.getByRole('button', { name: 'Resolve' }).click();
  await expect(page.getByText('All accounts reconciled')).toBeVisible();
  await openWorkspace(page, 'Close');
  await page.getByRole('button', { name: 'Lock the period' }).click();
  await expect(page.getByRole('button', { name: 'Period locked' })).toBeVisible();
  // A lock does not move the screen; a reload would, to the month that is now active, unless this one was chosen.
  await chooseMonth(page, current!.periodId);
  await chooseMonth(page, PERIOD);
  return PERIOD;
}

/** Close workspace -> step flow -> Anchor step -> Freeze (the same snapshot every time: content unchanged). */
async function openAnchorStep(page: Page): Promise<Locator> {
  await page.reload();
  await openWorkspace(page, 'Close');
  const steps = page.locator('details.close-steps-secondary');
  await steps.locator('summary').click();
  await steps.getByRole('button', { name: 'Go to classification →' }).click(); // a locked month takes no ingest
  await steps.getByRole('button', { name: /Go to review/ }).click();
  await steps.getByRole('button', { name: 'Go to journal →' }).click();
  await steps.getByRole('button', { name: /Snapshot & anchor/ }).click();
  await expect(steps.getByRole('heading', { name: 'Snapshot & Anchor' })).toBeVisible();
  return steps;
}

async function freezeAndSubmit(a: Person, period: string): Promise<Locator> {
  const steps = await openAnchorStep(a.page);
  await steps.getByRole('button', { name: 'Freeze snapshot' }).click();
  await expect(steps.getByText('2 signers must agree. You count as the first.')).toBeVisible();
  await expectBrassPill(steps.getByRole('button', { name: 'Submit for review' }));
  await steps.getByRole('button', { name: 'Submit for review' }).click();
  await expect(steps.getByText(`Submitting ${period} for review. It is anchored once 1 more signer approves.`)).toBeVisible();
  await confirmAs(a, 'Sign and submit');
  await expect(steps.getByText('Awaiting review', { exact: true })).toBeVisible();
  return steps;
}

interface Anchors { anchors: Array<{ seq: number; approvers: string[]; preparer: string; legacy: boolean }> }
const anchorsOf = async (page: Page, id: string): Promise<Anchors['anchors']> => {
  const res = await page.request.get(`${API_URL}/entities/${encodeURIComponent(id)}/anchors`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as Anchors).anchors;
};

/**
 * Reloads and waits for the chain view that page asks for AFTER the reload. Absence checks ("no pill", "no chip") are
 * true on a page that has not loaded yet, so they must never run before this has returned. Also asserts, on the
 * server's own answer for this viewer, that nothing is left for them to approve or veto.
 */
async function reloadAndLoadChain(who: Person, id: string, opts: { nothingToDo: boolean }): Promise<void> {
  const url = `${API_URL}/entities/${encodeURIComponent(id)}/chain`;
  const [res] = await Promise.all([
    who.page.waitForResponse((r) => r.request().method() === 'GET' && r.url().split('?')[0] === url),
    who.page.reload(),
  ]);
  expect(res.status(), `${who.email}: chain view`).toBe(200);
  if (!opts.nothingToDo) return;
  const view = (await res.json()) as { enabled: boolean; proposals: Array<{ iCanApprove: boolean; iCanVeto: boolean }> };
  expect(view.enabled).toBe(true);
  expect(view.proposals.filter((p) => p.iCanApprove || p.iCanVeto), `${who.email}: proposals still open to them`).toEqual([]);
}

const lower = (xs: string[]) => xs.map((x) => x.toLowerCase()).sort();

async function expectAnchoredForBoth(a: Person, b: Person, id: string): Promise<void> {
  const list = await anchorsOf(a.page, id);
  const newest = [...list].sort((x, y) => y.seq - x.seq)[0]!;
  expect(lower(newest.approvers), 'both signers approved').toEqual(lower([a.address, b.address]));
  expect(newest.preparer.toLowerCase(), 'A prepared it').toBe(a.address.toLowerCase());
  expect(newest.legacy).toBe(false);

  for (const who of [a, b]) {
    await reloadAndLoadChain(who, id, { nothingToDo: true });
    await openWorkspace(who.page, 'Close');
    // The cockpit has loaded once its period status shows; only then is "no review chip" evidence.
    await expect(who.page.locator('.status-chip')).toBeVisible();
    await expect(who.page.locator('.review-chip'), `${who.email}: no longer awaiting review`).toHaveCount(0);
    const steps = await openAnchorStepNoFreeze(who.page);
    // The celebration heading belongs to the signer who completed it (asserted in the tests); a signer who
    // reopens the step later sees the anchor chain, so that is what both must show.
    await expect(steps.getByText('seq #1')).toBeVisible();
    await expect(approvals(who.page), `${who.email}: nothing waiting`).toHaveCount(0);
  }
}

/** Like openAnchorStep, from the Close workspace already open (no reload). */
async function openAnchorStepNoFreeze(page: Page): Promise<Locator> {
  const steps = page.locator('details.close-steps-secondary');
  await steps.locator('summary').click();
  await steps.getByRole('button', { name: 'Go to classification →' }).click(); // a locked month takes no ingest
  await steps.getByRole('button', { name: /Go to review/ }).click();
  await steps.getByRole('button', { name: 'Go to journal →' }).click();
  await steps.getByRole('button', { name: /Snapshot & anchor/ }).click();
  return steps;
}

test('C8: enable the chain, add a signer, submit an anchor, the second signer approves it: no wallet extension', async ({ page, browser }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const a = await signIn(page, 'a-main@e2e.test', 'sub-a-main');
  const { id, b } = await twoSignerCompany(browser, a, 'main');
  try {
    const period = await lockPeriod(a.page, id);
    const stepsA = await freezeAndSubmit(a, period);
    await expect(stepsA.getByText('Waiting for: b-main@e2e.test')).toBeVisible();
    await expect(approvals(a.page), 'the preparer has nothing to approve').toHaveCount(0);

    // B sees the count in the navigation, reaches the anchor step from it and approves.
    await b.page.reload();
    await expect(approvals(b.page)).toHaveAccessibleName('1 proposal waiting for you');
    // B's screen is on the current month: following the item moves it to the month the proposal is about.
    await expect(monthButton(b.page)).not.toHaveAccessibleName(new RegExp(period));
    await approvals(b.page).click();
    await b.page.locator('#approvals-list').getByRole('button').first().click();
    await expect(monthButton(b.page)).toHaveAccessibleName(new RegExp(`^Accounting month: ${period} `));
    const stepsB = b.page.locator('details.close-steps-secondary');
    await expect(stepsB.getByRole('heading', { name: 'Snapshot & Anchor' })).toBeVisible();
    await expect(stepsB.getByText('Awaiting your review')).toBeVisible();
    await expect(stepsB.getByText('Prepared by')).toBeVisible();
    await expect(stepsB.locator('dd').getByText(a.email, { exact: true })).toBeVisible();
    await expectBrassPill(stepsB.getByRole('button', { name: 'Approve', exact: true }));
    await stepsB.getByRole('button', { name: 'Approve', exact: true }).click();
    await confirmAs(b, 'Sign and approve');
    await expect(stepsB.getByRole('heading', { name: 'Anchored on-chain ⚓' })).toBeVisible();
    await expect(approvals(b.page), 'nothing waiting after approving').toHaveCount(0);

    await expectAnchoredForBoth(a, b, id);
  } finally {
    await b.close();
  }
});

test('C8: the preparer withdraws before the second signer approves; the snapshot can be submitted again and then anchors', async ({ page, browser }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const a = await signIn(page, 'a-wd@e2e.test', 'sub-a-wd');
  const { id, b } = await twoSignerCompany(browser, a, 'wd');
  try {
    const period = await lockPeriod(a.page, id);
    const stepsA = await freezeAndSubmit(a, period);

    await b.page.reload();
    await expect(approvals(b.page)).toHaveAccessibleName('1 proposal waiting for you');

    await stepsA.getByRole('button', { name: 'Withdraw submission' }).click();
    await confirmAs(a, 'Sign and withdraw');
    // Back to frozen: it can be submitted again, nothing is awaiting review any more.
    await expect(stepsA.getByRole('button', { name: 'Submit for review' })).toBeVisible();
    await expect(stepsA.getByText('Awaiting review', { exact: true })).toHaveCount(0);
    expect(await anchorsOf(a.page, id), 'withdrawing anchors nothing').toEqual([]);
    await reloadAndLoadChain(b, id, { nothingToDo: true });
    await expect(approvals(b.page), 'the withdrawn proposal is gone from B').toHaveCount(0);

    // Not stuck: submit again, B approves.
    await stepsA.getByRole('button', { name: 'Submit for review' }).click();
    await confirmAs(a, 'Sign and submit');
    await expect(stepsA.getByText('Awaiting review', { exact: true })).toBeVisible();

    await b.page.reload();
    await expect(approvals(b.page)).toHaveAccessibleName('1 proposal waiting for you');
    await approvals(b.page).click();
    await b.page.locator('#approvals-list').getByRole('button').first().click();
    const stepsB = b.page.locator('details.close-steps-secondary');
    await stepsB.getByRole('button', { name: 'Approve', exact: true }).click();
    await confirmAs(b, 'Sign and approve');
    await expect(stepsB.getByRole('heading', { name: 'Anchored on-chain ⚓' })).toBeVisible();

    await expectAnchoredForBoth(a, b, id);
  } finally {
    await b.close();
  }
});
