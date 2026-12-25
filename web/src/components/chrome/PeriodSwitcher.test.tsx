// The real control (no mocked <button>): its name, its keyboard table and what commits a switch.
// WHY: a switch remounts the workspace and drops unsent forms, so only a deliberate Enter, Space or click may do it,
// and someone who cannot see the status mark must hear the month and its status.
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useEffect } from 'react';
import { PeriodSwitcher } from './PeriodSwitcher';
import { EntityProvider, useEntityCtx } from '../../app/EntityContext';
import * as endpoints from '../../api/endpoints';
import { APRIL, JULY, JUNE, MAY, periodsBody } from '../../test/periodFixtures';

function Seed() {
  const { setEntity, periodId } = useEntityCtx();
  useEffect(() => { setEntity({ id: 'e1', displayName: 'Acme', chainObjectId: null, originalPackageId: null }); }, [setEntity]);
  return <p data-testid="chosen">{periodId}</p>;
}

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <EntityProvider><Seed /><button type="button">before</button><PeriodSwitcher /><button type="button">after</button></EntityProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => { sessionStorage.clear(); vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody()); });
afterEach(() => { vi.restoreAllMocks(); });

const toggle = () => screen.findByRole('button', { name: /^Accounting month:/ });
const list = () => screen.queryByRole('listbox', { name: 'Accounting month' });
const highlighted = () => list()!.getAttribute('aria-activedescendant');
const chosen = () => screen.getByTestId('chosen').textContent;

it('its name says the month and the status, and the list is only in the page while open', async () => {
  mount();
  const button = await toggle();
  expect(button).toHaveAccessibleName('Accounting month: 2026-06 · Active');
  expect(button).toHaveAttribute('aria-haspopup', 'listbox');
  expect(button).toHaveAttribute('aria-expanded', 'false');
  expect(button).not.toHaveAttribute('aria-controls');
  expect(button).not.toHaveAttribute('title');
  expect(list()).toBeNull();
});

it('lists the months newest first with their status', async () => {
  mount();
  await userEvent.click(await toggle());
  expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
    '2026-07Upcoming', '2026-06Active', '2026-05Locked', '2026-04Locked · Anchored',
  ]);
  expect(screen.getByRole('option', { name: /2026-06/ })).toHaveAttribute('aria-selected', 'true');
});

it.each(['{Enter}', ' ', '{ArrowDown}', '{ArrowUp}'])('%s on the button opens with the chosen month highlighted and focus in the list', async (key) => {
  mount();
  (await toggle()).focus();
  await userEvent.keyboard(key);
  expect(list()).toHaveFocus();
  expect(highlighted()).toBe('period-2026-06');
  expect(chosen()).toBe('2026-06');
});

it('arrows move and stop at the ends, Home and End jump, and none of them switches', async () => {
  mount();
  (await toggle()).focus();
  await userEvent.keyboard('{Enter}{ArrowDown}');
  expect(highlighted()).toBe('period-2026-05');
  await userEvent.keyboard('{End}{ArrowDown}');
  expect(highlighted()).toBe('period-2026-04');
  await userEvent.keyboard('{Home}{ArrowUp}');
  expect(highlighted()).toBe('period-2026-07');
  expect(chosen()).toBe('2026-06');
});

it.each(['{Enter}', ' '])('%s commits the highlighted month and focus returns to the button', async (key) => {
  mount();
  (await toggle()).focus();
  await userEvent.keyboard('{Enter}{ArrowDown}');
  await userEvent.keyboard(key);
  expect(chosen()).toBe('2026-05');
  expect(list()).toBeNull();
  expect(await toggle()).toHaveFocus();
  expect(sessionStorage.getItem('tally.period.e1')).toBe('2026-05');
});

it('typing part of an id highlights the first month from the top that contains it', async () => {
  mount();
  (await toggle()).focus();
  await userEvent.keyboard('{Enter}05');
  expect(highlighted()).toBe('period-2026-05');
});

it('Escape closes without switching and returns focus', async () => {
  mount();
  (await toggle()).focus();
  await userEvent.keyboard('{Enter}{ArrowDown}{Escape}');
  expect(list()).toBeNull();
  expect(chosen()).toBe('2026-06');
  expect(await toggle()).toHaveFocus();
});

// The browser's own Tab then starts from the button, so it lands on the control after (or before) it. jsdom has no
// sequential focus navigation to show that second half.
it.each([['Tab', false], ['Shift+Tab', true]])('%s closes without switching, hands focus to the button and is not prevented', async (_n, shiftKey) => {
  mount();
  (await toggle()).focus();
  await userEvent.keyboard('{Enter}{ArrowDown}');
  const goesOn = fireEvent.keyDown(list()!, { key: 'Tab', shiftKey });
  expect(goesOn).toBe(true);
  expect(list()).toBeNull();
  expect(chosen()).toBe('2026-06');
  expect(await toggle()).toHaveFocus();
});

it('a press outside, or a second click on the button, closes without switching', async () => {
  mount();
  await userEvent.click(await toggle());
  await userEvent.click(screen.getByRole('button', { name: 'after' }));
  expect(list()).toBeNull();
  await userEvent.click(await toggle());
  await userEvent.click(await toggle());
  expect(list()).toBeNull();
  expect(chosen()).toBe('2026-06');
});

it('a click on a row switches', async () => {
  mount();
  await userEvent.click(await toggle());
  await userEvent.click(screen.getByRole('option', { name: /2026-04/ }));
  expect(chosen()).toBe('2026-04');
  expect(await toggle()).toHaveAccessibleName('Accounting month: 2026-04 · Locked · Anchored');
});

it('a company with one month has the same button and a list of one row', async () => {
  vi.mocked(endpoints.getPeriods).mockResolvedValue(periodsBody([JUNE]));
  mount();
  await userEvent.click(await toggle());
  expect(screen.getAllByRole('option')).toHaveLength(1);
});

it('while loading it is text, not a button; after a failure there is no control', async () => {
  let fail!: (e: Error) => void;
  vi.mocked(endpoints.getPeriods).mockReturnValue(new Promise((_r, reject) => { fail = reject; }));
  mount();
  expect(await screen.findByText('Loading…')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Accounting month:/ })).toBeNull();
  fail(new Error('down'));
  await vi.waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  expect(screen.queryByRole('button', { name: /^Accounting month:/ })).toBeNull();
});

it('takes the order from the server’s list, not from the ids', async () => {
  vi.mocked(endpoints.getPeriods).mockResolvedValue(periodsBody([MAY, APRIL, JULY, JUNE]));
  mount();
  await userEvent.click(await toggle());
  expect(screen.getAllByRole('option').map((o) => o.id)).toEqual(['period-2026-06', 'period-2026-07', 'period-2026-04', 'period-2026-05']);
});
