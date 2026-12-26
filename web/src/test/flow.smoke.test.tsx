/**
 * 5-step smoke test — encodes spec §4 vertical slice end-to-end.
 * All external deps (wallet, API endpoints, dapp-kit) are mocked so the
 * test runs in jsdom with no real backend or chain extension.
 *
 * WHY THIS MATTERS: If the step machine or any step's advance button breaks,
 * this test fails — proving the full Ingest→Classify→Review→Journal→Anchor
 * path is wired correctly before any real on-chain or backend call.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from '../App';
import * as endpoints from '../api/endpoints';
import { chainView, meSigner } from './chainFixtures';
import { GOOGLE_CRED } from '../signing/testUtils';
import { periodsBody } from './periodFixtures';

// The signing credential is the account's Google sign-in, ready to sign (no real wallet in jsdom). Built inline: the
// factory cannot import the test helpers, which import this very module.
vi.mock('../signing/SigningCredentialContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../signing/SigningCredentialContext')>();
  const google = { address: `0x${'1'.repeat(64)}`, kind: 'zklogin' as const, label: 'Google sign-in · 0x1111…1111' };
  const value = {
    credential: google, status: 'ready' as const, available: [google], select: () => {}, loaded: true,
    restore: async () => {}, signPersonalMessage: async () => ({ signature: 'S' }), signSponsoredBytes: async () => ({ signature: 'SIG' }),
  };
  return {
    ...actual,
    SigningCredentialProvider: ({ children }: { children: React.ReactNode }) => (
      <actual.SigningCredentialContext.Provider value={value}>{children}</actual.SigningCredentialContext.Provider>
    ),
  };
});
// Stub dapp-kit to inert nodes — jsdom has no real wallet extension
vi.mock('@mysten/dapp-kit-react/ui', () => ({ ConnectButton: () => <button>Connect</button> }));
// AppProviders wraps with DAppKitProvider — stub it to a pass-through so no real gRPC client
// The shell's account menu reads the session; this smoke test is not about login.
vi.mock('../auth/AuthContext', () => ({
  useAuth: () => ({ status: 'authenticated', account: { id: 'acc-1', email: 'a@b.co' }, login: vi.fn(), logout: vi.fn() }),
}));
vi.mock('@mysten/dapp-kit-react', () => ({
  DAppKitProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  // App mounts ActionSignerBridge, which reads these; no connected account here.
  useDAppKit: () => ({}),
  // The signing credential provider (mounted by App) lists the registered wallets.
  useWallets: () => [],
  useCurrentAccount: () => null,
}));

const entity = { id: 'acme:pilot-001', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' };

// Fresh QueryClient per test to avoid singleton state bleed from appQueryClient
function freshQC() {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([entity]);
  vi.spyOn(endpoints, 'getPeriods').mockResolvedValue(periodsBody());
  vi.spyOn(endpoints, 'ingest').mockResolvedValue({ ingested: 2, events: [] });
  vi.spyOn(endpoints, 'listEvents').mockResolvedValue([
    { id: 'e1', entityId: entity.id, status: 'AUTO', normalized: {}, ai: { eventType: 'X', purpose: 'Y', counterparty: null, confidence: 0.92, reasoning: 'ok' }, final: null, routing: 'AUTO' },
  ]);
  vi.spyOn(endpoints, 'reviewQueue').mockResolvedValue([]);
  vi.spyOn(endpoints, 'runRules').mockResolvedValue({ posted: 1, skipped: 0, journal: [] });
  vi.spyOn(endpoints, 'getJournal').mockResolvedValue([
    { id: 'j1', eventId: 'e1', idempotencyKey: 'k1', leafHash: '0xabc1234567', je: { idempotencyKey: 'k1', lineageHash: '0xL', reversalOf: null, lines: [{ account: 'A', side: 'DEBIT', amountMinor: '10', origCoinType: null, origQtyMinor: null, priceRef: null, fxRef: null, leg: null }] } },
  ]);
  vi.spyOn(endpoints, 'snapshot').mockResolvedValue({ id: 's1', periodId: '2026-06', manifestHash: '0xMH', merkleRoot: '0xMR', leafCount: 1, supersedesSeq: null, status: 'FROZEN' });
  // One signer: anchoring is one step. The chain view and the sponsored transaction are the server's; the credential signs.
  vi.spyOn(endpoints, 'getChainView').mockResolvedValue(chainView({ signers: [meSigner({ address: GOOGLE_CRED.address })] }));
  vi.spyOn(endpoints, 'prepareChainTx').mockResolvedValue({ bytes: 'BYTES', digest: 'DIGEST' });
  vi.spyOn(endpoints, 'executeChainTx').mockResolvedValue({
    status: 'SUCCEEDED', chain: chainView(),
    anchor: { id: 'a1', snapshotId: 's1', seq: 1, link: '0xLINK', digest: '0xDIGEST', explorerUrl: 'https://suiscan.xyz/testnet/tx/0xDIGEST', anchoredAt: 't', proposalId: '1', preparer: GOOGLE_CRED.address, approvers: [GOOGLE_CRED.address], legacy: false },
  });
  vi.spyOn(endpoints, 'getAnchors').mockResolvedValue({ anchors: [], inclusionProof: null });
});

it('drives ingest → classify → review → journal → anchor end-to-end', async () => {
  const qc = freshQC();
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <App />
      </MemoryRouter>
    </QueryClientProvider>
  );
  // Step 1→2: Ingest fixture
  await userEvent.click(await screen.findByRole('button', { name: /ingest fixture/i }));
  // Step 2→3: All events are AUTO so "Go to review" appears after classify
  await userEvent.click(await screen.findByRole('button', { name: /go to review/i }));
  // Step 3→4: Queue is empty → "Post the journal" button is immediate
  await userEvent.click(await screen.findByRole('button', { name: /post the journal/i }));
  // Step 4→5: getJournal mock already has data so "Snapshot & anchor" appears directly
  // (Run rules button only shows when journal is empty — with mock data it's pre-populated)
  await userEvent.click(await screen.findByRole('button', { name: /snapshot & anchor/i }));
  // Anchor step: freeze snapshot
  await userEvent.click(await screen.findByRole('button', { name: /freeze snapshot/i }));
  // Anchor on-chain: one signer, so one step; the server builds the transaction from the intent, the credential signs it
  await userEvent.click(await screen.findByRole('button', { name: /anchor on-chain/i }));
  await userEvent.click(await screen.findByRole('button', { name: 'Sign and anchor' }));
  await waitFor(() => expect(endpoints.prepareChainTx).toHaveBeenCalledWith(entity.id, expect.objectContaining({ intent: { kind: 'proposeAnchor', snapshotId: 's1' } })));
  await waitFor(() => expect(endpoints.executeChainTx).toHaveBeenCalledTimes(1));
  // Celebration screen confirms successful anchor
  await screen.findByText(/Anchored on-chain/i);
});
