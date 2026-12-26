/**
 * Switching months, through the real app (real providers, hooks and endpoint functions; only the wallet library, the
 * Google flow and the network are faked).
 * WHY: every figure and every write button on a screen belongs to one month. A screen that shows another month's
 * answer, or offers a write the server will refuse, misleads the person closing the books.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { defaultScheduler, notifyManager } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@mysten/dapp-kit-react', async () => (await import('./identityMocks')).dappKitMock);
vi.mock('@mysten/enoki', async () => (await import('./identityMocks')).enokiMock);
vi.mock('../wallet/dapp-kit', async () => (await import('./identityMocks')).dappKitModuleMock);
vi.mock('../auth/loginWithGoogle', async () => (await import('./identityMocks')).loginModuleMock);
vi.mock('../data/useChainBalance', () => ({ useChainBalance: () => ({ state: 'n/a' }) }));

import { appQueryClient } from '../api/queryClient';
import { setActionSigner } from '../api/client';
import { COMPANY, crashed, envelope, json, on, openShell, renderApp, resetWorld, sent, type Reply } from './identityHarness';
import { APRIL, JULY, JUNE, MAY, periodsBody } from './periodFixtures';

beforeEach(() => { sessionStorage.clear(); resetWorld(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

// ---------- a company whose months answer differently ----------

const MONTHS = ['2026-05', '2026-06', '2026-07'];
/** Text that only that month's data contains. */
const tag = (m: string) => `TAG${m.slice(5)}`;
const q = (path: string, m: string) => new RegExp(`${path}\\?periodId=${m}$`);

const cockpit = (m: string, over: Record<string, unknown> = {}) => ({
  lights: [{ key: 'je', status: 'green', label: `${tag(m)} light`, real: true }],
  status: m === '2026-05' ? 'LOCKED' : 'OPEN', anchored: false, staleAnchor: false, closeable: true, reopenCount: 0,
  restatementReason: null, reasonCode: null, anchorStaleness: null, pendingReview: false, ...over,
});
const event = (m: string, status: string, id = tag(m)) => ({
  id, entityId: 'e1', status, normalized: { wallet: '0xw', eventType: 'DIGITAL_ASSET_RECEIPT', eventTime: `${m}-15T00:00:00Z` }, ai: null, final: null, routing: null,
});
/** With a suggested type and purpose the Approve form is filled, so nothing but the month can switch it off. */
const AI = { eventType: 'DIGITAL_ASSET_RECEIPT', purpose: 'CUSTOMER_PAYMENT', counterparty: null, confidence: 0.5, reasoning: 'r' };
const inReview = (m: string) => exception(m, { category: 'CLASSIFY_REVIEW', exceptionId: `CLASSIFY_REVIEW:${tag(m)}`, ai: AI });
const proposal = (m: string) => ({ id: 1, exceptionId: `RULES_FAILED:${tag(m)}`, eventId: tag(m), entityId: 'e1', periodId: m, action: 'deferred', reasonCode: 'PENDING_DOC', reasonNote: null, rationale: 'r', confidence: 0.9, status: 'proposed', model: 'm', createdAt: 0 });
const journalEntry = (m: string) => ({
  id: `je-${m}`, eventId: tag(m), idempotencyKey: `k-${m}`, leafHash: 'h',
  je: { idempotencyKey: `k-${m}`, lineageHash: 'l', reversalOf: null, lines: [{ account: `${tag(m)}-account`, side: 'DEBIT', amountMinor: '100', origCoinType: null, origQtyMinor: null, priceRef: null, fxRef: null, leg: 'L1' }] },
});
const exception = (m: string, over: Record<string, unknown> = {}) => ({
  exceptionId: `RULES_FAILED:${tag(m)}`, category: 'RULES_FAILED', eventId: tag(m), severity: 3, reason: `${tag(m)} reason`,
  amount: null, ai: null, disposition: null, anchoredReadOnly: false, ...over,
});
const exceptionsBody = (list: unknown[]) => ({ exceptions: list, summary: { open: list.length, blocking: list.length, byCategory: {} } });
const reconRow = (m: string, over: Record<string, unknown> = {}) => ({
  wallet: '0xwallet', coinType: `0xbeef::coin::${tag(m)}`, decimals: 2, symbol: tag(m), assetSource: 'chain', unregisteredAsset: false,
  precision: { exactlyZero: true, flatToDecimal: 2, firstSignificantDecimal: null, lastSignificantDecimal: 0 },
  openingMinor: '0', movementMinor: '0', computedMinor: '0', statementMinor: '0', breakMinor: '0', thresholdMinor: '0',
  statement: 'NONE', material: true, control: { debitMinor: '100', creditMinor: '100', legs: 2 },
  provenance: { computed: 'book', statement: 'mock', chain: 'n/a' }, disposition: null, ...over,
});
const recon = (rows: unknown[]) => ({ rows, realWallet: null, summary: { material: rows.length, blockingMaterial: rows.length, balanced: 0, unregistered: 0 } });
const meta = { accountingStandard: 'US_GAAP', policySetVersion: 'demo-ps-1', periodStatus: 'OPEN', generatedAt: '2026-07-01T00:00:00Z' };
const trialBalance = (m: string) => ({
  rows: [{ account: `${tag(m)}-tb`, accountClass: 'asset', openingMinor: '0', debitMinor: '1', creditMinor: '0', closingMinor: '1' }],
  tieOut: { sumDebitMinor: '1', sumCreditMinor: '1', sumSignedClosingMinor: '0', balanced: true, failures: [] }, meta, drift: null, hasOpen: true,
});
const rollForward = { notApplicable: true, reason: 'IFRS', rows: [], tbTie: null, identitiesOk: true, meta, drift: null, hasOpen: true };
const reval = { rows: [], journalDraft: [], priceMissing: [] };
const policy = {
  policySet: { policySetVersion: 'demo-ps-1', assetPolicyVersion: 'a', eventPolicyVersion: 'e', ruleVersion: 'r', parserVersion: 'p', normalizationVersion: 'n', costBasisMethod: 'FIFO', functionalCurrency: 'USD', roundingThresholdMinor: '0', periodOpen: true },
  coaMapping: { rules: [], defaultAccount: null, version: 1, ruleVersion: 'r' }, periodId: '2026-06',
  policyDoc: { accountingStandard: 'US_GAAP', asu202308Applies: {}, revaluationPolicy: 'cost' }, policyVersion: 1, coaVersion: 1,
};

type Body = (m: string) => unknown;
/** Each month-scoped read, its path and what month `m` answers. */
const READS: Array<[string, Body]> = [
  ['/close-cockpit', (m) => cockpit(m)],
  ['/revaluation/preview', () => reval],
  // The open count says which month answered.
  ['/exceptions', (m) => ({ ...exceptionsBody([exception(m)]), summary: { open: Number(m.slice(5)), blocking: 0, byCategory: {} } })],
  ['/events', (m) => ({ events: [event(m, 'AUTO')] })],
  ['/journal', (m) => ({ journal: [journalEntry(m)] })],
  ['/review-queue', (m) => ({ events: [{ ...event(m, 'NEEDS_REVIEW'), ai: AI }] })],
  ['/reconciliation', (m) => recon([reconRow(m)])],
  ['/period/reopen-requests', () => ({ requests: [], viewer: { isRequester: false, approvalWouldBe: null, joinedSinceLock: [] } })],
];

function script(): void {
  on('GET', /^\/entities\/[^/]+\/periods$/, json(periodsBody()));
  for (const [path, body] of READS) for (const m of MONTHS) on('GET', q(path, m), json(body(m)));
  for (const m of MONTHS) {
    on('GET', new RegExp(`/trial-balance\\?from=${m}&to=${m}$`), json(trialBalance(m)));
    on('GET', new RegExp(`/roll-forward\\?from=${m}&to=${m}$`), json(rollForward));
  }
  on('GET', /\/triage\/proposals$/, json({ proposals: [] }));
  on('GET', /\/assets$/, json({ assets: [{ coinType: '0x2::sui::SUI', decimals: 9, symbol: 'SUI', source: 'chain' }] }));
  on('GET', /\/prices$/, json({ prices: [] }));
  on('GET', /\/anchors(\?.*)?$/, json({ anchors: [], inclusionProof: null }));
  on('GET', /^\/policy\/active/, json(policy));
  on('GET', /^\/policy\/history/, json({ changes: [], policyVersions: [], coaVersions: [] }));
}

/** An answer held until the test releases it. */
function held(body: unknown) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const reply: Reply = async () => { await gate; return new Response(JSON.stringify(body)); };
  return { reply, release: async () => { await act(async () => { release(); await new Promise((r) => setTimeout(r, 0)); }); } };
}

const main = () => document.querySelector('main')!;
const switcher = () => screen.getByRole('button', { name: /^Accounting month:/ });
async function switchTo(m: string) {
  await userEvent.click(switcher());
  await userEvent.click(screen.getByRole('option', { name: new RegExp(m) }));
}
const nav = async (label: string) => { await userEvent.click(screen.getAllByRole('button', { name: new RegExp(`^${label}$`) })[0]!); };
const monthRequests = () => sent.filter((s) => /(periodId|from|to)=/.test(s));
/** The Journal step is where the cockpit's journal light sends the user (the step rail only goes back). */
async function openJournal() {
  await userEvent.click(screen.getByText('Step-by-step close flow'));
  await userEvent.click(await screen.findByRole('button', { name: 'Resolve →' }));
}
const redLight = (m: string, key: string, over: Record<string, unknown> = {}) => on('GET', q('/close-cockpit', m), json(cockpit(m, {
  // closeable stays true: a test that expects the lock off must have the month as the only thing switching it off.
  lights: [{ key, status: 'red', label: `${tag(m)} light`, real: true }], ...over,
})));
const redJournalLight = (m: string) => redLight(m, 'je');
/** The Review step is where the cockpit's classification light sends the user. */
async function openReview() {
  await userEvent.click(screen.getByText('Step-by-step close flow'));
  await userEvent.click(await screen.findByRole('button', { name: 'Resolve →' }));
  await screen.findByRole('button', { name: 'Approve' });
}

async function open() {
  script();
  const view = await openShell();
  await screen.findByRole('button', { name: /^Accounting month:/ });
  return view;
}

// ---------- choosing the month ----------

describe('which month', () => {
  it('the active month is chosen on first load, and nothing asks for another', async () => {
    await open();
    expect(switcher()).toHaveAccessibleName('Accounting month: 2026-06 · Active');
    await screen.findByText('TAG06 light');
    expect(monthRequests().length).toBeGreaterThan(0);
    expect(monthRequests().filter((s) => !s.includes('2026-06'))).toEqual([]);
  });

  it('the choice survives a reload', async () => {
    const view = await open();
    await switchTo('2026-05');
    view.unmount();
    appQueryClient.clear();
    await openShell();
    await screen.findByRole('button', { name: 'Accounting month: 2026-05 · Locked' });
  });

  it('a stored month the company does not have falls back to the active one and is dropped', async () => {
    sessionStorage.setItem('tally.period.e1', '2019-01');
    await open();
    expect(switcher()).toHaveAccessibleName('Accounting month: 2026-06 · Active');
    expect(sessionStorage.getItem('tally.period.e1')).toBeNull();
    expect(sent.filter((s) => s.includes('2019-01'))).toEqual([]);
  });

  it('a month chosen in one company is not the other company’s', async () => {
    on('GET', /^\/entities$/, json({ entities: [COMPANY, { ...COMPANY, id: 'e2', displayName: 'Beta' }] }));
    script();
    renderApp();
    await userEvent.selectOptions(await screen.findByLabelText('Company'), 'e1');
    await screen.findByRole('button', { name: /^Accounting month:/ });
    await switchTo('2026-05');
    await userEvent.selectOptions(screen.getByLabelText('Company'), 'e2');
    await screen.findByRole('button', { name: 'Accounting month: 2026-06 · Active' });
    // And each keeps its own on the way back.
    await userEvent.selectOptions(screen.getByLabelText('Company'), 'e1');
    await screen.findByRole('button', { name: 'Accounting month: 2026-05 · Locked' });
  });
});

// ---------- every workspace follows ----------

const WORKSPACES: Array<[string, string, RegExp, (m: string) => unknown, (m: string) => string]> = [
  ['Close', '/close-cockpit', q('/close-cockpit', '2026-06'), (m) => cockpit(m), (m) => `${tag(m)} light`],
  ['Exceptions', '/exceptions', q('/exceptions', '2026-06'), (m) => ({ ...exceptionsBody([exception(m)]), summary: { open: Number(m.slice(5)), blocking: 0, byCategory: {} } }), (m) => `${Number(m.slice(5))} open`],
  ['Audit', '/events', q('/events', '2026-06'), (m) => ({ events: [event(m, 'AUTO')] }), (m) => tag(m)],
  ['Reconciliation', '/reconciliation', q('/reconciliation', '2026-06'), (m) => recon([reconRow(m)]), (m) => tag(m)],
  ['Export', '/journal', q('/journal', '2026-06'), (m) => ({ journal: [journalEntry(m)] }), () => 'Preview'],
  ['Policy', '/journal', q('/journal', '2026-06'), (m) => ({ journal: [journalEntry(m)] }), () => 'Active Policy'],
  ['Reports', '/trial-balance', /\/trial-balance\?from=2026-06&to=2026-06$/, (m) => trialBalance(m), (m) => `${tag(m)}-tb`],
];

describe('every workspace shows the chosen month', () => {
  it.each(WORKSPACES)('%s: the chosen month’s data after a switch', async (label, _path, _june, _body, marker) => {
    await open();
    await nav(label);
    await waitFor(() => expect(main().textContent).toContain(marker('2026-06')));
    const before = monthRequests().length;
    await switchTo('2026-07');
    await waitFor(() => expect(monthRequests().length).toBeGreaterThan(before));
    await waitFor(() => expect(main().textContent).toContain(label === 'Export' ? '2026-07' : marker('2026-07')));
    expect(monthRequests().slice(before).filter((s) => !s.includes('2026-07') && !s.includes('policy'))).toEqual([]);
    expect(main().textContent).not.toContain(tag('2026-06'));
  });

  it.each(WORKSPACES)('%s: an answer for the month left behind that arrives late is never shown', async (label, _path, june, body, marker) => {
    script();
    const late = held(body('2026-06'));
    on('GET', june, late.reply);
    await openShell();
    await screen.findByRole('button', { name: /^Accounting month:/ });
    await nav(label);
    await waitFor(() => expect(sent.some((s) => june.test(s.slice(4)))).toBe(true));
    // May's journal is empty here, so that a June one shown by mistake would be seen (Export, Policy).
    on('GET', q('/journal', '2026-05'), json({ journal: [] }));
    await switchTo('2026-05');
    const may = label === 'Export' ? '2026-05 has no journal entries.' : marker('2026-05');
    await waitFor(() => expect(main().textContent).toContain(may));
    await late.release();
    expect(main().textContent).toContain(may);
    expect(main().textContent).not.toContain(tag('2026-06'));
  });

  it('a half-filled price form is empty after the switch', async () => {
    await open();
    const price = await screen.findByRole('textbox', { name: 'price (USD)' });
    await userEvent.type(price, '3.25');
    await switchTo('2026-07');
    await screen.findByText('TAG07 light');
    expect(screen.getByRole('textbox', { name: 'price (USD)' })).toHaveValue('');
    // The date is bounded by the month's own row, not computed from its id.
    const date = screen.getByLabelText('price as-of date');
    expect(date).toHaveValue('2026-07-31');
    expect(date).toHaveAttribute('min', '2026-07-01');
  });

  // The same wallet and coin exist in both months: an open row or an assembled file must not carry over.
  it('an open reconciliation row is closed after the switch', async () => {
    await open();
    on('GET', q('/reconciliation', '2026-05'), json(recon([reconRow('2026-05', { coinType: '0xbeef::coin::SAME', symbol: 'SAME' })])));
    on('GET', q('/reconciliation', '2026-06'), json(recon([reconRow('2026-06', { coinType: '0xbeef::coin::SAME', symbol: 'SAME' })])));
    await nav('Reconciliation');
    await userEvent.click(await screen.findByText('SAME'));
    expect(screen.getByText(/Opening balance/)).toBeInTheDocument();
    await switchTo('2026-05');
    await screen.findByText('SAME');
    expect(screen.queryByText(/Opening balance/)).toBeNull();
  });

  it('an export assembled for one month is gone after the switch', async () => {
    await open();
    const balanced = journalEntry('2026-06');
    balanced.je.lines.push({ ...balanced.je.lines[0]!, side: 'CREDIT' });
    on('GET', q('/journal', '2026-06'), json({ journal: [balanced] }));
    await nav('Export');
    await userEvent.click(await screen.findByRole('button', { name: /preview/i }));
    await screen.findByTestId('draft-card');
    await switchTo('2026-05');
    await screen.findByRole('button', { name: /preview/i });
    expect(screen.queryByTestId('draft-card')).toBeNull();
  });

  it('focus stays on the switcher, and the switch is announced', async () => {
    await open();
    expect(screen.queryByText(/^Showing /)).toBeNull();
    await switchTo('2026-05');
    expect(switcher()).toHaveFocus();
    expect(await screen.findByText('Showing 2026-05 · Locked')).toHaveAttribute('role', 'status');
  });
});

// ---------- a month still loading, failed or empty ----------

describe('before and without an answer', () => {
  it.each([
    ['Exceptions', '/exceptions', 'Loading exceptions…', 'Could not load exceptions.'],
    ['Audit', '/events', 'Loading events…', 'Could not load events.'],
  ])('%s shows its own loading and failure lines, never an empty text', async (label, path, loading, failed) => {
    await open();
    const late = held(exceptionsBody([]));
    on('GET', q(path, '2026-07'), late.reply);
    await nav(label);
    await switchTo('2026-07');
    expect(await screen.findByText(loading)).toBeInTheDocument();
    expect(screen.queryByText(/Clear seas|No exceptions in|No transactions in/)).toBeNull();
    on('GET', q(path, '2026-05'), envelope(500, 'BOOM'));
    await switchTo('2026-05');
    await screen.findByText(failed);
    expect(screen.queryByText(/Clear seas|No exceptions in|No transactions in/)).toBeNull();
    on('GET', q(path, '2026-05'), json(label === 'Audit' ? { events: [event('2026-05', 'AUTO')] } : exceptionsBody([exception('2026-05')])));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText(failed)).toBeNull());
  });

  it('empty months say what kind of month they are', async () => {
    await open();
    for (const m of ['2026-05', '2026-07']) {
      on('GET', q('/exceptions', m), json(exceptionsBody([])));
      on('GET', q('/events', m), json({ events: [] }));
      on('GET', q('/reconciliation', m), json(recon([])));
    }
    await nav('Exceptions');
    await switchTo('2026-05');
    await screen.findByText('No exceptions in 2026-05');
    await switchTo('2026-07');
    await screen.findByText('No exceptions in 2026-07 so far');
    await nav('Audit');
    await screen.findByText('They appear here once they are ingested.');
    await switchTo('2026-05');
    await screen.findByText('The month was locked without any.');
    await nav('Reconciliation');
    await screen.findByText('Nothing to reconcile in 2026-05');
  });

  it('no screen reads a list for all months at once', async () => {
    await open();
    for (const [label] of WORKSPACES) {
      await nav(label);
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    }
    expect(sent.filter((s) => /\/(events|journal|review-queue|reconciliation|exceptions|lots|trial-balance|roll-forward)$/.test(s))).toEqual([]);
  });
});

// ---------- the list cannot be read ----------

describe('without the month list', () => {
  it('says so, mounts no workspace and asks for no month; Try again recovers and focuses the title', async () => {
    script();
    on('GET', /\/periods$/, envelope(500, 'BOOM'));
    await openShell();
    await screen.findByText('Could not load the accounting months.');
    expect(screen.queryByRole('button', { name: /^Accounting month:/ })).toBeNull();
    expect(screen.queryByText('Step-by-step close flow')).toBeNull();
    await nav('Settings');
    expect(screen.queryByRole('heading', { name: 'Members' })).toBeNull();
    expect(monthRequests()).toEqual([]);
    expect(sent.filter((s) => /\/(exceptions|events|journal|reconciliation|close-cockpit|members)/.test(s))).toEqual([]);

    const late = held(periodsBody());
    on('GET', /\/periods$/, late.reply);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByRole('button', { name: 'Trying again…' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^Accounting month:/ })).toBeNull();
    await late.release();
    await screen.findByRole('heading', { name: 'Members' });
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  it('a list whose active month is not in it is unreadable, not a reason to pick one', async () => {
    script();
    on('GET', /\/periods$/, json(periodsBody([APRIL, MAY], '2026-06')));
    await openShell();
    await screen.findByText('Could not load the accounting months.');
    expect(monthRequests()).toEqual([]);
  });
});

// ---------- months that are not the active one ----------

describe('a locked month', () => {
  it('no posting, revaluation, lock or price control can be used, and says why', async () => {
    await open();
    redJournalLight('2026-05');
    on('GET', q('/events', '2026-05'), json({ events: [event('2026-05', 'APPROVED')] }));
    on('GET', q('/exceptions', '2026-05'), json(exceptionsBody([])));
    await switchTo('2026-05');
    await screen.findByText('TAG05 light');
    expect(document.getElementById('period-notice')).toHaveTextContent('2026-05 is locked');
    await screen.findByText('No revaluable positions in 2026-05.'); // the trial is in: that is not what holds Run back
    expect(screen.getByRole('button', { name: 'Run revaluation' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Run revaluation' })).toHaveAccessibleDescription('2026-05 is locked');
    expect(screen.getByRole('button', { name: 'Period locked' })).toBeDisabled();
    expect(screen.queryByRole('textbox', { name: 'price (USD)' })).toBeNull();
    expect(screen.queryByText(/controls ready/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Reopen…' })).toBeInTheDocument();
    await openJournal();
    const post = await screen.findByRole('button', { name: 'Run rules → post 1 more event' });
    expect(post).toBeDisabled();
    expect(post).toHaveAccessibleDescription('2026-05 is locked');
  });

  it('that is not anchored still takes exception, proposal and reconciliation decisions, but no type approval', async () => {
    await open();
    on('GET', q('/exceptions', '2026-05'), json(exceptionsBody([inReview('2026-05')])));
    await switchTo('2026-05');
    await nav('Exceptions');
    await userEvent.click(await screen.findByRole('button', { name: /Classify review/ }));
    expect(document.getElementById('period-notice')).toBeNull();
    expect(screen.getByRole('button', { name: 'Dismiss…' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Defer' })).toBeEnabled();
    const approve = screen.getByRole('button', { name: 'Approve' });
    expect(screen.getByRole('textbox', { name: 'Final event type' })).toHaveValue('DIGITAL_ASSET_RECEIPT');
    expect(approve).toBeDisabled();
    expect(approve).toHaveAccessibleDescription('2026-05 is locked');
    await nav('Reconciliation');
    await userEvent.click(await screen.findByText('TAG05'));
    expect(screen.getByRole('button', { name: 'Resolve' })).toBeEnabled();
  });

  it('that is not anchored still takes a proposal decision', async () => {
    await open();
    on('GET', /\/triage\/proposals$/, json({ proposals: [proposal('2026-05')] }));
    await switchTo('2026-05');
    await nav('Exceptions');
    await userEvent.click(await screen.findByRole('button', { name: /Rule failed/ }));
    expect(screen.getByRole('button', { name: /^Accept —/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reject…' })).toBeEnabled();
  });

  it('the Review step’s Approve is off and says why', async () => {
    script();
    redLight('2026-05', 'classification');
    await openShell();
    await screen.findByRole('button', { name: /^Accounting month:/ });
    await switchTo('2026-05');
    await screen.findByText('TAG05 light');
    await openReview();
    expect(screen.getByRole('textbox', { name: 'Final event type' })).toHaveValue('DIGITAL_ASSET_RECEIPT');
    const approve = screen.getByRole('button', { name: 'Approve' });
    expect(approve).toBeDisabled();
    expect(approve).toHaveAttribute('title', '2026-05 is locked');
    expect(approve).toHaveAccessibleDescription('2026-05 is locked');
  });

  it('that is anchored is read-only for decisions', async () => {
    await open();
    on('GET', q('/exceptions', '2026-04'), json(exceptionsBody([exception('2026-04')])));
    on('GET', q('/reconciliation', '2026-04'), json(recon([reconRow('2026-04')])));
    on('GET', q('/events', '2026-04'), json({ events: [] }));
    on('GET', q('/journal', '2026-04'), json({ journal: [] }));
    on('GET', /\/triage\/proposals$/, json({ proposals: [proposal('2026-04')] }));
    await switchTo('2026-04');
    await nav('Exceptions');
    await userEvent.click(await screen.findByRole('button', { name: /Rule failed/ }));
    expect(screen.getByText(/Period anchored — exceptions are informational/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Resolve|Defer|Dismiss…)$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^(Accept —|Reject…)/ })).toBeNull();
    await nav('Reconciliation');
    await userEvent.click(await screen.findByText('TAG04'));
    expect(screen.getByText(/reconciliation read-only/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Resolve|Defer|Dismiss)$/ })).toBeNull();
  });
});

describe('a future month', () => {
  it('no posting, revaluation or lock; the price form stays; no trial valuation is asked for', async () => {
    await open();
    // A reopen on record would bring the Reopen card up, were the month not a future one.
    redLight('2026-07', 'je', { reopenCount: 1 });
    await switchTo('2026-07');
    await screen.findByText('TAG07 light');
    expect(document.getElementById('period-notice')).toHaveTextContent('Close 2026-06 first');
    expect(screen.getByRole('button', { name: 'Run revaluation' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Run revaluation' })).toHaveAccessibleDescription('Close 2026-06 first');
    // No trial is asked for, so it is off either way: the month must still be the reason given.
    expect(screen.getByRole('button', { name: 'Run revaluation' })).toHaveAttribute('title', 'Close 2026-06 first');
    expect(screen.queryByRole('button', { name: 'Preview revaluation' })).toBeNull();
    expect(screen.queryByText('No preview yet.')).toBeNull();
    expect(sent.filter((s) => s.includes('revaluation/preview?periodId=2026-07'))).toEqual([]);
    expect(screen.getByRole('button', { name: 'Lock the period' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Lock the period' })).toHaveAccessibleDescription('Close 2026-06 first');
    expect(screen.queryByText(/Locked out by/)).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Reopen' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reopen…' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Save price' })).toBeEnabled();
    await openJournal();
    expect(await screen.findByRole('button', { name: 'Run rules → post 1 more event' })).toBeDisabled();
  });

  it('exception and reconciliation decisions are hidden, a proposal cannot be decided, and Go to returns', async () => {
    await open();
    on('GET', /\/triage\/proposals$/, json({ proposals: [proposal('2026-07')] }));
    await switchTo('2026-07');
    await nav('Exceptions');
    await userEvent.click(await screen.findByRole('button', { name: /Rule failed/ }));
    expect(screen.getByRole('button', { name: /^Accept —/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reject…' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^(Resolve|Defer|Dismiss…)$/ })).toBeNull();
    await nav('Reconciliation');
    await userEvent.click(await screen.findByText('TAG07'));
    expect(screen.queryByRole('button', { name: /^(Resolve|Defer|Dismiss)$/ })).toBeNull();
    expect(screen.getAllByText('Close 2026-06 first').length).toBeGreaterThan(1);
    await userEvent.click(screen.getByRole('button', { name: 'Go to 2026-06' }));
    expect(switcher()).toHaveAccessibleName('Accounting month: 2026-06 · Active');
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  });
});

describe('a future month takes a type approval', () => {
  it('in Exceptions', async () => {
    await open();
    on('GET', q('/exceptions', '2026-07'), json(exceptionsBody([inReview('2026-07')])));
    await switchTo('2026-07');
    await nav('Exceptions');
    await userEvent.click(await screen.findByRole('button', { name: /Classify review/ }));
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('in the Review step', async () => {
    script();
    redLight('2026-07', 'classification');
    await openShell();
    await screen.findByRole('button', { name: /^Accounting month:/ });
    await switchTo('2026-07');
    await screen.findByText('TAG07 light');
    await openReview();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
  });
});

// ---------- the active month ----------

describe('the active month', () => {
  // The same fixtures as the locked and future cases: here they enable the controls, so there only the month stops them.
  it('can be revalued and locked', async () => {
    await open();
    await screen.findByText('No revaluable positions in 2026-06.');
    expect(screen.getByRole('button', { name: 'Run revaluation' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Lock the period' })).toBeEnabled();
  });

  it('that has not ended cannot be locked, and says from when', async () => {
    script();
    on('GET', /\/periods$/, json(periodsBody([APRIL, MAY, { ...JUNE, ended: false }, JULY])));
    await openShell();
    await screen.findByText('All controls ready. 2026-06 can be locked after 2026-06-30.');
    const lock = screen.getByRole('button', { name: 'Lock the period' });
    expect(lock).toBeDisabled();
    expect(lock).toHaveAccessibleDescription('2026-06 can be locked after 2026-06-30.');
  });

  it('with a journal and events left still offers posting, and the cockpit reads again afterwards', async () => {
    script();
    redJournalLight('2026-06');
    // Before the app opens: the close flow's first step already reads the events.
    on('GET', q('/events', '2026-06'), json({ events: [event('2026-06', 'AUTO', 'a'), event('2026-06', 'APPROVED', 'b'), event('2026-06', 'POSTED', 'c')] }));
    on('GET', q('/exceptions', '2026-06'), json(exceptionsBody([])));
    await openShell();
    await screen.findByRole('button', { name: /^Accounting month:/ });
    on('POST', /\/run-rules$/, json({ posted: 1, skipped: 1, journal: [] }));
    await openJournal();
    const post = await screen.findByRole('button', { name: 'Run rules → post 2 more events' });
    const reads = () => sent.filter((s) => s.includes('/close-cockpit?periodId=2026-06')).length;
    const before = reads();
    await userEvent.click(post);
    await screen.findByText('Posted 1 · skipped 1. Skipped events are listed under Exceptions.');
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it('does not count an event whose rules failure was dismissed; a deferred one still counts', async () => {
    script();
    redJournalLight('2026-06');
    await openShell();
    await screen.findByRole('button', { name: /^Accounting month:/ });
    const rules = (id: string, state: string) => exception('2026-06', { exceptionId: `RULES_FAILED:${id}`, eventId: id, disposition: { state, reasonCode: 'OTHER', decidedBy: 'x', decidedAt: 0 } });
    on('GET', q('/events', '2026-06'), json({ events: [event('2026-06', 'AUTO', 'a'), event('2026-06', 'AUTO', 'b'), event('2026-06', 'AUTO', 'c')] }));
    on('GET', q('/exceptions', '2026-06'), json(exceptionsBody([rules('a', 'dismissed'), rules('b', 'resolved'), rules('c', 'deferred')])));
    await openJournal();
    await screen.findByRole('button', { name: 'Run rules → post 1 more event' });
  });

  it('a refusal from another tab’s lock shows the server’s message and reads the months again', async () => {
    script();
    redJournalLight('2026-06');
    await openShell();
    await screen.findByRole('button', { name: /^Accounting month:/ });
    on('POST', /\/run-rules$/, envelope(409, 'PERIOD_LOCKED', 'period 2026-06 is locked; reopen it first'));
    await openJournal();
    const lists = () => sent.filter((s) => s.endsWith('/periods')).length;
    const before = lists();
    await userEvent.click(await screen.findByRole('button', { name: /^Run rules/ }));
    await screen.findByText('period 2026-06 is locked; reopen it first');
    await waitFor(() => expect(lists()).toBeGreaterThan(before));
  });

  it('shows an exception reason it has never heard of as the server wrote it', async () => {
    await open();
    const reason = 'ARRIVAL_INTO_LOT_BEING_SOLD: lot L-1 is being sold in this month';
    on('GET', q('/exceptions', '2026-06'), json(exceptionsBody([exception('2026-06', { reason })])));
    await nav('Exceptions');
    await userEvent.click(await screen.findByRole('button', { name: /Rule failed/ }));
    expect(screen.getByText(reason)).toBeInTheDocument();
  });

  it('offers no Resolve while the event is still in review', async () => {
    await open();
    on('GET', q('/exceptions', '2026-06'), json(exceptionsBody([exception('2026-06', { category: 'CLASSIFY_REVIEW', exceptionId: 'CLASSIFY_REVIEW:TAG06' })])));
    await nav('Exceptions');
    await userEvent.click(await screen.findByRole('button', { name: /Classify review/ }));
    expect(screen.queryByRole('button', { name: 'Resolve' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Defer' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Dismiss…' })).toBeEnabled();
  });

  it('a coin without a statement that nets to zero gets the controls', async () => {
    await open();
    await nav('Reconciliation');
    await userEvent.click(await screen.findByText('TAG06'));
    expect(screen.queryByText('Books balanced ⚖')).toBeNull();
    expect(screen.getAllByText('No statement').length).toBeGreaterThan(0);
    for (const name of ['Resolve', 'Defer', 'Dismiss']) expect(screen.getByRole('button', { name })).toBeEnabled();
  });
});

// ---------- after an approved reopen ----------

describe('after approving a reopen', () => {
  const request = (status: 'OPEN' | 'APPROVED') => ({
    requests: [{
      id: 'r1', periodId: '2026-05', status, reasonCode: 'ERROR_CORRECTION', restatementReason: 'misposted lot', affectedAmountEstimate: null,
      requestedBy: 'two@x.co', requestedAt: 0, decidedBy: status === 'OPEN' ? null : 'me@x.co', decidedAt: status === 'OPEN' ? null : 1,
      separation: status === 'OPEN' ? null : 'SEPARATED', membersRemovedSinceLock: status === 'OPEN' ? null : [], membersJoinedSinceLock: status === 'OPEN' ? null : [],
    }],
    viewer: { isRequester: false, approvalWouldBe: status === 'OPEN' ? 'SEPARATED' : null, joinedSinceLock: [] },
  });
  const reopened = periodsBody([APRIL, { ...MAY, status: 'ACTIVE' }, { ...JUNE, status: 'FUTURE' }, JULY], '2026-05');

  // react-query settles a refetch before it tells React about the answer. The delay is widened here so that a card
  // which stops being busy in that gap is seen every time, not once in a dozen runs.
  beforeEach(() => { notifyManager.setScheduler((run) => { setTimeout(run, 30); }); });
  afterEach(() => { notifyManager.setScheduler(defaultScheduler); });

  // WHY: the card must not offer to reopen the month it has just reopened while the screen still reads it as locked.
  it.each(['cockpit', 'month list'])('Reopen… is not offered before both re-reads are in (the %s answers first)', async (first) => {
    await open();
    on('GET', q('/period/reopen-requests', '2026-05'), json(request('OPEN')));
    await switchTo('2026-05');
    await screen.findByRole('button', { name: 'Approve & reopen' });
    setActionSigner(async () => ({ signature: 's', address: 'a' }));
    const lateCockpit = held(cockpit('2026-05', { status: 'OPEN', reopenCount: 1 }));
    const lateList = held(reopened);
    on('POST', /\/reopen-requests\/r1\/approve$/, () => {
      on('GET', q('/period/reopen-requests', '2026-05'), json(request('APPROVED')));
      on('GET', q('/close-cockpit', '2026-05'), lateCockpit.reply);
      on('GET', /\/periods$/, lateList.reply);
      return new Response(JSON.stringify({ nonce: 'n', statement: 's' }));
    });
    await userEvent.click(screen.getByRole('button', { name: 'Approve & reopen' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Sign and approve' }));
    await screen.findByText('Period reopened.');
    const offered = () => screen.queryByRole('button', { name: 'Reopen…' });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(offered()).toBeNull();
    // Any read of the cockpit started from here on is answered later still: one begun while the awaited one is
    // pending must not let the card go on with the answer the screen will ignore.
    const laterCockpit = held(cockpit('2026-05', { status: 'OPEN', reopenCount: 1 }));
    on('GET', q('/close-cockpit', '2026-05'), laterCockpit.reply);
    // Long enough for the delayed notification, so the screen has each answer before the next is given.
    const onScreen = () => act(async () => { await new Promise((r) => setTimeout(r, 80)); });
    await (first === 'cockpit' ? lateCockpit : lateList).release();
    await onScreen();
    expect(offered()).toBeNull();
    await (first === 'cockpit' ? lateList : lateCockpit).release();
    expect(offered()).toBeNull(); // at once: the card must not be idle before the screen has the answers
    await onScreen();
    expect(offered()).toBeNull();
    await laterCockpit.release();
    await screen.findByRole('button', { name: 'Accounting month: 2026-05 · Active' });
    expect(document.querySelector('.period-ribbon .status-chip')).toHaveTextContent('Active');
    expect(offered()).toBeNull();
  });
});

// ---------- after locking ----------

describe('after locking a month', () => {
  const lockedJune = periodsBody([APRIL, MAY, { ...JUNE, status: 'LOCKED' }, { ...JULY, status: 'ACTIVE' }], '2026-07');

  async function lock(listAfter: Reply) {
    await open();
    setActionSigner(async () => ({ signature: 's', address: 'a' }));
    on('POST', /\/period\/lock$/, () => {
      on('GET', /\/periods$/, listAfter);
      on('GET', q('/close-cockpit', '2026-06'), json(cockpit('2026-06', { status: 'LOCKED' })));
      return new Response(JSON.stringify({ nonce: 'n', statement: 's' }));
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Lock the period' }));
  }

  it('keeps the month on screen and offers the next one', async () => {
    await lock(json(lockedJune));
    const offer = await screen.findByText('2026-06 is locked.');
    expect(offer).toHaveFocus();
    expect(switcher()).toHaveAccessibleName('Accounting month: 2026-06 · Locked');
    // One way out on screen, beside the button that was pressed.
    expect(document.getElementById('period-notice')).toHaveTextContent('2026-06 is locked');
    expect(screen.getAllByRole('button', { name: 'Go to 2026-07' })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Go to 2026-07' }));
    await screen.findByText('TAG07 light');
    expect(switcher()).toHaveAccessibleName('Accounting month: 2026-07 · Active');
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
    expect(screen.queryByText('2026-06 is locked.')).toBeNull();
  });

  it('Dismiss removes the offer and leaves the month', async () => {
    await lock(json(lockedJune));
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('2026-06 is locked.')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
    expect(switcher()).toHaveAccessibleName('Accounting month: 2026-06 · Locked');
  });

  it('when the list cannot be read again, says so and retries', async () => {
    await lock(envelope(500, 'BOOM'));
    await screen.findByText('2026-06 is locked. The month list could not be refreshed.', {}, { timeout: 5000 });
    expect(screen.queryByRole('button', { name: /^Go to \d{4}-\d{2}/ })).toBeNull();
    // The list already known stays in the switcher.
    expect(switcher()).toBeInTheDocument();
    on('GET', /\/periods$/, json(lockedJune));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('button', { name: 'Go to 2026-07' });
    expect(crashed()).toBeNull();
  });
});
