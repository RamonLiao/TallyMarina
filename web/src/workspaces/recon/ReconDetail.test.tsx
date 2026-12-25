// web/src/workspaces/recon/ReconDetail.test.tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { stubSignedServer, cleanupSignedServer } from '../../test/signedFetchHarness';
import { setActionSigner } from '../../api/client';
import { ReconDetail } from './ReconDetail';
import type { ReconRowDTO } from '../../api/types';

vi.mock('../../data/useChainBalance', () => ({ useChainBalance: () => ({ state: 'live', balanceMinor: '5000000000' }) }));

const row: ReconRowDTO = {
  wallet: '0xacmeTreasury', coinType: '0x2::sui::SUI', decimals: 9,
  symbol: 'SUI', assetSource: 'chain', unregisteredAsset: false,
  precision: { exactlyZero: false, flatToDecimal: null, firstSignificantDecimal: null, lastSignificantDecimal: 3 },
  openingMinor: '1200000000', movementMinor: '3800000000', computedMinor: '5000000000',
  statementMinor: '3798000000', breakMinor: '1202000000', thresholdMinor: '1000000000', statement: 'MOCK', material: true,
  control: { debitMinor: '5000000000', creditMinor: '1200000000', legs: 2 },
  provenance: { computed: 'book', statement: 'mock', chain: 'live' }, disposition: null,
};

const clientMovements = { '0xacmeTreasury|0x2::sui::SUI': 3800000000n };

describe('ReconDetail', () => {
  it('renders the roll-forward equation with control totals', () => {
    render(<ReconDetail periodId="2026-06" entityId="e1" row={row} realWallet="0xreal" anchored={false} onDisposed={() => {}} clientMovements={clientMovements} />);
    expect(screen.getByText(/Opening balance/i)).toBeInTheDocument();
    expect(screen.getByText(/2 legs/i)).toBeInTheDocument();
    expect(screen.getByText(/threshold/i)).toBeInTheDocument();
  });

  it('shows anchored read-only ribbon and hides disposition controls when anchored', () => {
    render(<ReconDetail periodId="2026-06" entityId="e1" row={row} realWallet="0xreal" anchored onDisposed={() => {}} clientMovements={clientMovements} />);
    expect(screen.getByText(/read-only/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /resolve|dismiss|defer/i })).toBeNull();
  });

  it('shows NO drift banner when clientMovements matches DTO', () => {
    // WHY: drift banner must not appear when browser and backend agree
    render(<ReconDetail periodId="2026-06" entityId="e1" row={row} realWallet="0xreal" anchored={false} onDisposed={() => {}} clientMovements={clientMovements} />);
    expect(screen.queryByLabelText(/evidence drift/i)).not.toBeInTheDocument();
  });

  it('shows drift banner when clientMovements disagrees with DTO movementMinor', () => {
    // WHY: client recompute is the evidence — backend disagreement must be surfaced loudly
    const badMovements = { '0xacmeTreasury|0x2::sui::SUI': 3700000000n }; // disagrees by 100000000
    render(<ReconDetail periodId="2026-06" entityId="e1" row={row} realWallet="0xreal" anchored={false} onDisposed={() => {}} clientMovements={badMovements} />);
    // Both banner and inline span carry aria-label="evidence drift" — verify at least one present
    const driftEls = screen.getAllByLabelText(/evidence drift/i);
    expect(driftEls.length).toBeGreaterThan(0);
    // Banner specifically (role=alert, drift-warn--banner) must carry the full message
    const banner = driftEls.find((el) => el.classList.contains('drift-warn--banner'));
    expect(banner).toBeTruthy();
    expect(banner!.textContent).toMatch(/evidence drift.*browser recomputed.*≠.*backend/i);
  });

  it('shows drift banner when key is ABSENT from clientMovements and movementMinor is non-zero (recompute error path)', () => {
    // WHY: §5.1 — absent key with 0n fallback means 0 ≠ 3800000000 → drift fires loudly.
    // Previously BigInt(row.movementMinor) fallback would mask this as "verified".
    render(<ReconDetail periodId="2026-06" entityId="e1" row={row} realWallet="0xreal" anchored={false} onDisposed={() => {}} clientMovements={{}} />);
    const driftEls = screen.getAllByLabelText(/evidence drift/i);
    expect(driftEls.length).toBeGreaterThan(0);
    const banner = driftEls.find((el) => el.classList.contains('drift-warn--banner'));
    expect(banner).toBeTruthy();
  });

  it('shows NO drift banner when key is ABSENT and movementMinor is zero', () => {
    // WHY: zero-movement row with 0n fallback = 0 === 0 → no drift, correct behavior
    const zeroRow = { ...row, movementMinor: '0', computedMinor: row.openingMinor };
    render(<ReconDetail periodId="2026-06" entityId="e1" row={zeroRow} realWallet="0xreal" anchored={false} onDisposed={() => {}} clientMovements={{}} />);
    expect(screen.queryByLabelText(/evidence drift/i)).not.toBeInTheDocument();
  });

  describe('disposition (signed approval)', () => {
    afterEach(() => { cleanupSignedServer(); });
    const mount = (onDisposed = vi.fn()) => {
      render(<ReconDetail periodId="2026-06" entityId="acme:pilot 1" row={row} realWallet="0xreal" anchored={false} onDisposed={onDisposed} clientMovements={clientMovements} />);
      return onDisposed;
    };

    it('signs and POSTs to the entity-scoped recon-break path (the old unscoped path is gone)', async () => {
      // WHY: the server only knows /entities/:id/recon-breaks/:breakId/disposition; the entity id is
      // also what scopes the approval to the caller's tenant.
      const { finalCalls } = stubSignedServer();
      const onDisposed = mount();
      await userEvent.click(screen.getByRole('button', { name: 'Resolve' }));
      await waitFor(() => expect(onDisposed).toHaveBeenCalled());
      const url = String(finalCalls()[0]![0]);
      expect(url).toMatch(/\/entities\/acme%3Apilot%201\/recon-breaks\/0xacmeTreasury%7C0x2%3A%3Asui%3A%3ASUI\/disposition$/);
      expect(finalCalls()[0]![1].headers).toMatchObject({ 'x-action-nonce': 'n1', 'x-action-address': '0xabc' });
      expect(JSON.parse(finalCalls()[0]![1].body as string)).toEqual({ state: 'resolved', reasonCode: 'error', reasonNote: null, periodId: '2026-06' });
    });

    it('shows the sign-in-again message when no signer is registered', async () => {
      const { fetchMock } = stubSignedServer();
      setActionSigner(null);
      const onDisposed = mount();
      await userEvent.click(screen.getByRole('button', { name: 'Resolve' }));
      expect(await screen.findByText('Sign in again with Google to approve this action.')).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onDisposed).not.toHaveBeenCalled();
    });

    it('a cancelled signature leaves the buttons enabled, shows the cancel message and sends no final request', async () => {
      const { fetchMock } = stubSignedServer();
      setActionSigner(async () => { throw new Error('User rejected'); });
      const onDisposed = mount();
      await userEvent.click(screen.getByRole('button', { name: 'Resolve' }));
      expect(await screen.findByText('Signing was cancelled.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Resolve' })).toBeEnabled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onDisposed).not.toHaveBeenCalled();
    });
  });
});
