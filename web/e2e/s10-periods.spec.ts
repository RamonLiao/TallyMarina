/**
 * S10 — accounting months, end to end.
 *
 * WHY: months are closed one at a time and in order, and everything on screen has to be about the month chosen in the top
 * bar. Only a real browser against a real server shows that switching back to a closed month brings its own figures, that
 * the step flow still reaches anchoring there, that a quarter adds up to its months, and that the month switcher can be
 * reached and read at every width.
 *
 * Screenshots are opt-in: PERIOD_SHOTS_DIR=<dir> writes <screen>-<width>.png.
 */
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { API_URL, expect, loginAs, test } from './fixtures/auth';
import { chooseMonth, monthButton, monthsOf, openBooks, type Month } from './helpers';

const SHOTS_DIR = process.env['PERIOD_SHOTS_DIR'];
const SHOT_WIDTHS = [{ width: 375, height: 812 }, { width: 768, height: 1024 }, { width: 1280, height: 900 }] as const;
const DESKTOP = SHOT_WIDTHS[2];
/** A width between the phone layout and the full desktop one, where the bar uses its compact sizes. */
const BAR_WIDTHS = [SHOT_WIDTHS[0], SHOT_WIDTHS[1], { width: 900, height: 900 }, DESKTOP] as const;
const SUI = `0x${'0'.repeat(63)}2::sui::SUI`;
const ZONE = 'America/North_Dakota/New_Salem';
const WALLET = '0xacmeTreasury';
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

test.describe.configure({ timeout: 240_000 });
test.beforeEach(({ page }) => page.setDefaultTimeout(15_000));

/** Entry animations are over; endless ones (spinners) never are. */
const settle = (page: Page) => page.evaluate(async () => {
  await new Promise<void>((r) => { requestAnimationFrame(() => requestAnimationFrame(() => r())); });
  await Promise.all(document.getAnimations()
    .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
    .map((a) => a.finished.catch(() => undefined)));
});

const pageOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/**
 * At each width: waits for `ready`, checks the page does not scroll sideways, and photographs it when asked to.
 * Back to desktop afterwards.
 */
async function shoot(page: Page, screen: string, ready: Locator): Promise<void> {
  for (const viewport of SHOT_WIDTHS) {
    await page.setViewportSize(viewport);
    await expect(ready).toBeVisible();
    await settle(page);
    expect.soft(await pageOverflow(page), `${screen} @ ${viewport.width}: the page scrolls sideways by`).toBeLessThanOrEqual(0);
    if (SHOTS_DIR) await page.screenshot({ path: join(SHOTS_DIR, `${screen}-${viewport.width}.png`), fullPage: true });
  }
  await page.setViewportSize(DESKTOP);
}

const openWorkspace = async (page: Page, label: string) => {
  const b = page.getByRole('navigation', { name: 'Workspaces' }).getByRole('button', { name: label, exact: true });
  await b.click();
  await expect(b).toHaveAttribute('aria-current', 'page');
};

async function createCompany(page: Page, name: string): Promise<string> {
  await expect(page.getByLabel('Company').locator('option:checked')).toHaveText(name);
  const { entities } = (await (await page.request.get(`${API_URL}/entities`)).json()) as { entities: Array<{ id: string; displayName: string }> };
  return entities.find((x) => x.displayName === name)!.id;
}

const poster = (page: Page, id: string) => async (path: string, data: unknown) => {
  const r = await page.request.post(`${API_URL}/entities/${encodeURIComponent(id)}${path}`, { data });
  expect(r.status(), `${path}: ${await r.text()}`).toBeLessThan(300);
  return r.json();
};
type Post = ReturnType<typeof poster>;
const registerSui = (post: Post) => post('/assets', { coinType: '0x2::sui::SUI', decimals: 9, symbol: 'SUI', reason: 'e2e manual registration' });
const sendPrice = (post: Post, asOf: string, price: string) => post('/prices', { coinType: '0x2::sui::SUI', asOf, price });
/** Stores one transaction in whole SUI, at 18:00 UTC of `day` unless told otherwise. */
const sender = (post: Post, id: string) =>
  async (tag: string, day: string, eventType: string, economicPurpose: string, units: number, over: Record<string, unknown> = {}) =>
    ((await post('/events', { event: {
      schemaVersion: 'v1', eventGroupId: null, entityId: id, bookId: 'main', wallet: WALLET, coinType: SUI, assetDecimals: 9,
      considerationAsset: null, considerationQtyMinor: null, considerationDecimals: null, eventIndex: 0, eventId: `evt-${tag}`,
      rawPayloadHash: `h-${tag}`, txDigest: `D-${tag}`, eventType, economicPurpose, counterparty: '0xcounterparty',
      quantityMinor: `${units}000000000`, eventTime: `${day}T18:00:00Z`, ownershipChange: true, ...over,
    } })) as { eventId: string }).eventId;
const monthsBefore = (month: string, n: number): string =>
  new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 1 - n, 1)).toISOString().slice(0, 7);

const flow = (page: Page) => page.locator('details.close-steps-secondary');

/** Close -> the step flow, on its Ingest step for the chosen month. */
async function toIngest(page: Page): Promise<Locator> {
  await openWorkspace(page, 'Close');
  const steps = flow(page);
  // Open already when the flow was used on this screen before.
  if ((await steps.getAttribute('open')) === null) await steps.locator('summary').click();
  // A step other than the first is left over only within one month: the rail goes back to Ingest.
  const rail = steps.getByRole('navigation', { name: 'Close-the-period progress' });
  await expect(rail).toBeVisible();
  const back = rail.getByRole('button', { name: /Ingest/ });
  if ((await back.count()) > 0) await back.click();
  return steps;
}

/** Ingest -> the Classify step of a month that is not locked. */
async function toClassify(page: Page): Promise<Locator> {
  const steps = await toIngest(page);
  await steps.getByRole('button', { name: 'Ingest fixture' }).click();
  await expect(steps.getByRole('heading', { name: 'Classify' })).toBeVisible();
  return steps;
}

/** A locked month takes no ingest, says why, and leads on without a write. */
async function toClassifyLocked(page: Page, periodId: string): Promise<Locator> {
  const steps = await toIngest(page);
  const ingest = steps.getByRole('button', { name: 'Ingest fixture' });
  await expect(ingest).toBeDisabled();
  await expect(ingest).toHaveAccessibleDescription(`${periodId} is locked`);
  await steps.getByRole('button', { name: 'Go to classification →' }).click();
  await expect(steps.getByRole('heading', { name: 'Classify' })).toBeVisible();
  return steps;
}

async function toReview(page: Page): Promise<Locator> {
  const steps = await toClassify(page);
  await steps.getByRole('button', { name: 'Go to review →' }).click();
  return steps;
}

/** Approves everything waiting in the chosen month, each as what it is. */
async function approveAll(steps: Locator, types: Map<string, [string, string]>, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const id = (await steps.locator('p.mono').first().innerText()).trim();
    const what = types.get(id);
    expect(what, `an event this test did not expect to review: ${id}`).toBeDefined();
    await steps.getByLabel('Final event type').fill(what![0]);
    await steps.getByLabel('Final purpose').fill(what![1]);
    await steps.getByRole('button', { name: 'Approve' }).click();
    await expect(steps.locator('p.mono').filter({ hasText: id })).toHaveCount(0);
  }
}

/** Decides every difference of the chosen month: without a statement, every coin that moved is one. */
async function reconcile(page: Page): Promise<void> {
  await openWorkspace(page, 'Reconciliation');
  const rows = page.locator('table.recon-table > tbody > tr');
  await expect(rows.first()).toBeVisible();
  for (let i = 0; i < await rows.count(); i += 1) {
    await rows.nth(i).click();
    await page.getByRole('button', { name: 'Resolve' }).click();
    await expect(rows.nth(i).locator('td[data-label="Status"]')).toHaveText('resolved');
  }
  await expect(page.getByText('All accounts reconciled')).toBeVisible();
}

/** The bar shows the month and its status, inside the page. */
async function expectBarFits(page: Page, month: string, status: string, width: number): Promise<void> {
  const button = monthButton(page);
  await expect(button.getByText(month, { exact: true })).toBeVisible();
  await expect(button.getByText(`· ${status}`, { exact: true })).toBeVisible();
  const box = (await button.boundingBox())!;
  expect(box.x, `switcher left edge @ ${width}`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `switcher right edge @ ${width}`).toBeLessThanOrEqual(width);
  expect(await pageOverflow(page), `page overflow @ ${width}`).toBeLessThanOrEqual(0);
}

test('the month switcher: every width, a long list, the keyboard', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await loginAs(page, { email: 's10-switcher@treasury-operations.e2e.test', sub: 'sub-s10-switcher' });
  const name = 'International Digital Asset Treasury Holdings';
  await page.getByLabel('Company name').fill(name);
  await page.getByRole('button', { name: 'Create company' }).click();
  const id = await createCompany(page, name);
  const periods = await openBooks(page, id, 30);
  const newestFirst = periods.map((p) => p.periodId).reverse();
  const [current, oldest] = [newestFirst[0]!, newestFirst.at(-1)!];

  const button = monthButton(page);
  const list = page.getByRole('listbox', { name: 'Accounting month' });
  const option = (month: string) => list.getByRole('option').filter({ hasText: month });
  const insideList = async (month: string) => {
    const [outer, inner] = [(await list.boundingBox())!, (await option(month).boundingBox())!];
    return inner.y >= outer.y - 1 && inner.y + inner.height <= outer.y + outer.height + 1;
  };

  for (const viewport of BAR_WIDTHS) {
    await page.setViewportSize(viewport);
    await expectBarFits(page, oldest, 'Active', viewport.width);
    await button.click();
    await expect(list).toBeVisible();
    await settle(page);
    const box = (await list.boundingBox())!;
    expect(box.x, `list left @ ${viewport.width}`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `list right @ ${viewport.width}`).toBeLessThanOrEqual(viewport.width);
    expect(box.y + box.height, `list bottom @ ${viewport.width}`).toBeLessThanOrEqual(viewport.height);
    expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight), 'the list scrolls in its own box').toBe(true);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
  }
  await page.setViewportSize(DESKTOP);
  await shoot(page, 'topbar-closed', button);
  for (const viewport of SHOT_WIDTHS) {
    await page.setViewportSize(viewport);
    await button.click();
    await expect(option(oldest)).toBeVisible();
    await settle(page);
    if (SHOTS_DIR) await page.screenshot({ path: join(SHOTS_DIR, `topbar-open-${viewport.width}.png`) });
    await page.keyboard.press('Escape');
  }
  await page.setViewportSize(DESKTOP);

  // The keyboard. The list is newest first.
  const highlighted = () => expect.poll(() => list.getAttribute('aria-activedescendant'));
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(list).toBeFocused();
  await highlighted().toBe(`period-${oldest}`); // the month on screen
  await page.keyboard.press('Home');
  await highlighted().toBe(`period-${current}`);
  expect(await insideList(current), 'Home scrolls to the top').toBe(true);
  await page.keyboard.press('ArrowDown');
  await highlighted().toBe(`period-${newestFirst[1]}`);
  await page.keyboard.press('ArrowUp');
  await highlighted().toBe(`period-${current}`);
  await page.keyboard.press('End');
  await highlighted().toBe(`period-${oldest}`);
  expect(await insideList(oldest), 'End scrolls to the bottom').toBe(true);
  await page.keyboard.press('Home');
  await page.keyboard.press('Enter');
  await expect(list).toHaveCount(0);
  await expect(button).toBeFocused();
  await expect(button).toHaveAccessibleName(`Accounting month: ${current} · Upcoming`);

  await page.keyboard.press(' ');
  await expect(list).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(button).toBeFocused();
  await expect(button, 'Escape changes nothing').toHaveAccessibleName(`Accounting month: ${current} · Upcoming`);

  await page.keyboard.press('Enter');
  await expect(list).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(list).toHaveCount(0);
  await expect(button).not.toBeFocused();
  expect(await page.evaluate(() => document.activeElement !== document.body), 'Tab moves on to the next control').toBe(true);

  // A month with no transactions can be locked; with no journal there is nothing to anchor, and the flow ends.
  await chooseMonth(page, oldest);
  await page.getByRole('button', { name: 'Lock the period' }).click();
  await expect(page.getByRole('button', { name: 'Period locked' })).toBeVisible();
  const steps = await toClassifyLocked(page, oldest);
  await expect(steps.getByText(`No transactions in ${oldest}.`)).toBeVisible();
  await expect(steps.getByRole('button', { name: /→/ })).toHaveCount(0);
});

/** The refusal is written beside its own field, is read out with it, and no other field or form line says it. */
async function expectFieldRefusal(page: Page, label: string, text: RegExp): Promise<void> {
  const input = page.getByLabel(label, { exact: true });
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input).toHaveAccessibleDescription(text);
  await expect(input).toBeFocused();
  const field = page.locator('.st-field').filter({ has: input });
  await expect(field.locator('.st-error')).toHaveText(text);
  const [control, message] = [(await input.boundingBox())!, (await field.locator('.st-error').boundingBox())!];
  expect(message.y, 'the message is under its field').toBeGreaterThanOrEqual(control.y + control.height - 1);
  await expect(page.getByRole('main').locator('.st-error')).toHaveCount(1);
  await expect(page.getByRole('main').locator('[aria-invalid="true"]')).toHaveCount(1);
}

/** 1110 -> "11.10" */
const cents = (n: number): string => `${Math.trunc(n / 100)}.${String(n % 100).padStart(2, '0')}`;
/** At cost less impairment, a month-end price writes down the units carried above it and leaves the others alone: only the former are in the card's row. */
function writeDown(lots: Array<[units: number, carriedAt: number]>, price: number) {
  const fallen = lots.filter(([, at]) => at > price);
  const prior = fallen.reduce((n, [units, at]) => n + units * at, 0);
  const current = fallen.reduce((n, [units]) => n + units * price, 0);
  return { prior: cents(prior), current: cents(current), loss: cents(prior - current) };
}

/** The whole table is in view: no header cell is cut, and there is nothing to scroll to sideways. */
async function expectTableFits(page: Page): Promise<void> {
  // 1024 and 1280, and both sides of the widths where the columns shown change.
  for (const width of [641, 768, 1024, 1025, 1199, 1200, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await settle(page);
    const box = await page.locator('.recon-tablewrap').evaluate((wrap) => ({
      right: wrap.getBoundingClientRect().right, scrolls: wrap.scrollWidth - wrap.clientWidth,
      headers: [...wrap.querySelectorAll('th')].map((th) => th.getBoundingClientRect()).filter((b) => b.width > 0).map((b) => b.right),
    }));
    expect(box.headers.length, `reconciliation @ ${width}: a table, not cards`).toBeGreaterThanOrEqual(6);
    expect.soft(Math.max(...box.headers), `reconciliation @ ${width}: right edge of the last header`).toBeLessThanOrEqual(box.right + 0.5);
    expect.soft(box.scrolls, `reconciliation @ ${width}: the table is wider than its column by`).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize(DESKTOP);
}

/** Every field of the Create company card keeps on its right the distance to the card that it has on its left. */
async function expectFieldsInsideCard(page: Page): Promise<void> {
  const card = page.getByRole('main').locator('.st-create');
  for (const viewport of SHOT_WIDTHS) {
    await page.setViewportSize(viewport);
    await settle(page);
    const outer = (await card.boundingBox())!;
    for (const label of ['Company name', 'Timezone', 'First month (optional)']) {
      const field = (await page.getByLabel(label, { exact: true }).boundingBox())!;
      const [left, right] = [field.x - outer.x, outer.x + outer.width - (field.x + field.width)];
      expect.soft(left, `${label} @ ${viewport.width}: left gap`).toBeGreaterThan(0);
      expect.soft(right, `${label} @ ${viewport.width}: right gap, left is ${left}`).toBeGreaterThanOrEqual(left - 0.5);
    }
  }
  await page.setViewportSize(DESKTOP);
}

const cells = (page: Page) => async (): Promise<Map<string, string[]>> => {
  const table = page.getByRole('table', { name: 'Trial balance' });
  await expect(table).toBeVisible();
  const rows = await table.locator('tbody tr').all();
  const out = new Map<string, string[]>();
  for (const row of rows) {
    const [account, , ...amounts] = (await row.locator('td').allInnerTexts()).map((t) => t.trim());
    out.set(account!, amounts);
  }
  return out;
};
/** "1,234.50" (with a true minus sign) as minor units. */
const minor = (text: string): bigint => BigInt(text.replace('−', '-').replace(/[,.]/g, ''));

test('two months closed in order, and each keeps its own figures', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await loginAs(page, { email: 's10-close@e2e.test', sub: 'sub-s10-close' });

  // ── Create company ──
  await expect(page.getByRole('heading', { name: 'Create your company' })).toBeVisible();
  await expectFieldsInsideCard(page);
  await shoot(page, 'create-company', page.getByRole('button', { name: 'Create company' }));
  const name = 'Month End Co';
  await page.getByLabel('Company name').fill(name);
  await page.getByLabel('Timezone').selectOption(ZONE);
  await page.getByLabel('First month (optional)').fill('2999-01');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expectFieldRefusal(page, 'First month (optional)', /the first month 2999-01 has not started/);
  await page.getByLabel('First month (optional)').fill('');
  await page.getByRole('button', { name: 'Create company' }).click();
  const id = await createCompany(page, name);

  // ── Settings: the first month two months back, by the server's count ──
  const current = (await monthsOf(page, id)).activePeriodId;
  const first = monthsBefore(current, 2);
  await openWorkspace(page, 'Settings');
  const panel = page.getByRole('heading', { name: 'Accounting periods' });
  await page.getByLabel('First month', { exact: true }).fill('2999-01');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expectFieldRefusal(page, 'First month', /the first month 2999-01 has not started/);
  await page.getByLabel('First month', { exact: true }).fill(first);
  // The fiscal year starts with the first month, so that all three months fall in one quarter.
  await page.getByLabel('Fiscal year starts in').selectOption({ label: MONTH_NAMES[Number(first.slice(5)) - 1]! });
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Settings saved.' })).toBeVisible();
  // The month on screen is still one of the company's, so it stays; it is no longer the one to work on.
  await expect(monthButton(page)).toHaveAccessibleName(`Accounting month: ${current} · Upcoming`);
  await shoot(page, 'settings-editable', panel);
  const { periods } = await monthsOf(page, id);
  expect(periods).toHaveLength(3);
  const [one, two, three] = periods as [Month, Month, Month];
  const [m1, m2, m3] = [one.periodId, two.periodId, three.periodId];

  // ── Transactions of two months ──
  const post = poster(page, id);
  const event = sender(post, id);
  await registerSui(post);
  await event('open', `${m1}-05`, 'OPENING_LOT', 'OPENING_BALANCE', 100, { openingCostMinor: '10000', counterparty: null, ownershipChange: false });
  const receipt1 = await event('r1', `${m1}-10`, 'DIGITAL_ASSET_RECEIPT', 'RECEIVABLE_SETTLEMENT', 10);
  const duplicate = await event('r1-again', `${m1}-10`, 'DIGITAL_ASSET_RECEIPT', 'RECEIVABLE_SETTLEMENT', 10);
  const receipt2 = await event('r2', `${m2}-10`, 'DIGITAL_ASSET_RECEIPT', 'RECEIVABLE_SETTLEMENT', 7);
  const payment2 = await event('p2', `${m2}-12`, 'DIGITAL_ASSET_PAYMENT', 'VENDOR_PAYMENT', 2);
  const types = new Map<string, [string, string]>([
    [receipt1, ['DIGITAL_ASSET_RECEIPT', 'RECEIVABLE_SETTLEMENT']], [receipt2, ['DIGITAL_ASSET_RECEIPT', 'RECEIVABLE_SETTLEMENT']],
    [payment2, ['DIGITAL_ASSET_PAYMENT', 'VENDOR_PAYMENT']],
  ]);
  // Each month ends with a price below what some of its units are carried at, so that each has a write-down of its own.
  const endPrice = { [m1]: 105, [m2]: 104 }; // cents
  for (const [asOf, price] of [[`${m1}-10`, '1.11'], [one.endDate, cents(endPrice[m1]!)], [`${m2}-10`, '2.00'], [`${m2}-12`, '3.00'], [two.endDate, cents(endPrice[m2]!)]] as const) {
    await sendPrice(post, asOf, price);
  }
  // [units, cents a unit is carried at] before each month's revaluation. The payment of month two takes the oldest units.
  const receiptAfterMonthOne = Math.min(111, endPrice[m1]!);
  const revaluation = {
    [m1]: writeDown([[100, 100], [10, 111]], endPrice[m1]!),
    [m2]: writeDown([[100 - 2, 100], [10, receiptAfterMonthOne], [7, 200]], endPrice[m2]!),
  };
  await page.reload();

  // ── Month two before month one is closed: refused on screen ──
  await chooseMonth(page, m2);
  await openWorkspace(page, 'Close');
  const lockButton = page.getByRole('button', { name: 'Lock the period' });
  await expect(lockButton).toBeDisabled();
  await expect(lockButton).toHaveAccessibleDescription(`Close ${m1} first`);
  await expect(page.getByRole('note').filter({ hasText: `Close ${m1} first` })).toBeVisible();
  await shoot(page, 'close-future', lockButton);
  // Its events can be classified and reviewed already; nothing is posted, so there is nothing to anchor.
  let steps = await toReview(page);
  await approveAll(steps, types, 2);
  await expect(steps.getByText(`Nothing to review in ${m2}.`)).toBeVisible();
  await steps.getByRole('button', { name: 'Go to journal →' }).click();
  await expect(steps.getByText(`Nothing is posted in ${m2} yet.`)).toBeVisible();
  await expect(steps.getByRole('button', { name: /Run rules/ })).toBeDisabled();
  await expect(steps.getByRole('button', { name: /Snapshot & anchor/ })).toHaveCount(0);
  // A future month without transactions ends at Classify.
  await chooseMonth(page, m3);
  steps = await toClassify(page);
  await expect(steps.getByText(`No transactions in ${m3}.`)).toBeVisible();

  // ── Month one, with a duplicate that is dismissed rather than booked ──
  await chooseMonth(page, m1);
  await openWorkspace(page, 'Exceptions');
  const exceptions = page.locator('.exceptions-layout');
  await exceptions.locator('.exceptions-list-pane button').filter({ hasText: duplicate }).click();
  await exceptions.getByRole('button', { name: 'Dismiss…' }).click();
  await exceptions.getByRole('combobox').selectOption('DUPLICATE_CONFIRMED');
  await exceptions.getByRole('button', { name: 'Dismiss this exception' }).click();
  await expect(page.getByText('1 blocking close')).toBeVisible(); // the real receipt still waits

  steps = await toReview(page);
  await approveAll(steps, types, 1);
  await steps.getByRole('button', { name: 'Post the journal →' }).click();
  await steps.getByRole('button', { name: 'Run rules → post journal' }).click();
  await expect(steps.getByText('Posted 2 · skipped 0')).toBeVisible();
  await post('/revaluation/run', { periodId: m1 });
  await reconcile(page);
  await openWorkspace(page, 'Close');
  await expect(lockButton).toBeEnabled();
  await shoot(page, 'close-active', lockButton);
  await lockButton.click();
  await expect(page.getByRole('status').filter({ hasText: `${m1} is locked.` })).toBeVisible();
  await page.getByRole('button', { name: `Go to ${m2}` }).first().click();
  await expect(monthButton(page)).toHaveAccessibleName(`Accounting month: ${m2} · Active`);

  // ── Month two ──
  steps = await toReview(page);
  await steps.getByRole('button', { name: 'Post the journal →' }).click();
  await steps.getByRole('button', { name: 'Run rules → post journal' }).click();
  await expect(steps.getByText('Posted 2 · skipped 0')).toBeVisible();
  await post('/revaluation/run', { periodId: m2 });
  await reconcile(page);
  await openWorkspace(page, 'Close');
  await lockButton.click();
  await expect(page.getByRole('status').filter({ hasText: `${m2} is locked.` })).toBeVisible();
  await page.getByRole('button', { name: `Go to ${m3}` }).first().click();
  await expect(monthButton(page)).toHaveAccessibleName(`Accounting month: ${m3} · Active`);

  // ── Each month's own figures; month two is looked at first, then back to month one ──
  await page.reload();
  const trialBalance = cells(page);
  const seen: Record<string, Map<string, string[]>> = {};
  // Looking at closed months, up to the anchor step, writes nothing through the Ingest step.
  const ingests: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/ingest')) ingests.push(r.url()); });
  for (const [periodId, expected] of [
    [m2, { movement: '5.000000000', assets: ['110.50', '14.00', '8.82', '115.68'] }],
    [m1, { movement: '10.000000000', assets: ['100.00', '11.10', '0.60', '110.50'] }],
  ] as const) {
    await chooseMonth(page, periodId);
    const journal = ((await (await page.request.get(`${API_URL}/entities/${encodeURIComponent(id)}/journal?periodId=${periodId}`)).json()) as
      { journal: Array<{ je: { lines: Array<{ side: string; amountMinor: string }> } }> }).journal;
    const lines = journal.flatMap((j) => j.je.lines);

    await openWorkspace(page, 'Close');
    await expect(page.locator('.status-chip')).toHaveText('Locked');
    await expect(page.getByRole('button', { name: 'Period locked' })).toBeDisabled();
    await expect(page.getByRole('note').filter({ hasText: `${periodId} is locked` })).toBeVisible();
    const { prior, current: value, loss } = revaluation[periodId]!;
    const valued = page.getByRole('region', { name: 'Period-end revaluation' }).locator('tbody tr');
    await expect(valued, `${periodId}: one coin was held`).toHaveCount(1);
    await expect(valued.locator('td').nth(1)).toHaveText('SUI');
    await expect(valued.locator('td.num')).toHaveText([prior, value, new RegExp(`^[-−]${loss.replace('.', '\\.')}$`)]);
    if (periodId === m1) await shoot(page, 'close-locked', page.getByRole('button', { name: 'Period locked' }));

    // Journal, reached the way a person anchoring a locked month goes: through the flow to the last step, no write.
    steps = await toClassifyLocked(page, periodId);
    await steps.getByRole('button', { name: 'Go to review →' }).click();
    await expect(steps.getByText(`Nothing to review in ${periodId}.`)).toBeVisible();
    await steps.getByRole('button', { name: 'Go to journal →' }).click();
    const table = steps.getByRole('table');
    await expect(table.locator('tbody tr')).toHaveCount(lines.length);
    const amounts = (await table.locator('tbody tr td:nth-child(4)').allInnerTexts()).map((t) => t.trim()).sort();
    expect(amounts).toEqual(lines.map((l) => l.amountMinor).sort());
    if (periodId === m1) {
      expect(amounts).toEqual(['10000', '10000', '1110', '1110', '60', '60']); // opening, receipt, write-down
      await shoot(page, 'journal', table);
    }
    await steps.getByRole('button', { name: 'Snapshot & anchor →' }).click();
    await expect(steps.getByRole('heading', { name: 'Snapshot & Anchor' })).toBeVisible();

    await openWorkspace(page, 'Reconciliation');
    const row = page.locator('table.recon-table > tbody > tr');
    await expect(row).toHaveCount(1);
    // A lot held from before the books began is an opening balance, not a movement of its month.
    await expect(row.locator('td[data-label="+ Movements"]')).toHaveText(expected.movement);
    await expect(row.locator('td[data-label="Statement"]')).toHaveText('No statement');
    if (periodId === m1) {
      await expectTableFits(page);
      await shoot(page, 'reconciliation', row);
    }

    await openWorkspace(page, 'Reports');
    seen[periodId] = await trialBalance();
    expect(seen[periodId]!.get('DigitalAssets')).toEqual(expected.assets);
    if (periodId === m1) await shoot(page, 'reports-month', page.getByRole('table', { name: 'Trial balance' }));

    await openWorkspace(page, 'Export');
    await expect(page.locator('.export-period-id')).toHaveText(periodId);
    await page.getByRole('button', { name: 'Preview export' }).click();
    const summary = page.getByTestId('self-verify-summary');
    await expect(summary).toContainText(`${journal.length} JE · ${lines.length} legs`);
    const debits = lines.filter((l) => l.side === 'DEBIT').reduce((s, l) => s + BigInt(l.amountMinor), 0n);
    const shown = /Debits = Credits ✓ \(([^=]+) = ([^)]+)\)/.exec(await summary.innerText());
    expect(shown, 'the export states its totals').not.toBeNull();
    expect([minor(shown![1]!.trim()), minor(shown![2]!.trim())]).toEqual([debits, debits]);
    if (periodId === m1) await shoot(page, 'export', summary);
  }

  expect(ingests, 'no ingest on the way to either anchor step').toEqual([]);

  // ── The quarter is its two months (the third has nothing) ──
  await openWorkspace(page, 'Reports');
  await page.getByRole('radio', { name: 'Quarter' }).check();
  await expect(page.getByText(`Covers ${m1} to ${m3}`)).toBeVisible();
  await expect(page.getByRole('note').filter({ hasText: 'Includes months that are not locked' })).toBeVisible();
  const quarter = await trialBalance();
  const accounts = new Set([...seen[m1]!.keys(), ...seen[m2]!.keys()]);
  expect([...quarter.keys()].sort()).toEqual([...accounts].sort());
  for (const account of accounts) {
    const [a, b, q] = [seen[m1]!.get(account), seen[m2]!.get(account)!, quarter.get(account)!];
    const [opening, debit, credit, closing] = q.map(minor);
    expect(opening, `${account} opening`).toBe(a ? minor(a[0]!) : minor(b[0]!));
    expect(debit, `${account} debit`).toBe((a ? minor(a[1]!) : 0n) + minor(b[1]!));
    expect(credit, `${account} credit`).toBe((a ? minor(a[2]!) : 0n) + minor(b[2]!));
    expect(closing, `${account} closing`).toBe(minor(b[3]!));
  }
  await shoot(page, 'reports-quarter', page.getByRole('table', { name: 'Trial balance' }));
  await page.getByRole('radio', { name: 'Year' }).check();
  await expect(page.getByText(`Covers ${m1} to ${m3}`)).toBeVisible();
  expect(await trialBalance()).toEqual(quarter);
  await shoot(page, 'reports-year', page.getByRole('table', { name: 'Trial balance' }));

  // ── Settings are fixed now; the long timezone stays inside its card ──
  await openWorkspace(page, 'Settings');
  await expect(page.getByText('These settings are fixed once anything is posted, revalued or locked.')).toBeVisible();
  const zone = page.locator('.st-kv dd').filter({ hasText: ZONE });
  await page.setViewportSize(SHOT_WIDTHS[0]);
  const card = page.locator('.st-panel').filter({ has: panel });
  const [outer, inner] = [(await card.boundingBox())!, (await zone.boundingBox())!];
  expect(inner.x + inner.width, 'the timezone stays inside its card at 375').toBeLessThanOrEqual(outer.x + outer.width + 1);
  expect(await zone.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await shoot(page, 'settings-read-only', zone);
});

test('a company created with a first month opens on it, and a later change of standard leaves no combined figures', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await loginAs(page, { email: 's10-first-month@e2e.test', sub: 'sub-s10-first-month' });
  const name = 'Late Starter Co';
  const zone = 'Pacific/Auckland';
  await page.getByLabel('Company name').fill(name);
  await page.getByLabel('Timezone').selectOption(zone);
  const firstMonth = page.getByLabel('First month (optional)');
  await firstMonth.fill('2999-01');
  await page.getByRole('button', { name: 'Create company' }).click();
  // Which month it is now is the server's to say, in the company's own timezone.
  const refusal = page.locator('.st-field').filter({ has: firstMonth }).locator('.st-error');
  await expect(refusal).toHaveText(new RegExp(`it is \\d{4}-\\d{2} in ${zone}`));
  const current = /it is (\d{4}-\d{2}) in/.exec(await refusal.innerText())![1]!;
  const [first, middle] = [monthsBefore(current, 2), monthsBefore(current, 1)];
  await firstMonth.fill(first);
  await page.getByRole('button', { name: 'Create company' }).click();
  const id = await createCompany(page, name);

  await expect(monthButton(page)).toHaveAccessibleName(`Accounting month: ${first} · Active`);
  await monthButton(page).click();
  const options = page.getByRole('listbox', { name: 'Accounting month' }).getByRole('option');
  await expect(options).toHaveText([new RegExp(`${current}.*Upcoming`), new RegExp(`${middle}.*Upcoming`), new RegExp(`${first}.*Active`)]);
  await page.keyboard.press('Escape');
  await openWorkspace(page, 'Settings');
  await expect(page.getByRole('heading', { name: 'Accounting periods' })).toBeVisible();
  await expect(page.getByLabel('Timezone')).toHaveValue(zone);
  await expect(page.getByLabel('First month', { exact: true })).toHaveValue(first);
  // The fiscal year starts with the first month, so that all three months fall in one quarter.
  await page.getByLabel('Fiscal year starts in').selectOption({ label: MONTH_NAMES[Number(first.slice(5)) - 1]! });
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Settings saved.' })).toBeVisible();

  // ── The first month closed under IFRS, with nothing written down that a new standard would have to take over ──
  const post = poster(page, id);
  await registerSui(post);
  const receipt = await sender(post, id)('r1', `${first}-10`, 'DIGITAL_ASSET_RECEIPT', 'RECEIVABLE_SETTLEMENT', 10, { eventTime: `${first}-10T00:00:00Z` });
  const { endDate } = (await monthsOf(page, id)).periods[0]!;
  await sendPrice(post, `${first}-10`, '1.00');
  await sendPrice(post, endDate, '2.00');
  await page.reload();
  const steps = await toReview(page);
  await approveAll(steps, new Map([[receipt, ['DIGITAL_ASSET_RECEIPT', 'RECEIVABLE_SETTLEMENT']]]), 1);
  await steps.getByRole('button', { name: 'Post the journal →' }).click();
  await steps.getByRole('button', { name: 'Run rules → post journal' }).click();
  await expect(steps.getByText('Posted 1 · skipped 0')).toBeVisible();
  await post('/revaluation/run', { periodId: first });
  await reconcile(page);
  await openWorkspace(page, 'Close');
  await page.getByRole('button', { name: 'Lock the period' }).click();
  await expect(page.getByRole('status').filter({ hasText: `${first} is locked.` })).toBeVisible();

  // ── A change of standard from the active month on: no combined roll-forward over the two ──
  await chooseMonth(page, middle);
  await openWorkspace(page, 'Policy');
  await page.getByLabel('accounting standard').selectOption('US_GAAP');
  await page.getByLabel('policy change reason').fill('Adopting US GAAP from this month');
  await page.getByRole('button', { name: 'Apply policy changes' }).click();
  await expect(page.locator('.policy-history-row').first()).toBeVisible();
  // A policy change does not drop the reports already read: within their 2 s freshness they would be shown again as they
  // were. A person is not that quick; this test is, so it starts over.
  await page.reload();
  await openWorkspace(page, 'Reports');
  await page.getByRole('radio', { name: 'Quarter' }).check();
  const mixed = page.getByRole('status').filter({ hasText: 'No combined figures for' });
  await expect(mixed).toBeVisible();
  await expect(mixed).toContainText('The accounting treatment changed within this range. View a single month instead.');
  await shoot(page, 'reports-mixed', mixed);
});
