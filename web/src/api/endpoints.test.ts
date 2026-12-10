import * as api from './endpoints';

function mockOnce(body: unknown, status = 200) {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
  );
}

beforeEach(() => { vi.restoreAllMocks(); });

it('listEntities returns the entities array', async () => {
  mockOnce({ entities: [{ id: 'acme:pilot-001', displayName: 'Acme', chainObjectId: '0x1', originalPackageId: '0x3' }] });
  const out = await api.listEntities();
  expect(out[0]!.id).toBe('acme:pilot-001');
});

it('classifyEvent surfaces degraded flag', async () => {
  mockOnce({ event: { id: 'e1', entityId: 'acme:pilot-001', status: 'NEEDS_REVIEW', normalized: {}, ai: null, final: null, routing: 'NEEDS_REVIEW' }, degraded: true });
  const out = await api.classifyEvent('e1');
  expect(out.degraded).toBe(true);
  expect(out.event.status).toBe('NEEDS_REVIEW');
});

it('prepareAnchor posts walletAddress + snapshotId and returns txKind', async () => {
  mockOnce({ txKind: 'IR_BYTES', expectedSeq: 4, chainId: '0xabc', capId: '0x266e' });
  const out = await api.prepareAnchor('acme:pilot-001', { snapshotId: 's1', walletAddress: '0xwallet' });
  expect(out.txKind).toBe('IR_BYTES');
  expect(out.expectedSeq).toBe(4);
});

it('getAnchors passes idempotencyKey as a query param', async () => {
  const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(JSON.stringify({ anchors: [], inclusionProof: null }), { status: 200, headers: { 'content-type': 'application/json' } }),
  );
  await api.getAnchors('acme:pilot-001', 'key-1');
  expect(String(spy.mock.calls[0]![0])).toContain('idempotencyKey=key-1');
});

// ---- Chain: the view and the two-step sponsored transaction ----
const VIEW = { enabled: true, chainObjectId: '0xc', seq: 0, adminThreshold: 2, anchorThreshold: 1, signers: [], proposals: [], unrecordedAnchors: false, addCandidates: [], anchorVotesNeeded: 1 };

it('getChainView reads the view of the company and refuses an answer of the wrong shape', async () => {
  mockOnce(VIEW);
  expect((await api.getChainView('e 1')).enabled).toBe(true);
  mockOnce({ enabled: true });
  await expect(api.getChainView('e1')).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  mockOnce(null);
  await expect(api.getChainView('e1')).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
});

it('prepareChainTx posts sender and intent as they are and returns bytes and digest; an answer without a digest is refused', async () => {
  const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ bytes: 'B', digest: 'D' }), { status: 200 }));
  expect(await api.prepareChainTx('e1', { sender: '0x1', intent: { kind: 'createChain' } })).toEqual({ bytes: 'B', digest: 'D' });
  expect(String(spy.mock.calls[0]![0])).toMatch(/\/entities\/e1\/chain\/tx$/);
  expect(JSON.parse(String((spy.mock.calls[0]![1] as RequestInit).body))).toEqual({ sender: '0x1', intent: { kind: 'createChain' } });
  mockOnce({ bytes: 'B' });
  await expect(api.prepareChainTx('e1', { sender: '0x1', intent: { kind: 'createChain' } })).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
});

it('executeChainTx: 200 is the settled result, 202 is SUBMITTED (not an error)', async () => {
  mockOnce({ status: 'SUCCEEDED', chain: VIEW, anchor: null });
  expect((await api.executeChainTx('e1', { digest: 'D', signature: 'S' })).status).toBe('SUCCEEDED');
  mockOnce({ status: 'SUBMITTED' }, 202);
  expect(await api.executeChainTx('e1', { digest: 'D', signature: 'S' })).toEqual({ status: 'SUBMITTED' });
  mockOnce({ status: 'WHAT' });
  await expect(api.executeChainTx('e1', { digest: 'D', signature: 'S' })).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
});
