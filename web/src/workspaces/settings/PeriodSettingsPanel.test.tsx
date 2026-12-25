/**
 * The "Accounting periods" block, through the real app (only the wallet library, the Google flow and the network are
 * faked).
 * WHY: these three settings decide which month every transaction is booked in. The screen must show what the server
 * holds, offer a change only while the server allows one, put a refusal where it belongs, and then list the months the
 * server has now.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@mysten/dapp-kit-react', async () => (await import('../../test/identityMocks')).dappKitMock);
vi.mock('@mysten/enoki', async () => (await import('../../test/identityMocks')).enokiMock);
vi.mock('../../wallet/dapp-kit', async () => (await import('../../test/identityMocks')).dappKitModuleMock);
vi.mock('../../auth/loginWithGoogle', async () => (await import('../../test/identityMocks')).loginModuleMock);
vi.mock('../../data/useChainBalance', () => ({ useChainBalance: () => ({ state: 'n/a' }) }));

import { count, down, envelope, json, on, openSettings, resetWorld, sent, type Reply } from '../../test/identityHarness';
import { APRIL, JULY, JUNE, MAY, periodsBody } from '../../test/periodFixtures';
import type { PeriodsDTO } from '../../api/types';

beforeEach(() => { sessionStorage.clear(); resetWorld(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

const settings: PeriodsDTO['settings'] = { timezone: 'Asia/Taipei', firstPeriod: '2026-04', fiscalYearStartMonth: 1, editable: true };
const body = (over: Partial<PeriodsDTO['settings']> = {}, periods = periodsBody().periods, active = '2026-06'): PeriodsDTO =>
  ({ ...periodsBody(periods, active), settings: { ...settings, ...over } });
const refusal = (field: string, message: string): Reply => json({ error: { code: 'VALIDATION', message, field } }, 400);

function held(reply: unknown) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const answer: Reply = async () => { await gate; return new Response(JSON.stringify(reply)); };
  return { reply: answer, release: async () => { await act(async () => { release(); await new Promise((r) => setTimeout(r, 0)); }); } };
}

async function open(first: PeriodsDTO = body()) {
  on('GET', /\/periods$/, json(first));
  await openSettings();
  await screen.findByRole('heading', { name: 'Accounting periods' });
}

const zone = () => screen.getByRole('combobox', { name: 'Timezone' });
const firstMonth = () => screen.getByRole('textbox', { name: 'First month' });
const fiscal = () => screen.getByRole('combobox', { name: 'Fiscal year starts in' });
const save = () => screen.getByRole('button', { name: /^(Save settings|Saving…)$/ });
const switcher = () => screen.getByRole('button', { name: /^Accounting month:/ });
const patches = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(init!.body as string));
const periodReads = () => count('GET', /\/periods$/);
const marked = () => [zone(), firstMonth(), fiscal()].filter((f) => f.getAttribute('aria-invalid') === 'true');

describe('what is shown', () => {
  it('the saved values, their help, and a save that waits for a change', async () => {
    await open(body({ fiscalYearStartMonth: 4 }));
    expect(zone()).toHaveValue('Asia/Taipei');
    expect(zone()).toHaveAccessibleDescription('Decides which month a transaction falls in.');
    expect(firstMonth()).toHaveValue('2026-04');
    expect(firstMonth()).toBeRequired();
    expect(firstMonth()).toHaveAttribute('pattern', '\\d{4}-\\d{2}');
    expect(firstMonth()).not.toHaveAttribute('max');
    expect(firstMonth()).toHaveAccessibleDescription('Earlier transactions are refused.');
    expect(fiscal()).toHaveDisplayValue('April');
    expect(within(fiscal()).getAllByRole('option')).toHaveLength(12);
    expect(screen.getByText('Changing the timezone or the first month sorts every stored transaction into months again.')).toBeInTheDocument();
    expect(save()).toBeDisabled();
    const order = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(order.slice(order.indexOf('Bookkeeping addresses'))).toEqual(['Bookkeeping addresses', 'Accounting periods', 'Signing credentials']);
  });

  it('a value changed and changed back is no change', async () => {
    await open();
    await userEvent.selectOptions(fiscal(), 'April');
    expect(save()).toBeEnabled();
    await userEvent.selectOptions(fiscal(), 'January');
    expect(save()).toBeDisabled();
  });

  it('once fixed: the values as text, no input, no button, and why', async () => {
    await open(body({ editable: false, timezone: 'America/Argentina/ComodRivadavia', fiscalYearStartMonth: 7 }));
    const block = screen.getByRole('heading', { name: 'Accounting periods' }).parentElement!;
    expect(within(block).queryByRole('combobox')).toBeNull();
    expect(within(block).queryByRole('textbox')).toBeNull();
    expect(within(block).queryByRole('button')).toBeNull();
    expect([...block.querySelectorAll('dt')].map((e) => e.textContent)).toEqual(['Timezone', 'First month', 'Fiscal year starts in']);
    expect([...block.querySelectorAll('dd')].map((e) => e.textContent)).toEqual(['America/Argentina/ComodRivadavia', '2026-04', 'July']);
    expect(within(block).getByText('These settings are fixed once anything is posted, revalued or locked.')).toBeInTheDocument();
  });

  it('shows the server’s spelling of a timezone the browser does not list', async () => {
    vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue(['Asia/Kolkata', 'Asia/Taipei', 'Europe/Kyiv']);
    await open(body({ timezone: 'Asia/Calcutta' }));
    expect(zone()).toHaveValue('Asia/Calcutta');
    expect(within(zone()).getByRole('option', { name: 'Asia/Calcutta' }).parentElement).toHaveAttribute('label', 'Asia');
    expect(within(zone()).getByRole('option', { name: 'UTC' }).parentElement).toHaveAttribute('label', 'Other');
    expect(save()).toBeDisabled();
  });
});

describe('saving', () => {
  const changed = body({ firstPeriod: '2026-05' }, [MAY, JUNE, JULY]);

  it('sends only what changed, holds the form while it does, then says so and lists the new months', async () => {
    await open();
    const late = held(changed);
    on('PATCH', /\/period-settings$/, late.reply);
    await userEvent.clear(firstMonth());
    await userEvent.type(firstMonth(), '2026-05');
    await userEvent.click(save());
    expect(save()).toHaveTextContent('Saving…');
    expect(save()).toBeDisabled();
    for (const f of [zone(), firstMonth(), fiscal()]) expect(f).toBeDisabled();
    on('GET', /\/periods$/, json(changed));
    const reads = periodReads();
    await late.release();
    expect(await screen.findByText('Settings saved.')).toHaveAttribute('role', 'status');
    expect(patches()).toEqual([{ firstPeriod: '2026-05' }]);
    expect(periodReads()).toBeGreaterThan(reads);
    expect(firstMonth()).toHaveValue('2026-05');
    expect(save()).toBeDisabled();
    await userEvent.click(switcher());
    expect(screen.getAllByRole('option', { name: /^2026-/ }).map((o) => o.id)).toEqual(['period-2026-07', 'period-2026-06', 'period-2026-05']);
  });

  it('lists what the server holds after the save, when that is already more than the save answered', async () => {
    const AUGUST = { ...JULY, periodId: '2026-08', startDate: '2026-08-01', endDate: '2026-08-31' };
    await open();
    on('PATCH', /\/period-settings$/, json(changed));
    on('GET', /\/periods$/, json(body({ firstPeriod: '2026-05' }, [MAY, JUNE, JULY, AUGUST])));
    await userEvent.selectOptions(zone(), 'Asia/Tokyo');
    await userEvent.click(save());
    await screen.findByText('Settings saved.');
    await userEvent.click(switcher());
    expect(screen.getByRole('option', { name: /^2026-08/ })).toBeInTheDocument();
  });

  it('keeps the months the save answered when reading them again fails', async () => {
    await open();
    on('PATCH', /\/period-settings$/, json(changed));
    on('GET', /\/periods$/, envelope(500, 'BOOM'));
    await userEvent.selectOptions(zone(), 'Asia/Tokyo');
    await userEvent.click(save());
    await screen.findByText('Settings saved.');
    await userEvent.click(switcher());
    expect(screen.queryByRole('option', { name: /^2026-04/ })).toBeNull();
  });

  it('a chosen month that is gone gives way to the active one', async () => {
    sessionStorage.setItem('tally.period.e1', APRIL.periodId);
    await open();
    expect(switcher()).toHaveAccessibleName('Accounting month: 2026-04 · Locked · Anchored');
    on('PATCH', /\/period-settings$/, json(changed));
    on('GET', /\/periods$/, json(changed));
    await userEvent.selectOptions(zone(), 'Asia/Tokyo');
    await userEvent.click(save());
    await screen.findByText('Settings saved.');
    expect(switcher()).toHaveAccessibleName('Accounting month: 2026-06 · Active');
  });

  it('drops what was read before for a month: transactions may have moved', async () => {
    on('GET', /\/events\?periodId=2026-06$/, json({ events: [{ id: 'OLD-EVENT', entityId: 'e1', status: 'AUTO', normalized: { wallet: '0xw', eventType: 'DIGITAL_ASSET_RECEIPT', eventTime: '2026-06-15T00:00:00Z' }, ai: null, final: null, routing: null }] }));
    on('GET', /\/journal\?periodId=2026-06$/, json({ journal: [] }));
    on('PATCH', /\/period-settings$/, json(body({ timezone: 'Asia/Tokyo' })));
    await open();
    await userEvent.click(screen.getAllByRole('button', { name: /^Audit$/ })[0]!);
    await screen.findByText('OLD-EVENT');
    await userEvent.click(screen.getAllByRole('button', { name: /^Settings$/ })[0]!);
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Timezone' }), 'Asia/Tokyo');
    await userEvent.click(save());
    await screen.findByText('Settings saved.');
    on('GET', /\/events\?periodId=2026-06$/, held({ events: [] }).reply);
    await userEvent.click(screen.getAllByRole('button', { name: /^Audit$/ })[0]!);
    expect(await screen.findByText('Loading events…')).toBeInTheDocument();
    expect(screen.queryByText('OLD-EVENT')).toBeNull();
  });
});

describe('a refused save', () => {
  it.each([
    ['timezone', 'Timezone', 'Decides which month a transaction falls in. '],
    ['firstPeriod', 'First month', 'Earlier transactions are refused. '],
    ['fiscalYearStartMonth', 'Fiscal year starts in', ''],
  ])('that names %s is shown beside it, with focus, until it is edited', async (field, label, help) => {
    await open();
    on('PATCH', /\/period-settings$/, refusal(field, `the server says no to ${field}`));
    await userEvent.selectOptions(fiscal(), 'April');
    await userEvent.click(save());
    const message = await screen.findByText(`the server says no to ${field}`);
    const control = screen.getByLabelText(label);
    expect(control).toHaveAttribute('aria-invalid', 'true');
    expect(control).toHaveAccessibleDescription(`${help}the server says no to ${field}`);
    expect(control).toHaveFocus();
    expect(marked()).toEqual([control]);
    expect(screen.getAllByText(`the server says no to ${field}`)).toEqual([message]);
    if (field === 'firstPeriod') await userEvent.type(control, '{Backspace}');
    else await userEvent.selectOptions(control, field === 'timezone' ? 'Asia/Tokyo' : 'May');
    expect(screen.queryByText(`the server says no to ${field}`)).toBeNull();
    expect(marked()).toEqual([]);
  });

  it.each([
    ['a 409', envelope(409, 'PERIOD_NOT_FOUND', 'a stored transaction would fall in 2026-03'), 'a stored transaction would fall in 2026-03'],
    ['an opening lot', envelope(409, 'OPENING_LOT_NOT_IN_FIRST_PERIOD', 'an opening lot must be dated in the first month'), 'an opening lot must be dated in the first month'],
    ['the network', down, 'Failed to fetch'],
  ])('for %s goes under the form and marks no field', async (_name, reply, message) => {
    await open();
    on('PATCH', /\/period-settings$/, reply);
    await userEvent.selectOptions(fiscal(), 'April');
    await userEvent.click(save());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(message);
    expect(alert.closest('.st-fields')).toBeNull();
    expect(marked()).toEqual([]);
    expect(save()).toBeEnabled();
    expect(fiscal()).toHaveDisplayValue('April');
  });

  it('because the settings became fixed meanwhile: the block turns read-only and says it was not saved', async () => {
    await open();
    on('PATCH', /\/period-settings$/, envelope(409, 'PERIOD_SETTINGS_FIXED'));
    on('GET', /\/periods$/, json(body({ editable: false })));
    await userEvent.selectOptions(fiscal(), 'April');
    await userEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved. These settings became fixed while this page was open.');
    expect(screen.queryByRole('button', { name: /Save settings/ })).toBeNull();
    expect(screen.getByText('January')).toBeInTheDocument();
    expect(sent.filter((s) => s.startsWith('PATCH'))).toHaveLength(1);
    await waitFor(() => expect(screen.queryByText('Settings saved.')).toBeNull());
  });
});
