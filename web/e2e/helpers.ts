import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { API_URL } from './fixtures/auth';

/**
 * Asserts that the element:
 * 1. Has a non-zero border-radius (catches native-square-button regression).
 * 2. Has the class `btn-primary`.
 */
export async function expectBrassPill(locator: Locator): Promise<void> {
  // Assert class first — fast, synchronous Playwright check
  await expect(locator).toHaveClass(/btn-primary/);

  // Assert border-radius via computed style
  const borderRadius = await locator.evaluate(
    (el) => getComputedStyle(el).borderRadius,
  );
  if (borderRadius === '0px') {
    throw new Error(
      `expectBrassPill: element has borderRadius '0px' — pill style is missing. ` +
        `Got: ${borderRadius}`,
    );
  }
}

/**
 * Returns the computed CSS color of the element (e.g. "rgb(255, 200, 0)").
 */
export async function badgeColor(locator: Locator): Promise<string> {
  return locator.evaluate((el) => getComputedStyle(el).color);
}

export interface Month {
  periodId: string; startDate: string; endDate: string;
  status: 'LOCKED' | 'ACTIVE' | 'FUTURE'; anchored: boolean; ended: boolean;
}

const entityUrl = (entityId: string) => `${API_URL}/entities/${encodeURIComponent(entityId)}`;

/** The company's months as the server has them, oldest first. */
export async function monthsOf(page: Page, entityId: string): Promise<{ activePeriodId: string; periods: Month[] }> {
  const res = await page.request.get(`${entityUrl(entityId)}/periods`);
  expect(res.status(), await res.text()).toBe(200);
  return res.json();
}

/**
 * Moves a new company's first month `back` months before its current one, then reloads so the screen has the list.
 * The current month is the server's answer, never this process's clock: it does not turn at another instant.
 */
export async function openBooks(page: Page, entityId: string, back: number): Promise<Month[]> {
  const current = (await monthsOf(page, entityId)).periods.at(-1)!.periodId;
  const [year, month] = current.split('-').map(Number) as [number, number];
  const firstPeriod = new Date(Date.UTC(year, month - 1 - back, 1)).toISOString().slice(0, 7);
  const res = await page.request.patch(`${entityUrl(entityId)}/period-settings`, { data: { firstPeriod } });
  expect(res.status(), await res.text()).toBe(200);
  const { periods } = (await res.json()) as { periods: Month[] };
  expect(periods).toHaveLength(back + 1);
  await page.reload();
  return periods;
}

/** The month switcher in the top bar. */
export const monthButton = (page: Page): Locator => page.getByRole('button', { name: /^Accounting month:/ });

/** Chooses a month in the top bar, as a person does. The choice then stays across reloads of this tab. */
export async function chooseMonth(page: Page, periodId: string): Promise<void> {
  await monthButton(page).click();
  await page.getByRole('listbox', { name: 'Accounting month' }).getByRole('option').filter({ hasText: periodId }).click();
  await expect(monthButton(page)).toHaveAccessibleName(new RegExp(`^Accounting month: ${periodId} `));
}
