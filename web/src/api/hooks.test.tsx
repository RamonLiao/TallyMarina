import React from 'react';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  useEntities,
  useEvents,
  useReviewQueue,
  useJournal,
  useAnchors,
  useIngest,
  useClassify,
  useDecide,
  useRunRules,
  useConfirmAnchor,
  useDisposition,
  useLinkWallet,
  useRevokeCredential,
  qk,
} from './hooks';
import * as endpoints from './endpoints';
import { stubSignedServer, cleanupSignedServer } from '../test/signedFetchHarness';
import { setActionSigner } from './client';

// Stable entity fixture
const ENTITY_ID = 'acme:pilot-001';

function makeWrapper() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return { qc, wrapper };
}

// --- Query hooks ---

it('useEntities loads entities via the endpoint fn', async () => {
  vi.spyOn(endpoints, 'listEntities').mockResolvedValue([
    { id: ENTITY_ID, displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' },
  ]);
  const { wrapper } = makeWrapper();
  const { result } = renderHook(() => useEntities(), { wrapper });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.at(0)?.id).toBe(ENTITY_ID);
});

it('useEvents is disabled when entityId is undefined', () => {
  const { wrapper } = makeWrapper();
  const { result } = renderHook(() => useEvents(undefined), { wrapper });
  expect(result.current.fetchStatus).toBe('idle');
});

it('useEvents fetches when entityId is set', async () => {
  vi.spyOn(endpoints, 'listEvents').mockResolvedValue([
    { id: 'evt-1', entityId: ENTITY_ID, status: 'INGESTED', normalized: {}, ai: null, final: null, routing: null },
  ]);
  const { wrapper } = makeWrapper();
  const { result } = renderHook(() => useEvents(ENTITY_ID), { wrapper });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.at(0)?.id).toBe('evt-1');
});

it('useReviewQueue fetches events pending review', async () => {
  vi.spyOn(endpoints, 'reviewQueue').mockResolvedValue([
    { id: 'evt-2', entityId: ENTITY_ID, status: 'NEEDS_REVIEW', normalized: {}, ai: null, final: null, routing: 'NEEDS_REVIEW' },
  ]);
  const { wrapper } = makeWrapper();
  const { result } = renderHook(() => useReviewQueue(ENTITY_ID), { wrapper });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.at(0)?.status).toBe('NEEDS_REVIEW');
});

it('useJournal fetches journal entries', async () => {
  vi.spyOn(endpoints, 'getJournal').mockResolvedValue([]);
  const { wrapper } = makeWrapper();
  const { result } = renderHook(() => useJournal(ENTITY_ID), { wrapper });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(Array.isArray(result.current.data)).toBe(true);
});

it('useAnchors fetches anchors', async () => {
  vi.spyOn(endpoints, 'getAnchors').mockResolvedValue({ anchors: [], inclusionProof: null });
  const { wrapper } = makeWrapper();
  const { result } = renderHook(() => useAnchors(ENTITY_ID), { wrapper });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.anchors).toHaveLength(0);
});

// --- Mutation invalidation tests ---
// These tests assert WHY invalidation matters: after a write, stale query data
// must be refetched so the UI doesn't show outdated state.

it('useIngest invalidates events query on success', async () => {
  vi.spyOn(endpoints, 'ingest').mockResolvedValue({ ingested: 1, events: [] });
  const { qc, wrapper } = makeWrapper();
  const spy = vi.spyOn(qc, 'invalidateQueries');

  const { result } = renderHook(() => useIngest(ENTITY_ID), { wrapper });
  await act(async () => { result.current.mutate(); });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  expect(spy).toHaveBeenCalledWith(expect.objectContaining({
    queryKey: qk.events(ENTITY_ID),
  }));
});

it('useClassify invalidates events AND review-queue so the UI routing state is fresh', async () => {
  vi.spyOn(endpoints, 'classifyEvent').mockResolvedValue({
    event: { id: 'evt-1', entityId: ENTITY_ID, status: 'AUTO', normalized: {}, ai: null, final: null, routing: 'AUTO' },
    degraded: false,
  });
  const { qc, wrapper } = makeWrapper();
  const spy = vi.spyOn(qc, 'invalidateQueries');

  const { result } = renderHook(() => useClassify(ENTITY_ID), { wrapper });
  await act(async () => { result.current.mutate('evt-1'); });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  const keys = spy.mock.calls.map((c) => (c[0] as { queryKey: readonly unknown[] }).queryKey);
  expect(keys).toContainEqual(qk.events(ENTITY_ID));
  expect(keys).toContainEqual(qk.reviewQueue(ENTITY_ID));
});

it('useDecide invalidates events AND review-queue — stale review list would show already-decided items', async () => {
  vi.spyOn(endpoints, 'decide').mockResolvedValue({
    id: 'evt-1', entityId: ENTITY_ID, status: 'APPROVED', normalized: {}, ai: null, final: null, routing: null,
  });
  const { qc, wrapper } = makeWrapper();
  const spy = vi.spyOn(qc, 'invalidateQueries');

  const { result } = renderHook(() => useDecide(ENTITY_ID), { wrapper });
  await act(async () => {
    result.current.mutate({ eventId: 'evt-1', finalEventType: 'TRANSFER', finalPurpose: 'vendor payment' });
  });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  const keys = spy.mock.calls.map((c) => (c[0] as { queryKey: readonly unknown[] }).queryKey);
  expect(keys).toContainEqual(qk.events(ENTITY_ID));
  expect(keys).toContainEqual(qk.reviewQueue(ENTITY_ID));
});

it('useDecide invalidates exceptions AND triage-proposals — a decide must clear a stale agent proposal badge (F2)', async () => {
  vi.spyOn(endpoints, 'decide').mockResolvedValue({
    id: 'evt-1', entityId: ENTITY_ID, status: 'APPROVED', normalized: {}, ai: null, final: null, routing: null,
  });
  const { qc, wrapper } = makeWrapper();
  const spy = vi.spyOn(qc, 'invalidateQueries');

  const { result } = renderHook(() => useDecide(ENTITY_ID), { wrapper });
  await act(async () => {
    result.current.mutate({ eventId: 'evt-1', finalEventType: 'TRANSFER', finalPurpose: 'vendor payment' });
  });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  const keys = spy.mock.calls.map((c) => (c[0] as { queryKey: readonly unknown[] }).queryKey);
  expect(keys).toContainEqual(['exceptions', ENTITY_ID]);
  expect(keys).toContainEqual(['triage-proposals', ENTITY_ID]);
});

it('useRunRules invalidates journal AND events — new JEs must appear immediately', async () => {
  vi.spyOn(endpoints, 'runRules').mockResolvedValue({ posted: 2, skipped: 0, journal: [] });
  const { qc, wrapper } = makeWrapper();
  const spy = vi.spyOn(qc, 'invalidateQueries');

  const { result } = renderHook(() => useRunRules(ENTITY_ID), { wrapper });
  await act(async () => { result.current.mutate('2024-Q1'); });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  const keys = spy.mock.calls.map((c) => (c[0] as { queryKey: readonly unknown[] }).queryKey);
  expect(keys).toContainEqual(qk.journal(ENTITY_ID));
  expect(keys).toContainEqual(qk.events(ENTITY_ID));
});

it('useDisposition invalidates exceptions AND triage-proposals — a manual disposition must clear a stale agent proposal badge', async () => {
  const spy = vi.spyOn(endpoints, 'disposeException').mockResolvedValue({});
  const { qc, wrapper } = makeWrapper();
  const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

  const { result } = renderHook(() => useDisposition(ENTITY_ID), { wrapper });
  await act(async () => {
    result.current.mutate({ exceptionId: 'RULES_FAILED:2', state: 'resolved', reasonCode: 'RECLASSIFIED' });
  });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  expect(spy).toHaveBeenCalledWith('RULES_FAILED:2', expect.objectContaining({ state: 'resolved' })); // sanity: it hit the signed disposition endpoint

  const invalidatedKeys = invalidateSpy.mock.calls.map((c) => (c[0] as { queryKey: readonly unknown[] }).queryKey);
  expect(invalidatedKeys).toContainEqual(['exceptions', ENTITY_ID]);
  expect(invalidatedKeys).toContainEqual(['triage-proposals', ENTITY_ID]);
});

it('useConfirmAnchor invalidates anchors — on-chain digest must be visible right after confirmation', async () => {
  vi.spyOn(endpoints, 'confirmAnchor').mockResolvedValue({
    id: 'anchor-1', snapshotId: 'snap-1', seq: 1,
    link: 'sui://x', digest: 'abc', explorerUrl: 'https://x', anchoredAt: '2024-01-01T00:00:00Z', merkleRoot: null, periodId: '', leafCount: 0,
  });
  const { qc, wrapper } = makeWrapper();
  const spy = vi.spyOn(qc, 'invalidateQueries');

  const { result } = renderHook(() => useConfirmAnchor(ENTITY_ID), { wrapper });
  await act(async () => {
    result.current.mutate({ snapshotId: 'snap-1', digest: 'abc', expectedSeq: 1 });
  });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  expect(spy).toHaveBeenCalledWith(expect.objectContaining({
    queryKey: ['anchors', ENTITY_ID],
  }));
});

it('useDecide: a cancelled signature errors without applying anything — no final request, nothing invalidated, retryable', async () => {
  // WHY: the approval must not look applied (or refresh as if it were) when the wallet prompt was dismissed.
  vi.restoreAllMocks(); // earlier tests in this file leave endpoints.decide spied
  const { fetchMock } = stubSignedServer();
  setActionSigner(async () => { throw new Error('User rejected'); });
  const { qc, wrapper } = makeWrapper();
  const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
  const { result } = renderHook(() => useDecide(ENTITY_ID), { wrapper });
  await act(async () => { result.current.mutate({ eventId: 'ev-1', finalEventType: 'T', finalPurpose: 'P' }); });
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(result.current.error).toMatchObject({ code: 'SIGNING_CANCELLED' });
  expect(result.current.isPending).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(invalidateSpy).not.toHaveBeenCalled();
  // retry with a working signer succeeds as a fresh prepare
  setActionSigner(async () => ({ signature: 's', address: '0xabc' }));
  fetchMock.mockImplementation(async (_u: string, init: RequestInit) => {
    const h = (init.headers ?? {}) as Record<string, string>;
    return new Response(JSON.stringify(h['x-action-prepare'] ? { nonce: 'n2', statement: 'S2', expiresAt: 1 } : { event: {} }), { status: 200 });
  });
  await act(async () => { result.current.mutate({ eventId: 'ev-1', finalEventType: 'T', finalPurpose: 'P' }); });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  cleanupSignedServer();
});

// The signer list offers "credentials that could be added" and marks removed ones; both change with the account's credentials.
it('linking or removing a signing credential refreshes the account AND the chain view', async () => {
  vi.spyOn(endpoints, 'postCredentialChallenge').mockResolvedValue({ nonce: 'n', statement: 's', expiresAt: 1 });
  vi.spyOn(endpoints, 'bindCredential').mockResolvedValue({ address: '0x1', kind: 'wallet' });
  vi.spyOn(endpoints, 'revokeCredential').mockResolvedValue(undefined);
  const { qc, wrapper } = makeWrapper();
  const spy = vi.spyOn(qc, 'invalidateQueries');
  const link = renderHook(() => useLinkWallet(), { wrapper });
  await act(async () => { await link.result.current.mutateAsync({ address: '0x1', sign: async () => 'sig' }); });
  const revoke = renderHook(() => useRevokeCredential(), { wrapper });
  await act(async () => { await revoke.result.current.mutateAsync('0x1'); });
  const keys = spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey));
  expect(keys.filter((k) => k === JSON.stringify(['me']))).toHaveLength(2);
  expect(keys.filter((k) => k === JSON.stringify(['chain']))).toHaveLength(2);
});
