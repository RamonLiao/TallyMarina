/**
 * Month, quarter and year reports, through the real app (only the wallet library, the Google flow and the network are
 * faked).
 * WHY: a quarter's or a year's figures are read off under its label. The range must be the one the server gave for that
 * label (fiscal years and first months make it unguessable from a month id), and nothing from another range, and no
 * total the server declined to give, may stand under it.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@mysten/dapp-kit-react', async () => (await import('../../test/identityMocks')).dappKitMock);
vi.mock('@mysten/enoki', async () => (await import('../../test/identityMocks')).enokiMock);
vi.mock('../../wallet/dapp-kit', async () => (await import('../../test/identityMocks')).dappKitModuleMock);
vi.mock('../../auth/loginWithGoogle', async () => (await import('../../test/identityMocks')).loginModuleMock);
vi.mock('../../data/useChainBalance', () => ({ useChainBalance: () => ({ state: 'n/a' }) }));

import { envelope, json, on, openShell, resetWorld, sent, type Reply } from '../../test/identityHarness';
import { periodsBody } from '../../test/periodFixtures';

beforeEach(() => { sessionStorage.clear(); resetWorld(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

// Deliberately not calendar quarters or years: only the server's answer gives these ranges.
const ROLLUPS = [
  { kind: 'QUARTER', label: 'Q4 · Feb–Apr 2026', from: '2026-04', to: '2026-04', hasOpen: false },
  { kind: 'QUARTER', label: 'Q1 · May–Jul 2026', from: '2026-05', to: '2026-06', hasOpen: true },
  // A newer quarter than the one holding June: the default must be found, not taken from the top of the list.
  { kind: 'QUARTER', label: 'Q2 · Aug–Oct 2026', from: '2026-07', to: '2026-07', hasOpen: true },
  { kind: 'YEAR', label: 'May 2025 – Apr 2026', from: '2026-04', to: '2026-04', hasOpen: false },
  { kind: 'YEAR', label: 'May 2026 – Apr 2027', from: '2026-05', to: '2026-07', hasOpen: true },
] as const;

const meta = { accountingStandard: 'US_GAAP', policySetVersion: 'demo-ps-1', periodStatus: 'OPEN', generatedAt: '2026-07-01T00:00:00Z' };
/** Text that only that range's data contains. */
const tag = (from: string, to: string) => `TB${from.slice(5)}-${to.slice(5)}`;
const tb = (from: string, to: string, over: Record<string, unknown> = {}) => ({
  rows: [{ account: tag(from, to), accountClass: 'asset', openingMinor: '0', debitMinor: '1', creditMinor: '0', closingMinor: '1' }],
  tieOut: { sumDebitMinor: '1', sumCreditMinor: '1', sumSignedClosingMinor: '0', balanced: true, failures: [] },
  meta, drift: null, hasOpen: !(from === '2026-04' && to === '2026-04'), ...over,
});
const rf = (over: Record<string, unknown> = {}) => ({
  notApplicable: false, reason: null,
  rows: [{ coinType: '0x2::sui::SUI', openingFvMinor: '0', additionsMinor: '1', disposalsMinor: '0', gainsMinor: '0', lossesMinor: '0', closingFvMinor: '1', identityOk: true }],
  tbTie: { digitalAssetsClosingMinor: '1', closingFvTotalMinor: '1', ok: true }, identitiesOk: true, meta, drift: null, hasOpen: true, ...over,
});
const at = (path: string, from: string, to: string) => new RegExp(`/${path}\\?from=${from}&to=${to}$`);
const RANGES = [['2026-04', '2026-04'], ['2026-05', '2026-05'], ['2026-06', '2026-06'], ['2026-05', '2026-06'], ['2026-05', '2026-07']] as const;

/** An answer held until the test releases it. */
function held(body: unknown) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const reply: Reply = async () => { await gate; return new Response(JSON.stringify(body)); };
  return { reply, release: async () => { await act(async () => { release(); await new Promise((r) => setTimeout(r, 0)); }); } };
}

function script(): void {
  on('GET', /\/periods$/, json({ ...periodsBody(), rollups: ROLLUPS }));
  for (const [from, to] of RANGES) {
    on('GET', at('trial-balance', from, to), json(tb(from, to)));
    on('GET', at('roll-forward', from, to), json(rf()));
  }
}

const main = () => document.querySelector('main')!;
const title = () => screen.getByRole('heading', { level: 1 });
const kind = (name: 'Month' | 'Quarter' | 'Year') => screen.getByRole('radio', { name });
const choose = async (name: 'Month' | 'Quarter' | 'Year') => { await userEvent.click(kind(name)); };
const rangeRequests = () => sent.filter((s) => /\/(trial-balance|roll-forward)\?/.test(s));
const switcher = () => screen.getByRole('button', { name: /^Accounting month:/ });

async function openReports() {
  await openShell();
  await screen.findByRole('button', { name: /^Accounting month:/ });
  await userEvent.click(screen.getAllByRole('button', { name: /^Reports$/ })[0]!);
}
async function openJune() {
  script();
  await openReports();
  await screen.findByText(tag('2026-06', '2026-06'));
}

describe('choosing the range', () => {
  it('starts on the chosen month, as text, with that month’s standard', async () => {
    await openJune();
    expect(screen.getByRole('group', { name: 'Report range' })).toBeInTheDocument();
    expect(kind('Month')).toBeChecked();
    expect(within(main()).getByText('2026-06 · Active')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /^(Quarter|Year)$/ })).toBeNull();
    expect(screen.queryByText(/^Covers /)).toBeNull();
    // The report says the month is open, yet one month needs no note: the line above already says so.
    expect(screen.queryByText(/Includes months that are not locked/)).toBeNull();
    expect(main().textContent).toContain('Standard: US_GAAP');
  });

  it('Quarter asks for the server’s from and to of the quarter holding the month, under its labels, newest first', async () => {
    await openJune();
    await choose('Quarter');
    await screen.findByText(tag('2026-05', '2026-06'));
    expect(rangeRequests().filter((s) => !s.includes('from=2026-06&to=2026-06'))).toEqual([
      'GET /entities/e1/trial-balance?from=2026-05&to=2026-06',
      'GET /entities/e1/roll-forward?from=2026-05&to=2026-06',
    ]);
    const list = screen.getByRole('combobox', { name: 'Quarter' });
    expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual(['Q2 · Aug–Oct 2026', 'Q1 · May–Jul 2026', 'Q4 · Feb–Apr 2026']);
    expect(list).toHaveDisplayValue('Q1 · May–Jul 2026');
    expect(screen.getByText('Covers 2026-05 to 2026-06')).toBeInTheDocument();
    expect(screen.getByText(/Includes months that are not locked/).closest('[role="note"]')).not.toBeNull();
    expect(main().textContent).not.toContain('Standard:');
    expect(main().textContent).not.toContain('Policy set:');
    expect(within(main()).queryByText('2026-06 · Active')).toBeNull();
  });

  it('Year does the same with the server’s years', async () => {
    await openJune();
    await choose('Year');
    await screen.findByText(tag('2026-05', '2026-07'));
    const list = screen.getByRole('combobox', { name: 'Year' });
    expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual(['May 2026 – Apr 2027', 'May 2025 – Apr 2026']);
    expect(screen.getByText('Covers 2026-05 to 2026-07')).toBeInTheDocument();
    expect(main().textContent).not.toContain('Standard:');
  });

  it('a range of one locked month names it once and carries no open-month note', async () => {
    await openJune();
    await choose('Quarter');
    await screen.findByText(/Includes months that are not locked/);
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Quarter' }), 'Q4 · Feb–Apr 2026');
    await screen.findByText(tag('2026-04', '2026-04'));
    expect(screen.getByText('Covers 2026-04')).toBeInTheDocument();
    expect(screen.queryByText(/Includes months that are not locked/)).toBeNull();
  });

  it('switching the month goes back to Month', async () => {
    await openJune();
    await choose('Quarter');
    await screen.findByText(tag('2026-05', '2026-06'));
    await userEvent.click(switcher());
    await userEvent.click(screen.getByRole('option', { name: /2026-05/ }));
    await screen.findByText(tag('2026-05', '2026-05'));
    expect(kind('Month')).toBeChecked();
  });
});

describe('while a range is loading or has failed', () => {
  it('shows nothing of the range left behind, and keeps the picker', async () => {
    await openJune();
    const late = held(tb('2026-05', '2026-06'));
    on('GET', at('trial-balance', '2026-05', '2026-06'), late.reply);
    await choose('Quarter');
    expect(await screen.findByText('Loading reports…')).toBeInTheDocument();
    expect(screen.queryByText(tag('2026-06', '2026-06'))).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Quarter' })).toBeInTheDocument();
    await late.release();
    await screen.findByText(tag('2026-05', '2026-06'));
  });

  it('an answer for the range left behind that arrives late is never shown', async () => {
    await openJune();
    const late = held(tb('2026-05', '2026-06', { drift: { code: 'LIGHTS_SNAPSHOT_DRIFT', dimensions: [] } }));
    on('GET', at('trial-balance', '2026-05', '2026-06'), late.reply);
    await choose('Quarter');
    await waitFor(() => expect(sent.some((s) => at('trial-balance', '2026-05', '2026-06').test(s))).toBe(true));
    await choose('Year');
    await screen.findByText(tag('2026-05', '2026-07'));
    await late.release();
    expect(screen.getByText(tag('2026-05', '2026-07'))).toBeInTheDocument();
    expect(screen.queryByText(tag('2026-05', '2026-06'))).toBeNull();
    expect(screen.queryByText(/changed after they were locked/)).toBeNull();
    expect(screen.getByText('Covers 2026-05 to 2026-07')).toBeInTheDocument();
  });

  it('a failed range says so under the picker, and Try again reads it', async () => {
    await openJune();
    on('GET', at('trial-balance', '2026-05', '2026-06'), envelope(500, 'BOOM'));
    await choose('Quarter');
    await screen.findByText('Could not load the reports.');
    expect(screen.getByRole('combobox', { name: 'Quarter' })).toBeInTheDocument();
    on('GET', at('trial-balance', '2026-05', '2026-06'), json(tb('2026-05', '2026-06')));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText(tag('2026-05', '2026-06'));
  });
});

describe('a locked month that changed afterwards', () => {
  const drift = { code: 'LIGHTS_SNAPSHOT_DRIFT', dimensions: [{ light: 'je', frozenStatus: 'green', recomputedGreen: false }] };

  it('in a range says only that one of them did; in a month the wording stays', async () => {
    script();
    on('GET', at('trial-balance', '2026-05', '2026-06'), json(tb('2026-05', '2026-06', { drift })));
    on('GET', at('trial-balance', '2026-06', '2026-06'), json(tb('2026-06', '2026-06', { drift })));
    await openReports();
    await screen.findByText(tag('2026-06', '2026-06'));
    expect(screen.getByRole('alert')).toHaveTextContent('recomputed reports disagree with the frozen LOCKED-period snapshot');
    expect(screen.getByRole('alert').textContent).not.toContain('in this range');
    await choose('Quarter');
    await screen.findByText(tag('2026-05', '2026-06'));
    expect(screen.getByRole('alert')).toHaveTextContent('One or more locked months in this range changed after they were locked.');
    expect(screen.getByRole('alert').textContent).not.toContain('frozen');
  });
});

describe('a range across a change of accounting treatment', () => {
  // Rows and a tie are filled in although the server sends none: a block that rendered them would be seen.
  const mixed = rf({ notApplicable: true, reason: 'MIXED_STANDARDS' });

  async function openMixed(rollup: string, from: string, to: string) {
    script();
    on('GET', at('roll-forward', from, to), json(mixed));
    await openReports();
    await screen.findByText(tag('2026-06', '2026-06'));
    await choose('Quarter');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Quarter' }), rollup);
    await screen.findByText(new RegExp(`No combined figures for ${rollup}`));
  }

  it('gives the reason instead of a roll-forward: no totals, no PASS or FAIL, no code', async () => {
    await openMixed('Q1 · May–Jul 2026', '2026-05', '2026-06');
    const section = screen.getByRole('heading', { name: 'Roll-Forward (ASU 2023-08)' }).closest('section')!;
    expect(within(section).getByText('The accounting treatment changed within this range. View a single month instead.')).toBeInTheDocument();
    expect(within(section).queryByRole('table')).toBeNull();
    expect(section.textContent).not.toMatch(/PASS|FAIL|Identity|MIXED|does not apply/);
    // The trial balance is shown as usual.
    expect(screen.getByRole('table', { name: 'Trial balance' })).toBeInTheDocument();
  });

  it('Show the chosen month goes back to Month and focuses the title', async () => {
    await openMixed('Q1 · May–Jul 2026', '2026-05', '2026-06');
    await userEvent.click(screen.getByRole('button', { name: 'Show 2026-06 only' }));
    expect(kind('Month')).toBeChecked();
    expect(title()).toHaveFocus();
    expect(await screen.findByText(tag('2026-06', '2026-06'))).toBeInTheDocument();
    expect(switcher()).toHaveAccessibleName('Accounting month: 2026-06 · Active');
  });

  it('from a range without the chosen month, it shows that range’s last month and switches to it', async () => {
    await openMixed('Q4 · Feb–Apr 2026', '2026-04', '2026-04');
    on('GET', at('roll-forward', '2026-04', '2026-04'), json(rf()));
    await userEvent.click(screen.getByRole('button', { name: 'Show 2026-04 only' }));
    expect(switcher()).toHaveAccessibleName('Accounting month: 2026-04 · Locked · Anchored');
    expect(kind('Month')).toBeChecked();
    expect(title()).toHaveFocus();
  });
});
