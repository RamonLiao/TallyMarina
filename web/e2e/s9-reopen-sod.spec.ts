/**
 * S9 — reopening a locked period: one member asks, then the request is approved.
 *
 * Real browser, real API process. WHY: the unit tests fake both the API and the CSS. Only here is it shown that two
 * separately signed-in people can take a period from LOCKED to OPEN, that the requester cannot approve their own
 * request while there is someone else, and that a one-person company's approval is visibly marked as not separated.
 *
 * Screenshots are opt-in: REOPEN_SHOTS_DIR=<dir> writes <screen>-<width>.png.
 */
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { API_URL, expect, loginAs, prepare, test } from './fixtures/auth';
import { chooseMonth, openBooks } from './helpers';

const WEB_URL = 'http://localhost:5173';
const SUI = `0x${'0'.repeat(63)}2::sui::SUI`;
const SHOTS_DIR = process.env['REOPEN_SHOTS_DIR'];
const WIDTHS = [{ width: 375, height: 812 }, { width: 768, height: 1024 }, { width: 1280, height: 800 }] as const;
const DESKTOP = WIDTHS[2];
const REASON = 'A customer receipt of 5 SUI was booked against the wrong receivable; last month’s close has to be restated.';

test.describe.configure({ timeout: 180_000 });

const openWorkspace = async (page: Page, label: string) => {
  const b = page.getByRole('navigation', { name: 'Workspaces' }).getByRole('button', { name: label, exact: true });
  await b.click();
  await expect(b).toHaveAttribute('aria-current', 'page');
};

const card = (page: Page) => page.locator('.reopen-card');
const chip = (page: Page) => page.getByRole('button', { name: 'Reopen requested', exact: true });

async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    // A smooth scroll is over once the position has not moved for 10 frames.
    let last = -1;
    for (let still = 0; still < 10;) {
      await new Promise<void>((r) => { requestAnimationFrame(() => r()); });
      still = window.scrollY === last ? still + 1 : 0;
      last = window.scrollY;
    }
    await Promise.all(document.getAnimations()
      .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
      .map((a) => a.finished.catch(() => undefined)));
  });
}

/** Photographs the reopen card (when asked to) at every width, then returns to desktop. */
async function shoot(page: Page, screen: string): Promise<void> {
  if (!SHOTS_DIR) return;
  for (const viewport of WIDTHS) {
    await page.setViewportSize(viewport);
    await settle(page);
    await card(page).screenshot({ path: join(SHOTS_DIR, `${screen}-${viewport.width}.png`) });
  }
  await page.setViewportSize(DESKTOP);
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

/** Books for last month, closed and locked (the steps of S8). Returns that month, still on screen. */
async function lockPeriod(page: Page, id: string): Promise<string> {
  const [month] = await openBooks(page, id, 1);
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

  await post('/prices', { coinType: '0x2::sui::SUI', asOf: `${PERIOD}-02`, price: '1.20' });
  await post('/prices', { coinType: '0x2::sui::SUI', asOf: month!.endDate, price: '1.50' });
  await post('/run-rules', { periodId: PERIOD });
  await post('/revaluation/run', { periodId: PERIOD });

  await page.reload();
  await openWorkspace(page, 'Reconciliation');
  await page.locator('.recon-workspace tbody tr').first().click();
  await page.getByRole('button', { name: 'Resolve' }).click();
  await expect(page.getByText('All accounts reconciled')).toBeVisible();
  await openWorkspace(page, 'Close');
  await page.getByRole('button', { name: 'Lock the period' }).click();
  await expect(page.getByRole('button', { name: 'Period locked' })).toBeVisible();
  return PERIOD;
}

async function requestReopen(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Reopen…' }).click();
  const form = page.getByRole('dialog', { name: 'Reopen period' });
  await form.getByLabel('Restatement reason (required)').fill(REASON);
  await form.getByLabel('Affected amount estimate, minor units (optional)').fill('150000');
  await form.getByRole('button', { name: 'Request reopen' }).click();
  await expect(card(page).getByRole('status').filter({ hasText: 'Reopen requested.' })).toBeVisible();
  await expect(card(page).locator('.reopen-reason')).toHaveText(REASON);
}

const approveButton = (page: Page) => card(page).getByRole('button', { name: 'Approve & reopen' });

async function approve(page: Page): Promise<void> {
  await approveButton(page).click();
  await card(page).locator('.st-signconfirm').getByRole('button', { name: 'Sign and approve' }).click();
  await expect(card(page).getByRole('status').filter({ hasText: 'Period reopened.' })).toBeVisible();
}

/** The heading is on screen and nothing is drawn over it. */
const headingUncovered = (page: Page) => page.locator('#reopen-heading').evaluate((el) => {
  const r = el.getBoundingClientRect();
  if (r.top < 0 || r.bottom > window.innerHeight) return false;
  return [[r.left + 2, r.top + 2], [r.left + r.width / 2, r.top + r.height / 2], [r.left + 2, r.bottom - 2]]
    .every(([x, y]) => el.contains(document.elementFromPoint(x!, y!)));
});

test('two people: one asks, the other approves', async ({ page: a, browser }) => {
  await a.setViewportSize(DESKTOP);
  await loginAs(a, { email: 'a-two@e2e.test', sub: 'sub-s9-a' });
  const id = await createCompany(a, 'Reopen Two People');
  await openWorkspace(a, 'Settings');
  await a.getByLabel('Email', { exact: true }).fill('b-two@e2e.test');
  await a.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(a.getByRole('status').filter({ hasText: 'Invitation recorded.' })).toBeVisible();

  const context = await browser.newContext({ baseURL: WEB_URL });
  try {
    // B is a member before A asks: with A alone the company would be a one-person company.
    const b = await context.newPage();
    await b.setViewportSize(DESKTOP);
    await prepare(b);
    await loginAs(b, { email: 'b-two@e2e.test', sub: 'sub-s9-b' });
    await expect(b.getByLabel('Company').locator('option:checked')).toHaveText('Reopen Two People');
    const approvePosts: string[] = [];
    b.on('request', (r) => {
      if (r.method() === 'POST' && /\/reopen-requests\/[^/]+\/approve$/.test(r.url())) {
        approvePosts.push('x-action-signature' in r.headers() ? 'signed' : 'prepare');
      }
    });

    const period = await lockPeriod(a, id);
    await requestReopen(a);
    await expect(card(a).getByText('Waiting for another member to approve.')).toBeVisible();
    await expect(card(a).getByRole('button', { name: 'Withdraw request' })).toBeVisible();
    await expect(approveButton(a), 'the requester cannot approve').toHaveCount(0);
    await shoot(a, 'two-requester');

    await b.reload();
    await openWorkspace(b, 'Close');
    await chooseMonth(b, period);
    await expect(chip(b)).toBeVisible();
    for (const viewport of WIDTHS) {
      await b.setViewportSize(viewport);
      await b.evaluate(() => window.scrollTo(0, 0));
      await settle(b);
      await expect(b.locator('#reopen-heading'), 'the card starts off screen, or the jump proves nothing').not.toBeInViewport();
      await chip(b).click();
      await settle(b);
      await expect(b.locator('#reopen-heading')).toBeFocused();
      expect(await headingUncovered(b), `heading visible and uncovered @ ${viewport.width}`).toBe(true);
      if (SHOTS_DIR) await b.screenshot({ path: join(SHOTS_DIR, `two-approver-after-jump-${viewport.width}.png`) });
    }
    await b.setViewportSize(DESKTOP);
    await expect(card(b).locator('.reopen-reason')).toHaveText(REASON);
    await expect(card(b).getByText('a-two@e2e.test', { exact: false })).toBeVisible();
    await shoot(b, 'two-approver');

    await approveButton(b).click();
    const box = card(b).locator('.st-signconfirm');
    await expect(box.getByRole('button', { name: 'Sign and approve' })).toBeVisible();
    await shoot(b, 'two-confirm');
    await box.getByRole('button', { name: 'Cancel' }).click();
    await expect(box).toHaveCount(0);
    await expect(approveButton(b)).toBeFocused();
    await expect(b.locator('.status-chip')).toHaveText('Locked');
    expect(approvePosts, 'cancelling sends nothing').toEqual([]);

    await approve(b);
    expect(approvePosts, 'one signed approval: ask for the statement, then send it signed').toEqual(['prepare', 'signed']);

    // A has not been told: the screen is stale until the window gets focus again.
    await expect(a.locator('.status-chip')).toHaveText('Locked');
    await a.evaluate(() => window.dispatchEvent(new Event('focus')));

    for (const who of [a, b]) {
      await expect(who.locator('.status-chip')).toHaveText('Active');
      await expect(card(who).getByText('Separated', { exact: true })).toHaveCount(1);
      await expect(who.getByText(/not separated/i)).toHaveCount(0);
      await expect(card(who).getByText('a-two@e2e.test → b-two@e2e.test', { exact: false })).toBeVisible();
      await expect(chip(who)).toHaveCount(0);
      await expect(who.getByText('Joined after the lock'), 'B was a member before the lock').toHaveCount(0);
    }
    await shoot(b, 'two-history');
  } finally {
    await context.close();
  }
});

test('someone who joins after the lock approves: the record names them', async ({ page: a, browser }) => {
  await a.setViewportSize(DESKTOP);
  await loginAs(a, { email: 'a-late@e2e.test', sub: 'sub-s9-late-a' });
  const id = await createCompany(a, 'Reopen Late Joiner');
  const period = await lockPeriod(a, id);
  await openWorkspace(a, 'Settings');
  await a.getByLabel('Email', { exact: true }).fill('b-late@e2e.test');
  await a.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(a.getByRole('status').filter({ hasText: 'Invitation recorded.' })).toBeVisible();

  const context = await browser.newContext({ baseURL: WEB_URL });
  try {
    const b = await context.newPage();
    await b.setViewportSize(DESKTOP);
    await prepare(b);
    await loginAs(b, { email: 'b-late@e2e.test', sub: 'sub-s9-late-b' });
    await expect(b.getByLabel('Company').locator('option:checked')).toHaveText('Reopen Late Joiner');

    await openWorkspace(a, 'Close');
    await requestReopen(a);

    await b.reload();
    await openWorkspace(b, 'Close');
    await chooseMonth(b, period);
    await approveButton(b).click();
    const box = card(b).locator('.st-signconfirm');
    await expect(box).toContainText('The record will show who joined after the lock: b-late@e2e.test.');
    await shoot(b, 'joined-confirm');
    await box.getByRole('button', { name: 'Sign and approve' }).click();
    await expect(card(b).getByRole('status').filter({ hasText: 'Period reopened.' })).toBeVisible();
    await expect(card(b).locator('.reopen-rows').getByText('Joined after the lock: b-late@e2e.test', { exact: true })).toBeVisible();
    await shoot(b, 'joined-history');
  } finally {
    await context.close();
  }
});

test('one person: approves their own request, and the record says so', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await loginAs(page, { email: 'solo@e2e.test', sub: 'sub-s9-solo' });
  const id = await createCompany(page, 'Reopen One Person');
  await lockPeriod(page, id);
  await requestReopen(page);

  await expect(card(page).getByText('This company has one member. The approval will be recorded as "Single member, not separated".')).toBeVisible();
  await shoot(page, 'one-warning');
  await approve(page);

  await expect(page.locator('.status-chip')).toHaveText('Active');
  await expect(card(page).locator('.reopen-rows').getByText('Single member, not separated', { exact: true })).toHaveCount(1);
  await expect(card(page).getByText('Separated', { exact: true })).toHaveCount(0);
  await shoot(page, 'one-history');
});
