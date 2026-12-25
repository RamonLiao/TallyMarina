/**
 * RWD — every screen at phone, tablet, small-desktop and desktop width.
 *
 * WHY: on a phone an overflowing row makes the whole page scroll sideways and pushes controls out of reach; jsdom
 * computes no CSS, so this can only be proved in a real browser. Each screen is put into its real state once (real API
 * process, fake chain, as in S7/S8) and then measured at every width:
 *   1. the page itself never scrolls sideways;
 *   2. nothing that is drawn inside a card sticks out of it (unless it sits in its own sideways scroller).
 *
 * One event's coinType is a full 66-character address: that is what used to break the Classify step (it is shown short now).
 *
 * Screenshots are opt-in: RWD_SHOTS_DIR=<dir> [RWD_PHASE=before|after] writes <phase>-<screen>-<width>.png.
 */
import { join } from 'node:path';
import type { Browser, Locator, Page } from '@playwright/test';
import { API_URL, DEMO_MEMBER, expect, googleWalletAddress, loginAs, prepare, test } from './fixtures/auth';
import { chooseMonth, monthsOf, openBooks, type Month } from './helpers';

const WEB_URL = 'http://localhost:5173';
const SHOTS_DIR = process.env['RWD_SHOTS_DIR'];
const PHASE = process.env['RWD_PHASE'] ?? 'after';
const VIEWPORTS = [
  { width: 375, height: 812 }, { width: 768, height: 1024 }, { width: 1024, height: 768 }, { width: 1440, height: 900 },
] as const;
const DESKTOP = VIEWPORTS[3];
const SUI = `0x${'0'.repeat(63)}2::sui::SUI`;
const LONG_COIN = `0x${'ab'.repeat(32)}::mod::COIN`;
const UNREGISTERED_COIN = `0x${'cd'.repeat(32)}::mystery_module::UNREGISTERED`;

test.describe.configure({ timeout: 300_000 });

/** Boxes that hold content visually: whatever is inside must stay inside. */
const CARDS = '.card, .light-card, .ob-card, .ar-panel, .landing-tile, .landing-journal, .landing-pipeline__node, .austere, .lock-panel, .period-ribbon, .reopen-dialog, .topbar-inner, .nav-drawer, .approvals-pop, .reports-meta, main';

async function measure(page: Page): Promise<{ pageOverflow: number; sticksOut: string[] }> {
  return page.evaluate((cards) => {
    const doc = document.documentElement;
    const sticksOut = new Set<string>();
    /** Something between the element and its card already cuts or scrolls it, or it is hidden from sight on purpose. */
    const contained = (el: Element, card: Element) => {
      for (let p: Element | null = el; p && p !== card; p = p.parentElement) {
        const s = getComputedStyle(p);
        if (s.overflowX !== 'visible' || s.clipPath !== 'none' || s.clip !== 'auto' || s.visibility === 'hidden') return true;
      }
      return getComputedStyle(card).overflowX === 'auto';
    };
    for (const card of document.querySelectorAll(cards)) {
      const c = card.getBoundingClientRect();
      if (c.width === 0) continue;
      const s = getComputedStyle(card);
      // <main> draws no border: its content column is the limit. A card's limit is its edge.
      const [left, right] = card.tagName === 'MAIN' ? [c.left + parseFloat(s.paddingLeft), c.right - parseFloat(s.paddingRight)] : [c.left, c.right];
      const report = (el: Element, b: DOMRect) => {
        if (b.width <= 1 || b.height <= 1 || (b.right <= right + 1 && b.left >= left - 1) || contained(el, card)) return;
        if (el.closest('.approvals-pop, .nav-drawer') !== card.closest('.approvals-pop, .nav-drawer')) return; // floats above on purpose
        sticksOut.add(`${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 30)}" ${Math.round(b.left)}..${Math.round(b.right)} vs ${card.className || 'main'} ${Math.round(left)}..${Math.round(right)}`);
      };
      for (const el of card.querySelectorAll('button, input, select, textarea')) report(el, el.getBoundingClientRect());
      // The text itself, not its box: an unbreakable word leaves the box without widening it.
      const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!(n.textContent ?? '').trim() || n.parentElement!.closest('option, style, script')) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        report(n.parentElement!, range.getBoundingClientRect());
      }
    }
    return { pageOverflow: doc.scrollWidth - doc.clientWidth, sticksOut: [...sticksOut].slice(0, 6) };
  }, CARDS);
}

/** Measures (and photographs, when asked to) the current screen at every width, then returns to desktop. */
async function check(page: Page, screen: string, widths: ReadonlyArray<{ width: number; height: number }> = VIEWPORTS): Promise<void> {
  for (const viewport of widths) {
    await page.setViewportSize(viewport);
    await page.evaluate(async () => {
      await new Promise<void>((r) => { requestAnimationFrame(() => requestAnimationFrame(() => r())); });
      // Entry animations and the confidence bars' width transition must be over; endless ones (spinners) never are.
      await Promise.all(document.getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        // Nor does one inside something not drawn (the folded step flow): its `finished` may never resolve.
        .filter((a) => (a.effect as KeyframeEffect).target?.checkVisibility() !== false)
        .map((a) => a.finished.catch(() => undefined)));
    });
    if (SHOTS_DIR) await page.screenshot({ path: join(SHOTS_DIR, `${PHASE}-${screen}-${viewport.width}.png`), fullPage: true });
    const m = await measure(page);
    expect.soft(m.pageOverflow, `${screen} @ ${viewport.width}: the page scrolls sideways by`).toBeLessThanOrEqual(0);
    expect.soft(m.sticksOut, `${screen} @ ${viewport.width}: content sticks out of its card`).toEqual([]);
  }
  await page.setViewportSize(DESKTOP);
}

const openWorkspace = async (page: Page, label: string) => {
  const b = page.getByRole('navigation', { name: 'Workspaces' }).getByRole('button', { name: label, exact: true });
  await b.click();
  await expect(b).toHaveAttribute('aria-current', 'page');
};

async function createCompany(page: Page, name: string): Promise<string> {
  await page.getByLabel('Company name').fill(name);
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page.getByLabel('Company').locator('option:checked')).toHaveText(name);
  const { entities } = (await (await page.request.get(`${API_URL}/entities`)).json()) as { entities: Array<{ id: string; displayName: string }> };
  return entities.find((x) => x.displayName === name)!.id;
}

const poster = (page: Page, id: string) => async (path: string, data: unknown) => {
  const r = await page.request.post(`${API_URL}/entities/${encodeURIComponent(id)}${path}`, { data });
  expect(r.status(), `${path}: ${await r.text()}`).toBeLessThan(300);
};

const eventOf = (entityId: string, o: Record<string, unknown>) => ({ event: {
  schemaVersion: 'v1', eventGroupId: null, entityId, bookId: 'main', wallet: '0xacmeTreasury', coinType: SUI, assetDecimals: 9,
  considerationAsset: null, considerationQtyMinor: null, considerationDecimals: null, eventIndex: 0, ...o,
} });
const opening = (month: Month) => ({ eventId: 'evt-open', rawPayloadHash: 'h-open', txDigest: 'D-open', eventType: 'OPENING_LOT', counterparty: null,
  quantityMinor: '1000000000000', eventTime: `${month.periodId}-01T09:00:00Z`, economicPurpose: 'OPENING_BALANCE', ownershipChange: false, openingCostMinor: '1000000' });
const receipt = (month: Month) => ({ eventId: 'evt-receipt', rawPayloadHash: 'h-rcpt', txDigest: 'D-rcpt', eventType: 'DIGITAL_ASSET_RECEIPT', counterparty: '0xcustomerA',
  quantityMinor: '5000000000', eventTime: `${month.periodId}-02T09:00:00Z`, economicPurpose: 'RECEIVABLE_SETTLEMENT', ownershipChange: true });
/** Books for last month, which is over and so can be locked. */
const lastMonth = async (page: Page, id: string): Promise<Month> => (await openBooks(page, id, 1))[0]!;

const flow = (page: Page) => page.locator('details.close-steps-secondary');
/** Close -> the step flow -> Ingest: ends on the Classify step. A locked month takes no ingest: it has its own way on. */
async function openClassify(page: Page, way: 'Ingest fixture' | 'Go to classification →' = 'Ingest fixture'): Promise<Locator> {
  await page.reload();
  await openWorkspace(page, 'Close');
  const steps = flow(page);
  await steps.locator('summary').click();
  await steps.getByRole('button', { name: way }).click();
  await expect(steps.getByRole('heading', { name: 'Classify' })).toBeVisible();
  await expect(steps.getByRole('button', { name: /Go to review/ })).toBeVisible();
  return steps;
}

test.beforeEach(({ page }) => page.setDefaultTimeout(15_000));

test('RWD: signed-out pages', async ({ page }) => {
  await prepare(page);
  await page.goto('/');
  await expect(page.locator('.landing-hero')).toBeVisible();
  await check(page, 'landing');
  await page.goto('/login');
  await expect(page.getByRole('button', { name: 'Sign in with Google' })).toBeVisible();
  await check(page, 'login');
  await page.goto('/auth/callback');
  await expect(page.getByText('Signing you in…')).toBeVisible();
  await check(page, 'auth-callback');
});

test('RWD: a brand-new company', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await loginAs(page, { email: 'a.rather.long.controller.name@treasury-operations.e2e.test', sub: 'sub-rwd-empty' });
  await expect(page.getByRole('heading', { name: 'Create your company' })).toBeVisible();
  await check(page, 'create-company');
  const company = await createCompany(page, 'International Digital Asset Treasury Holdings');
  const month = (await monthsOf(page, company)).activePeriodId;

  const main = page.getByRole('main');
  await expect(main.getByText(`No revaluable positions in ${month}.`)).toBeVisible();
  await check(page, 'empty-close');
  await flow(page).locator('summary').click();
  await expect(flow(page).getByRole('button', { name: 'Ingest fixture' })).toBeVisible();
  await check(page, 'step-ingest');
  const empties: Array<[string, Locator]> = [
    ['Exceptions', main.getByRole('heading', { name: /Clear seas/ })],
    ['Reconciliation', main.getByRole('heading', { name: `Nothing to reconcile in ${month}` })],
    ['Audit', main.getByRole('heading', { name: `No transactions in ${month}` })],
    ['Reports', main.getByText('No data for this period.')],
    ['Export', main.getByRole('heading', { name: 'Nothing to export' })],
    ['Onboarding', main.getByText('No assets registered yet.', { exact: false })],
    ['Settings', main.getByRole('heading', { name: 'Signing credentials' })],
  ];
  for (const [label, ready] of empties) {
    await openWorkspace(page, label);
    await expect(ready).toBeVisible();
    await check(page, `empty-${label.toLowerCase()}`);
  }

  // The drawer exists up to 768px only.
  await page.setViewportSize(VIEWPORTS[0]);
  await page.getByRole('button', { name: 'Open workspaces menu' }).click();
  await expect(page.locator('#nav-drawer')).toBeVisible();
  await check(page, 'nav-drawer', VIEWPORTS.slice(0, 2));
});

test('RWD: an open period with books', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await loginAs(page, { email: 'rwd-open@e2e.test', sub: 'sub-rwd-open' });
  const id = await createCompany(page, 'Open Books Co');
  const month = await lastMonth(page, id);
  const day = `${month.periodId}-02`;
  const post = poster(page, id);
  await post('/assets', { coinType: '0x2::sui::SUI', decimals: 9, symbol: 'SUI', reason: 'e2e manual registration' });
  await post('/assets', { coinType: LONG_COIN, decimals: 6, symbol: 'COIN', reason: 'e2e manual registration' });
  await post('/events', eventOf(id, opening(month)));
  await post('/events', eventOf(id, receipt(month)));
  await post('/events', eventOf(id, { ...receipt(month), eventId: 'evt-long-coin', rawPayloadHash: 'h-long', txDigest: 'D-long', coinType: LONG_COIN, assetDecimals: 6 }));

  const steps = await openClassify(page);
  // Shown short; the whole type is still in the step, for a screen reader and Copy.
  await expect(steps.getByText(`0x${'ab'.repeat(2)}…abab::mod::COIN`)).toBeVisible();
  await expect(steps.getByText(LONG_COIN)).toHaveClass('sr-only');
  await check(page, 'step-classify');

  await steps.getByRole('button', { name: /Go to review/ }).click();
  await expect(steps.getByRole('heading', { name: 'Review' })).toBeVisible();
  await check(page, 'step-review');

  // The copilot's answer is a stub: the model is not part of this test, the width of its answer is.
  await page.route(/\/copilot/, (route) => (route.request().method() === 'POST' ? route.fulfill({
    status: 200, headers: { 'access-control-allow-origin': WEB_URL, 'access-control-allow-credentials': 'true' }, contentType: 'application/json',
    body: JSON.stringify({ advice: {
      explanation: 'A customer settled an open receivable in a token the policy does not price automatically.',
      redFlags: [`The counterparty 0x${'12'.repeat(32)} has not been seen before.`],
      suggestedEntry: { lines: [
        { account: 'DigitalAssets', side: 'DEBIT', amountMinor: '5000000000' }, { account: 'AccountsReceivable', side: 'CREDIT', amountMinor: '5000000000' },
      ] },
      citations: [`tx:${LONG_COIN}`],
    } }),
  }) : route.fallback()));
  await steps.getByRole('button', { name: 'Ask copilot' }).click();
  await expect(steps.getByText('Red Flags')).toBeVisible();
  await check(page, 'step-review-copilot');

  // A person decides every event in the queue.
  await openWorkspace(page, 'Exceptions');
  const layout = page.locator('.exceptions-layout');
  await expect(layout).toBeVisible();
  await check(page, 'exceptions');
  await layout.locator('.exceptions-list-pane button').first().click();
  // An item still in review cannot be resolved, only deferred or dismissed.
  await layout.getByRole('button', { name: 'Dismiss…' }).click();
  await layout.getByRole('combobox').selectOption('OTHER');
  await check(page, 'exceptions-detail');

  await openWorkspace(page, 'Close');
  await openClassify(page);
  await steps.getByRole('button', { name: /Go to review/ }).click();
  for (let left = 2; left > 0; left -= 1) {
    const eventId = (await steps.locator('p.mono').first().innerText()).trim();
    await steps.getByLabel('Final event type').fill('DIGITAL_ASSET_RECEIPT');
    await steps.getByLabel('Final purpose').fill('RECEIVABLE_SETTLEMENT');
    await steps.getByRole('button', { name: 'Approve' }).click();
    await expect(steps.locator('p.mono').filter({ hasText: eventId })).toHaveCount(0);
  }
  await expect(steps.getByRole('button', { name: /Post the journal/ })).toBeVisible();
  await check(page, 'step-review-clear');

  await post('/prices', { coinType: '0x2::sui::SUI', asOf: day, price: '1.20' });
  await post('/prices', { coinType: LONG_COIN, asOf: day, price: '3.10' });
  await post('/prices', { coinType: '0x2::sui::SUI', asOf: month.endDate, price: '1.50' });
  await post('/run-rules', { periodId: month.periodId });
  await steps.getByRole('button', { name: /Post the journal/ }).click();
  await expect(steps.getByRole('heading', { name: 'Journal' })).toBeVisible();
  await page.reload();
  await openWorkspace(page, 'Close');

  // Close: blockers, the trial table with its lots open, the price form and its history.
  await expect(page.locator('.lights-grid')).toBeVisible();
  const toggles = page.getByRole('button', { name: /^toggle lots for/ });
  await expect(toggles.first()).toBeVisible();
  for (const t of await toggles.all()) await t.click();
  await check(page, 'close');

  await openClassify(page);
  await steps.getByRole('button', { name: /Go to review/ }).click();
  await steps.getByRole('button', { name: /Post the journal/ }).click();
  await expect(steps.getByRole('table')).toBeVisible();
  await check(page, 'step-journal');

  await openWorkspace(page, 'Reconciliation');
  await expect(page.locator('.recon-workspace tbody tr').first()).toBeVisible();
  await check(page, 'recon');
  await page.locator('.recon-workspace tbody tr').first().click();
  await expect(page.locator('.recon-eq')).toBeVisible();
  await check(page, 'recon-detail');

  await openWorkspace(page, 'Audit');
  await expect(page.getByTestId('event-row').first()).toBeVisible();
  await check(page, 'audit');
  await page.getByTestId('event-row').filter({ hasText: 'OPENING_LOT' }).getByRole('button').click();
  await expect(page.getByText('proof recomputed', { exact: false }).first()).toBeVisible();
  await check(page, 'audit-lineage');
  await page.locator('.exceptions-back-btn').click();
  // The first tick already hides the list, so today a person cannot reach the second one: click it from script.
  await page.getByLabel(/^Compare /).first().click();
  await page.locator('input[aria-label^="Compare "]').nth(1).dispatchEvent('click');
  await expect(page.getByText(/^Comparing 2/)).toBeVisible();
  await check(page, 'audit-compare');

  await openWorkspace(page, 'Reports');
  await expect(page.getByRole('table', { name: 'Trial balance' })).toBeVisible();
  await check(page, 'reports');

  await openWorkspace(page, 'Policy');
  await expect(page.getByText('Live COA mapping', { exact: false })).toBeVisible();
  await page.getByLabel(/^account for DIGITAL_ASSET_RECEIPT/).first().fill('CustodialDigitalAssetsHeldForTreasury');
  await page.getByRole('button', { name: 'Recompute preview' }).click();
  await expect(page.locator('.policy-diff')).toBeVisible();
  await check(page, 'policy');
  await page.getByLabel('staking income policy').selectOption({ index: 0 });
  await page.getByLabel('policy change reason').fill('Reviewed with the auditors');
  await page.getByRole('button', { name: 'Apply policy changes' }).click();
  await page.locator('.policy-history-row summary').first().click();
  await check(page, 'policy-history');

  await openWorkspace(page, 'Export');
  await page.getByRole('button', { name: 'Preview export' }).click();
  await expect(page.locator('.export-status-card').first()).toBeVisible();
  await check(page, 'export');

  await openWorkspace(page, 'Onboarding');
  await expect(page.locator('.ar-table')).toBeVisible();
  await page.getByLabel('Coin type', { exact: true }).fill(UNREGISTERED_COIN);
  await page.getByRole('button', { name: 'Probe' }).click();
  await expect(page.locator('.ar-manual')).toBeVisible();
  await check(page, 'onboarding-manual');
});

test('RWD: the demo company (onboarding sources)', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await loginAs(page, DEMO_MEMBER);
  await openWorkspace(page, 'Onboarding');
  await expect(page.locator('.ob-table')).toBeVisible();
  const verify = page.getByRole('button', { name: 'Verify ownership' }).first();
  if (await verify.isVisible()) await verify.click(); // the connected wallet is not this source: the inline error shows
  await check(page, 'onboarding');
});

/** Answers one API call from the test. Used only for screens whose data this API process cannot produce (no model, no coin metadata). */
const stub = (page: Page, path: RegExp, method: 'GET' | 'POST', body: unknown, status = 200) => page.route(path, (route) => (
  route.request().method() === method && route.request().url().startsWith(API_URL)
    ? route.fulfill({
      status, contentType: 'application/json', body: JSON.stringify(body),
      headers: { 'access-control-allow-origin': WEB_URL, 'access-control-allow-credentials': 'true' },
    })
    : route.fallback()));

test('RWD: states only a stubbed answer can produce', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await loginAs(page, { email: 'rwd-stub@e2e.test', sub: 'sub-rwd-stub' });
  const id = await createCompany(page, 'First Company');
  const month = await lastMonth(page, id);
  const post = poster(page, id);
  await post('/assets', { coinType: LONG_COIN, decimals: 6, symbol: 'COIN', reason: 'e2e manual registration' });
  await post('/events', eventOf(id, { ...receipt(month), coinType: LONG_COIN, assetDecimals: 6 }));
  await openClassify(page);

  // An agent proposal on an exception.
  const { exceptions } = (await (await page.request.get(`${API_URL}/entities/${encodeURIComponent(id)}/exceptions?periodId=${month.periodId}`)).json()) as
    { exceptions: Array<{ exceptionId: string; eventId: string }> };
  await stub(page, /\/triage\/proposals/, 'GET', { proposals: [{
    id: 1, exceptionId: exceptions[0]!.exceptionId, eventId: exceptions[0]!.eventId, entityId: id, periodId: month.periodId, action: 'dismissed',
    reasonCode: 'DUPLICATE_CONFIRMED', reasonNote: `same transfer as ${LONG_COIN}`, rationale: `The transaction 0x${'34'.repeat(32)} was already recorded.`,
    confidence: 0.82, status: 'proposed', model: 'stub', createdAt: 0,
  }] });
  await page.reload();
  await openWorkspace(page, 'Exceptions');
  await page.locator('.exceptions-list-pane button').first().click();
  await expect(page.getByText('Agent proposal · not applied')).toBeVisible();
  await check(page, 'exceptions-proposal');

  // The roll-forward table (the demo policy is IFRS, where it does not apply) next to a trial balance.
  const meta = { accountingStandard: 'US_GAAP', policySetVersion: 'demo-ps-1', periodStatus: 'OPEN' };
  const amounts = { openingMinor: '1000000', debitMinor: '1550600', creditMinor: '0', closingMinor: '2550600' };
  await stub(page, /\/trial-balance/, 'GET', { rows: [{ account: 'DigitalAssets', accountClass: 'asset', ...amounts }, { account: 'OpeningBalanceEquity', accountClass: null, ...amounts, closingMinor: null }],
    tieOut: { balanced: false, failures: ['Σclosing is unknown: OpeningBalanceEquity has no account class'] }, drift: null, meta });
  await stub(page, /\/roll-forward/, 'GET', { notApplicable: false, reason: null, identitiesOk: true, drift: null, meta,
    rows: [{ coinType: LONG_COIN, openingFvMinor: '1000000', additionsMinor: '1550600', disposalsMinor: '0', gainsMinor: '0', lossesMinor: '850000', closingFvMinor: '1700600', identityOk: true }],
    tbTie: { digitalAssetsClosingMinor: '1700600', closingFvTotalMinor: '1700600', ok: true } });
  await openWorkspace(page, 'Reports');
  await expect(page.getByRole('table', { name: 'Roll-forward' })).toBeVisible();
  await check(page, 'reports-rollforward');

  // Coin metadata found on the chain: the object id is a full address.
  await stub(page, /\/assets$/, 'POST', { entityId: id, coinType: LONG_COIN, decimals: 6, symbol: 'COIN', displayName: 'Coin', source: 'chain',
    chainObjectId: `0x${'56'.repeat(32)}`, metadataCapState: 'CLAIMED', fetchedAt: '2026-06-30T00:00:00Z', decidedBy: null, reason: null, createdAt: '2026-06-30T00:00:00Z' }, 201);
  await openWorkspace(page, 'Onboarding');
  await page.getByLabel('Coin type', { exact: true }).fill(LONG_COIN);
  await page.getByRole('button', { name: 'Probe' }).click();
  await expect(page.getByTestId('ar-chain-hit')).toBeVisible();
  await check(page, 'onboarding-chain-hit');

  // A second company: nothing is picked until the person picks one.
  expect((await page.request.post(`${API_URL}/entities`, { data: { displayName: 'Second Company' } })).status()).toBe(201);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Select a company' })).toBeVisible();
  await check(page, 'select-company');
});

interface Person { page: Page; email: string; address: string }
async function signIn(page: Page, email: string, sub: string): Promise<Person> {
  await loginAs(page, { email, sub });
  return { page, email, address: googleWalletAddress(page) };
}
async function newPerson(browser: Browser, email: string, sub: string): Promise<Person> {
  const page = await (await browser.newContext({ baseURL: WEB_URL })).newPage();
  await page.setViewportSize(DESKTOP);
  await prepare(page);
  return signIn(page, email, sub);
}
const confirm = async (page: Page, label: string) => {
  await page.locator('.st-signconfirm').getByRole('button', { name: label }).click();
  await expect(page.locator('.st-signconfirm')).toHaveCount(0);
};

test('RWD: signers, proposals, anchoring, a locked period', async ({ page, browser }) => {
  await page.setViewportSize(DESKTOP);
  const a = await signIn(page, 'rwd-chain-a@e2e.test', 'sub-rwd-a');
  const id = await createCompany(page, 'Signers rwd');
  const post = poster(page, id);

  await openWorkspace(page, 'Settings');
  const panel = page.locator('#signers-panel');
  await panel.getByRole('button', { name: 'Enable on-chain anchoring' }).click();
  await expect(page.locator('.st-signconfirm')).toBeVisible();
  await check(page, 'settings-confirm-enable');
  await confirm(page, 'Sign and enable');
  await expect(panel.getByRole('table', { name: 'On-chain signers' })).toBeVisible();

  const bEmail = 'rwd.second.signer.with.a.long.name@treasury-operations.e2e.test';
  await page.getByLabel('Email', { exact: true }).fill(bEmail);
  await page.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Invitation recorded.' })).toBeVisible();
  await page.getByLabel('Address', { exact: true }).fill(`0x${'ab'.repeat(32)}`);
  await page.getByLabel('Label', { exact: true }).fill('Hot wallet');
  await page.getByRole('button', { name: 'Add address' }).click();
  await expect(page.getByRole('table', { name: 'Bookkeeping addresses' }).getByText('Hot wallet')).toBeVisible();
  await check(page, 'settings-invited');
  const b = await newPerson(browser, bEmail, 'sub-rwd-b');
  try {
    await page.reload();
    await openWorkspace(page, 'Settings');
    await panel.getByLabel('Credential').selectOption({ value: b.address });
    await panel.getByRole('button', { name: 'Propose adding' }).click();
    await confirm(page, 'Sign and propose');
    await expect(panel.getByRole('table', { name: 'On-chain signers' }).getByRole('row').filter({ hasText: bEmail })).toHaveCount(1);

    // A second person's agreement is needed now: this proposal stays open, with its confirm box showing on B's side.
    await panel.getByRole('button', { name: 'Change approvals needed' }).click();
    await panel.getByLabel(/Approvals to anchor a period/).fill('3');
    await panel.getByRole('button', { name: 'Propose', exact: true }).click();
    await confirm(page, 'Sign and propose');
    await expect(panel.locator('.st-proposal')).toHaveCount(1);
    await page.getByRole('button', { name: 'Add external wallet' }).click();
    await expect(page.getByRole('group', { name: 'External wallets' })).toBeVisible();
    await check(page, 'settings-proposal');
    await b.page.reload();
    await openWorkspace(b.page, 'Settings');
    await b.page.locator('.st-proposal').getByRole('button', { name: /^Approve proposal/ }).click();
    await expect(b.page.locator('.st-signconfirm')).toBeVisible();
    await check(b.page, 'settings-proposal-confirm');
    await panel.getByRole('button', { name: /^Withdraw proposal/ }).click();
    await confirm(page, 'Sign and withdraw');

    // Books, closed and locked (as in S8).
    const month = await lastMonth(page, id);
    await post('/assets', { coinType: '0x2::sui::SUI', decimals: 9, symbol: 'SUI', reason: 'e2e manual registration' });
    await post('/events', eventOf(id, opening(month)));
    await post('/events', eventOf(id, receipt(month)));
    let steps = await openClassify(page);
    await steps.getByRole('button', { name: /Go to review/ }).click();
    await steps.getByLabel('Final event type').fill('DIGITAL_ASSET_RECEIPT');
    await steps.getByLabel('Final purpose').fill('RECEIVABLE_SETTLEMENT');
    await steps.getByRole('button', { name: 'Approve' }).click();
    await expect(steps.getByRole('button', { name: /Post the journal/ })).toBeVisible();
    await post('/prices', { coinType: '0x2::sui::SUI', asOf: `${month.periodId}-02`, price: '1.20' });
    await post('/prices', { coinType: '0x2::sui::SUI', asOf: month.endDate, price: '1.50' });
    await post('/run-rules', { periodId: month.periodId });
    await post('/revaluation/run', { periodId: month.periodId });
    await page.reload();
    await openWorkspace(page, 'Reconciliation');
    await page.locator('.recon-workspace tbody tr').first().click();
    await page.getByRole('button', { name: 'Resolve' }).click();
    await expect(page.getByText('All accounts reconciled')).toBeVisible();
    await openWorkspace(page, 'Close');
    await page.getByRole('button', { name: 'Lock the period' }).click();
    await expect(page.getByRole('button', { name: 'Period locked' })).toBeVisible();
    await page.getByRole('button', { name: 'Reopen…' }).click();
    await expect(page.getByRole('dialog', { name: 'Reopen period' })).toBeVisible();
    await check(page, 'close-reopen');

    // An open request with the longest reason the form takes, in one unbreakable word. Withdrawn right after:
    // the steps below need a locked period with nothing waiting.
    await page.getByLabel('Restatement reason (required)').fill('x'.repeat(512));
    await page.getByRole('button', { name: 'Request reopen' }).click();
    await expect(page.locator('.reopen-reason')).toHaveText('x'.repeat(512));
    await check(page, 'close-reopen-request');
    await page.getByRole('button', { name: 'Withdraw request' }).click();
    await confirm(page, 'Sign and withdraw');
    await expect(page.locator('.reopen-block')).toHaveCount(0);

    // Chosen by hand, so that the reloads below stay on the locked month and do not move to the active one.
    await chooseMonth(page, (await monthsOf(page, id)).activePeriodId);
    await chooseMonth(page, month.periodId);
    steps = await openClassify(page, 'Go to classification →');
    await steps.getByRole('button', { name: /Go to review/ }).click();
    await steps.getByRole('button', { name: 'Go to journal →' }).click();
    await steps.getByRole('button', { name: /Snapshot & anchor/ }).click();
    await steps.getByRole('button', { name: 'Freeze snapshot' }).click();
    await steps.getByRole('button', { name: 'Submit for review' }).click();
    await expect(page.locator('.st-signconfirm')).toBeVisible();
    await check(page, 'step-anchor-confirm');
    await confirm(page, 'Sign and submit');
    await expect(steps.getByText('Awaiting review', { exact: true })).toBeVisible();

    await b.page.reload();
    const waiting = b.page.getByRole('button', { name: /waiting for you$/ });
    await waiting.click();
    await expect(b.page.locator('#approvals-list')).toBeVisible();
    await check(b.page, 'approvals-popover');
    await b.page.locator('#approvals-list').getByRole('button').first().click();
    const stepsB = flow(b.page);
    await expect(stepsB.getByText('Awaiting your review')).toBeVisible();
    await check(b.page, 'step-anchor-review');
    await stepsB.getByRole('button', { name: 'Approve', exact: true }).click();
    await confirm(b.page, 'Sign and approve');
    await expect(stepsB.getByRole('heading', { name: 'Anchored on-chain ⚓' })).toBeVisible();
    await check(b.page, 'step-anchor-done');

    await page.reload();
    await openWorkspace(page, 'Export');
    await page.getByRole('button', { name: 'Preview export' }).click();
    await expect(page.locator('.export-merkle-hash')).toBeVisible();
    await check(page, 'export-verified');
    await openWorkspace(page, 'Audit');
    await page.getByTestId('event-row').first().getByRole('button').click();
    await expect(page.getByText('proof recomputed', { exact: false }).first()).toBeVisible();
    await check(page, 'audit-lineage-anchored');
  } finally {
    await b.page.context().close();
  }
  expect(a.address).not.toBe(b.address);
});
