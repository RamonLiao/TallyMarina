// WHY: every screen that printed a 66-character address or coin type now shows the short form. On each of them the
// whole value must stay reachable (screen reader text, Copy, or a title on a clickable row), never as visible text.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import * as endpoints from '../api/endpoints';
import type { EntityDTO, OnboardingDTO, ReconRowDTO } from '../api/types';
import { EntityProvider, useEntityCtx } from '../app/EntityContext';
import { ClassifyStep } from '../steps/ClassifyStep';
import { PriceEntryForm } from '../workspaces/close/PriceEntryForm';
import { PriceHistoryCard } from '../workspaces/close/PriceHistoryCard';
import { AssetRegistryPanel } from '../workspaces/onboarding/AssetRegistryPanel';
import { SourceTable } from '../workspaces/onboarding/SourceTable';
import { ReconDetail } from '../workspaces/recon/ReconDetail';
import { ReconTable } from '../workspaces/recon/ReconTable';
import { RollForwardTable } from '../workspaces/reports/RollForwardTable';
import { periodsBody } from './periodFixtures';

vi.mock('../data/useChainBalance', () => ({ useChainBalance: () => ({ state: 'idle' }) }));
vi.mock('../data/usePersonalWalletOwnership', () => ({ usePersonalWalletOwnership: () => ({ account: null, status: 'idle', verify: vi.fn() }) }));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const PKG = `0x9a52${'ab'.repeat(28)}d74b`;
const COIN = `${PKG}::usdc::USDC`;
const SHORT_COIN = '0x9a52…d74b::usdc::USDC';
const WALLET = `0x1a2b${'cd'.repeat(28)}3c1d`;
const SHORT_WALLET = '0x1a2b…3c1d';

/** What the eye reads: the screen reader copy and option values are not on screen. */
function visible(el: Element): string {
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll('.sr-only').forEach((n) => n.remove());
  return copy.textContent ?? '';
}
/** The whole value is still there for a screen reader, and Copy hands it over. */
async function reachable(value: string, button: string) {
  const u = userEvent.setup();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const text = screen.getAllByText(value)[0]!;
  expect(text).toHaveClass('sr-only');
  await u.click(within(text.parentElement!).getByRole('button', { name: button }));
  expect(writeText).toHaveBeenCalledWith(value);
}

it('price history', async () => {
  vi.spyOn(endpoints, 'getPrices').mockResolvedValue([{ id: 'p1', coinType: COIN, asOf: '2026-06-30', priceMinor: '150', quoteCurrency: 'USD', source: 'manual', level: 'LEVEL_2', createdAt: '2026-07-01', superseded: false } as never]);
  const { container } = render(<PriceHistoryCard entityId="e1" />);
  await screen.findByText(SHORT_COIN);
  expect(visible(container)).not.toContain(PKG);
  expect(visible(container)).toContain('as of 2026-06-30 · 1.50 USD · manual · LEVEL_2');
  await reachable(COIN, 'Copy coin type');
});

it('price entry: the option is text with the short type, and the chosen asset can be read and copied before a price is entered', async () => {
  const other = `0xbbbb${'0'.repeat(56)}2222::usdc::USDC`;
  const asset = (coinType: string) => ({ coinType, symbol: 'USDC', decimals: 6 }) as never;
  const { container } = render(<PriceEntryForm entityId="e1" period={periodsBody().periods[2]} assets={[asset(COIN), asset(other)]} onSaved={() => {}} />);
  expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([`USDC — ${SHORT_COIN}`, 'USDC — 0xbbbb…2222::usdc::USDC']);
  expect(screen.getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual([COIN, other]);
  await screen.findByText(SHORT_COIN);
  expect(visible(container)).not.toContain(PKG);
  await reachable(COIN, 'Copy coin type');
  await userEvent.selectOptions(screen.getByLabelText('price asset'), other);
  expect(screen.getByText(other)).toHaveClass('sr-only');
});

it('roll-forward coin column', async () => {
  const row = { coinType: COIN, openingFvMinor: '1', additionsMinor: '0', disposalsMinor: '0', gainsMinor: '0', lossesMinor: '0', closingFvMinor: '1', identityOk: true };
  const { container } = render(<RollForwardTable data={{ notApplicable: false, rows: [row], tbTie: null } as never} />);
  expect(visible(container)).not.toContain(PKG);
  expect(screen.getByText(SHORT_COIN)).toBeInTheDocument();
  await reachable(COIN, 'Copy coin type');
});

it('classify: the amount is unchanged, the coin is short, a missing coin stays a dash', async () => {
  const entity: EntityDTO = { id: 'e1', displayName: 'E', chainObjectId: '0x1', originalPackageId: '0x3' };
  const event = (id: string, normalized: Record<string, unknown>) => ({ id, entityId: 'e1', status: 'INGESTED' as const, normalized, ai: null, final: null, routing: null });
  vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody());
  vi.spyOn(endpoints, 'listEvents').mockResolvedValue([event('ev-1', { amount: '5000000000', coinType: COIN }), event('ev-2', { amount: '7' })]);
  function Seed() {
    const { setEntity } = useEntityCtx();
    useEffect(() => { setEntity(entity); }, [setEntity]);
    return <ClassifyStep />;
  }
  const { container } = render(<QueryClientProvider client={new QueryClient()}><EntityProvider><Seed /></EntityProvider></QueryClientProvider>);
  await screen.findByText(SHORT_COIN);
  expect(visible(container)).not.toContain(PKG);
  expect(visible(container)).toContain('5000000000');
  expect(screen.getByText(/^7 —$/)).toBeInTheDocument();
  await reachable(COIN, 'Copy coin type');
});

const reconRow = {
  wallet: WALLET, coinType: COIN, decimals: 6, symbol: 'USDC', assetSource: 'chain', unregisteredAsset: false, statement: 'MOCK',
  precision: null, openingMinor: '0', movementMinor: '0', computedMinor: '0', statementMinor: '0', breakMinor: '0',
  thresholdMinor: '1', material: false, control: { debitMinor: '0', creditMinor: '0', legs: 0 },
  provenance: { computed: 'book', statement: 'mock', chain: 'n/a' }, disposition: null,
} as unknown as ReconRowDTO;

it('recon detail heading', async () => {
  const { container } = render(<ReconDetail entityId="e1" periodId="2026-06" row={reconRow} realWallet={null} anchored={false} onDisposed={() => {}} />);
  const heading = container.querySelector('h3')!;
  expect(visible(heading)).toBe(`USDC${SHORT_COIN} · ${SHORT_WALLET}`);
  await reachable(COIN, 'Copy coin type');
  await reachable(WALLET, 'Copy wallet');
});

it('recon table: short text with the whole value in title, and no control of its own in the clickable row', () => {
  const { container } = render(<ReconTable rows={[reconRow]} selectedKey={null} onSelect={() => {}} />);
  expect(visible(container)).not.toContain(PKG);
  expect(screen.getByTitle(WALLET)).toHaveTextContent(SHORT_WALLET);
  expect(screen.getByTitle(COIN)).toHaveTextContent(/^USDC$/);
  expect(screen.queryByRole('button')).toBeNull();
});

it('asset registry: list, probe result and CoinMetadata id', async () => {
  const META = `0x5656${'00'.repeat(28)}7777`;
  const row = { entityId: 'e1', coinType: COIN, decimals: 6, symbol: 'USDC', displayName: 'USDC', source: 'chain', chainObjectId: META, metadataCapState: 'DELETED', fetchedAt: 'x', decidedBy: null, reason: null, createdAt: 'x' };
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => ({
    ok: true, status: init?.method === 'POST' ? 201 : 200, text: async () => JSON.stringify(init?.method === 'POST' ? row : { assets: [row] }),
  })));
  const { container } = render(<AssetRegistryPanel entityId="e1" />);
  await screen.findByText(SHORT_COIN);
  expect(visible(container)).not.toContain(PKG);
  await reachable(COIN, 'Copy coin type');
  await userEvent.type(screen.getByLabelText(/coin type/i, { selector: 'input' }), COIN);
  await userEvent.click(screen.getByRole('button', { name: 'Probe' }));
  const hit = await screen.findByTestId('ar-chain-hit');
  expect(visible(hit)).toContain(SHORT_COIN);
  expect(visible(hit)).toContain('0x5656…7777');
  expect(visible(container)).not.toContain(PKG);
  expect(visible(container)).not.toContain(META);
  await reachable(META, 'Copy object id');
});

it('wallet sources: Copy is a real control, the cell no longer copies on a hidden click', async () => {
  const listed = `0x2222${'ef'.repeat(28)}4444`;
  const data = {
    entity: { id: 'e1' }, unlistedVerified: [{ wallet: listed }],
    sources: [{ wallet: WALLET, eventCount: 3, isDemoOwned: true, ownership: { verified: false } }],
  } as unknown as OnboardingDTO;
  const u = userEvent.setup();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const { container } = render(<SourceTable data={data} onVerified={() => {}} />);
  expect(visible(container)).toContain(`${SHORT_WALLET} (you)`);
  expect(visible(container)).not.toContain(WALLET);
  await u.click(screen.getByText(SHORT_WALLET).closest('td')!);
  expect(writeText).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Copy wallet' })).toHaveLength(2));
  await reachable(WALLET, 'Copy wallet');
  await reachable(listed, 'Copy wallet');
});
