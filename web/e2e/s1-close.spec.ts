/**
 * S1 — Close workspace: visual assertions + 375px RWD
 *
 * The landing page IS the Close cockpit (default workspace = 'close').
 * No navigation needed.
 *
 * The close→anchor flow (enable chain, signers, submit, approve) is walked end to end in s8-signers-anchor.spec.ts.
 * Here we assert visual reachability only.
 */
import { test, expect, loginAs, DEMO_MEMBER } from './fixtures/auth';
import { expectBrassPill } from './helpers';

test('S1 — Close cockpit loads with lock CTA as brass pill', async ({ page }) => {
  await loginAs(page, DEMO_MEMBER);

  // The lock CTA is always rendered (disabled when blockers exist, enabled when closeable)
  const lockBtn = page.locator('button.btn-primary').first();
  await expect(lockBtn).toBeVisible();
  await expectBrassPill(lockBtn);

  // Cockpit verdict text is present (aria live region)
  const verdict = page.locator('[role="status"].cockpit-verdict');
  await expect(verdict).toBeVisible();
  const verdictText = await verdict.textContent();
  expect(verdictText).toBeTruthy();
});

test('S1 — 375px viewport: no horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await loginAs(page, DEMO_MEMBER);

  // Wait for app to render
  await page.locator('.close-cockpit').waitFor({ state: 'visible', timeout: 10_000 });

  const overflow = await page.evaluate(() => {
    const el = document.documentElement;
    return el.scrollWidth > el.clientWidth;
  });
  expect(overflow, 'page has horizontal overflow at 375px').toBe(false);
});
