/**
 * The chain action is prepare -> sign -> execute, in that order, with the credential the user chose.
 * WHY it matters: the user's signature is an on-chain act. It must be requested for exactly the bytes the server
 * built, only after the server accepted the request, and never turn into a second submission by itself.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as endpoints from './endpoints';
import { ApiClientError } from './client';
import { createAppQueryClient } from './queryClient';
import { describeChainError, useChainAction, useChainView } from './chain';
import { StubSigningCredentialProvider, GOOGLE_CRED, WALLET_CRED, type StubSigningProps } from '../signing/testUtils';
import { useSigningCredential } from '../signing/SigningCredentialContext';
import { chainView, type Spy } from '../test/chainFixtures';

vi.mock('@mysten/dapp-kit-react', () => ({ useDAppKit: () => ({}), useWallets: () => [], useCurrentAccount: () => null }));
vi.mock('@mysten/enoki', () => ({ isEnokiWallet: () => false }));

const ENTITY = 'e1';
const PREPARED = { bytes: 'BYTES-1', digest: 'DIGEST-1' };
const DONE = { status: 'SUCCEEDED' as const, chain: chainView(), anchor: null };

function setup(signing: Partial<StubSigningProps> = {}) {
  const qc = createAppQueryClient({ retry: false });
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <StubSigningCredentialProvider available={[GOOGLE_CRED, WALLET_CRED]} selected={WALLET_CRED.address} {...signing}>{children}</StubSigningCredentialProvider>
    </QueryClientProvider>
  );
  const hook = renderHook(() => useChainAction(ENTITY), { wrapper });
  return { ...hook, qc, invalidate };
}
const invalidatedKeys = (spy: Spy) => spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey));

let order: string[];
let prepare: Spy;
let execute: Spy;
beforeEach(() => {
  order = [];
  prepare = vi.spyOn(endpoints, 'prepareChainTx').mockImplementation(async () => { order.push('prepare'); return PREPARED; });
  execute = vi.spyOn(endpoints, 'executeChainTx').mockImplementation(async () => { order.push('execute'); return DONE; });
  vi.spyOn(endpoints, 'getChainView').mockResolvedValue(chainView());
});
afterEach(() => { vi.restoreAllMocks(); });

describe('useChainAction.run', () => {
  it('asks the server to prepare, signs the bytes it returned, then executes with that digest; the sender is the selected credential', async () => {
    const signSponsoredBytes = vi.fn(async (b: string) => { order.push(`sign:${b}`); return { signature: 'SIG-1' }; });
    const { result } = setup({ signSponsoredBytes });
    let out: unknown;
    await act(async () => { out = await result.current.run({ kind: 'createChain' }); });
    expect(order).toEqual(['prepare', 'sign:BYTES-1', 'execute']);
    expect(prepare).toHaveBeenCalledWith(ENTITY, { sender: WALLET_CRED.address, intent: { kind: 'createChain' } });
    expect(execute).toHaveBeenCalledWith(ENTITY, { digest: 'DIGEST-1', signature: 'SIG-1' });
    expect(out).toEqual(DONE);
    expect(result.current.error).toBeNull();
    expect(result.current.pending).toBe(false);
  });

  it('follows the credential the user selects, not the first one', async () => {
    const { result } = setup({ selected: GOOGLE_CRED.address });
    await act(async () => { await result.current.run({ kind: 'createChain' }); });
    expect(prepare).toHaveBeenCalledWith(ENTITY, expect.objectContaining({ sender: GOOGLE_CRED.address }));
  });

  it('signs as the credential the run started with, even when the selection changes while the server prepares', async () => {
    // WHY: the prepared bytes name that credential as sender; the confirm box named it. Another credential must not sign.
    let release!: () => void;
    prepare.mockImplementationOnce(() => new Promise((r) => { release = () => r(PREPARED); }));
    const signSponsoredBytes = vi.fn(async (_b: string, address: string) => ({ signature: `SIG-BY-${address}` }));
    const qc = createAppQueryClient({ retry: false });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>
        <StubSigningCredentialProvider available={[GOOGLE_CRED, WALLET_CRED]} selected={WALLET_CRED.address} signSponsoredBytes={signSponsoredBytes}>{children}</StubSigningCredentialProvider>
      </QueryClientProvider>
    );
    const { result } = renderHook(() => ({ action: useChainAction(ENTITY), signing: useSigningCredential() }), { wrapper });
    let p!: Promise<unknown>;
    act(() => { p = result.current.action.run({ kind: 'createChain' }); });
    await waitFor(() => expect(prepare).toHaveBeenCalledWith(ENTITY, { sender: WALLET_CRED.address, intent: { kind: 'createChain' } }));
    act(() => result.current.signing.select(GOOGLE_CRED.address));
    await waitFor(() => expect(result.current.signing.credential?.address).toBe(GOOGLE_CRED.address));
    await act(async () => { release(); await p; });
    expect(signSponsoredBytes).toHaveBeenCalledTimes(1);
    expect(signSponsoredBytes).toHaveBeenCalledWith('BYTES-1', WALLET_CRED.address);
    expect(execute).toHaveBeenCalledWith(ENTITY, { digest: 'DIGEST-1', signature: `SIG-BY-${WALLET_CRED.address}` });
  });

  it('a signature the user cancelled sends nothing and leaves a readable message', async () => {
    const signSponsoredBytes = vi.fn().mockRejectedValue(new Error('User rejected the request'));
    const { result } = setup({ signSponsoredBytes });
    await act(async () => { await expect(result.current.run({ kind: 'createChain' })).rejects.toThrow('Signing was cancelled. Nothing was submitted.'); });
    expect(execute).not.toHaveBeenCalled();
    await waitFor(() => expect(result.current.error?.message).toBe('Signing was cancelled. Nothing was submitted.'));
    expect(result.current.pending).toBe(false);
  });

  it('a signing failure that is not a cancel also sends nothing', async () => {
    const signSponsoredBytes = vi.fn().mockRejectedValue(new Error('wallet signed different bytes'));
    const { result } = setup({ signSponsoredBytes });
    await act(async () => { await expect(result.current.run({ kind: 'createChain' })).rejects.toThrow(); });
    expect(execute).not.toHaveBeenCalled();
    expect(result.current.error?.message).toBe('Something went wrong. Try again.');
  });

  it('shows the message of a transaction the chain aborted (it carries the reason)', async () => {
    execute.mockRejectedValueOnce(new ApiClientError('CHAIN_TX_ABORTED', 'the transaction was aborted on chain: ENotMatured', 409));
    const { result } = setup();
    await act(async () => { await expect(result.current.run({ kind: 'executeMatured', proposalId: '4' })).rejects.toThrow(); });
    expect(result.current.error?.message).toBe('the transaction was aborted on chain: ENotMatured');
  });

  it('HTTP 202 SUBMITTED is a result, not an error, and the views are refetched', async () => {
    execute.mockResolvedValueOnce({ status: 'SUBMITTED' });
    const { result, invalidate } = setup();
    let out: unknown;
    await act(async () => { out = await result.current.run({ kind: 'createChain' }); });
    expect(out).toEqual({ status: 'SUBMITTED' });
    expect(result.current.error).toBeNull();
    expect(invalidatedKeys(invalidate)).toEqual(expect.arrayContaining([JSON.stringify(['chain', ENTITY])]));
  });

  it('after a success the chain view, the anchors and the snapshots are invalidated', async () => {
    const { result, invalidate } = setup();
    await act(async () => { await result.current.run({ kind: 'createChain' }); });
    const keys = invalidatedKeys(invalidate);
    expect(keys).toEqual(expect.arrayContaining([JSON.stringify(['chain', ENTITY]), JSON.stringify(['anchors', ENTITY]), JSON.stringify(['snapshots', ENTITY])]));
  });

  it('after a cancelled signature and after a rejected prepare the views are invalidated too', async () => {
    const cancel = vi.fn().mockRejectedValue(new Error('User rejected the request'));
    const a = setup({ signSponsoredBytes: cancel });
    await act(async () => { await expect(a.result.current.run({ kind: 'createChain' })).rejects.toThrow(); });
    expect(invalidatedKeys(a.invalidate)).toContain(JSON.stringify(['chain', ENTITY]));

    prepare.mockRejectedValueOnce(new ApiClientError('NOT_A_SIGNER', 'x', 403));
    const b = setup();
    await act(async () => { await expect(b.result.current.run({ kind: 'createChain' })).rejects.toThrow(); });
    expect(invalidatedKeys(b.invalidate)).toContain(JSON.stringify(['chain', ENTITY]));
  });

  it('a rejected prepare never reaches the wallet', async () => {
    prepare.mockRejectedValueOnce(new ApiClientError('RATE_LIMITED', 'too many', 429));
    const signSponsoredBytes = vi.fn();
    const { result } = setup({ signSponsoredBytes });
    await act(async () => { await expect(result.current.run({ kind: 'createChain' })).rejects.toThrow(); });
    expect(signSponsoredBytes).not.toHaveBeenCalled();
    expect(result.current.error?.message).toBe('Too many on-chain actions in the last hour. Try again later.');
  });

  it('a failed execute is never retried with another digest or signature', async () => {
    execute.mockRejectedValueOnce(new ApiClientError('CHAIN_UNREACHABLE', 'down', 502));
    const signSponsoredBytes = vi.fn(async () => ({ signature: 'SIG-1' }));
    const { result } = setup({ signSponsoredBytes });
    await act(async () => { await expect(result.current.run({ kind: 'createChain' })).rejects.toThrow(); });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(signSponsoredBytes).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('a second run while one is in flight is refused: one prepare, one signature', async () => {
    let release!: (v: { signature: string }) => void;
    const signSponsoredBytes = vi.fn(() => new Promise<{ signature: string }>((r) => { release = r; }));
    const { result } = setup({ signSponsoredBytes });
    let first!: Promise<unknown>;
    act(() => { first = result.current.run({ kind: 'createChain' }); });
    await waitFor(() => expect(result.current.phase).toBe('signing'));
    await act(async () => { await expect(result.current.run({ kind: 'createChain' })).rejects.toThrow(); });
    expect(prepare).toHaveBeenCalledTimes(1);
    await act(async () => { release({ signature: 'S' }); await first; });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(signSponsoredBytes).toHaveBeenCalledTimes(1);
  });

  it('reports the phase: signing until the wallet answers, then submitting until execute answers', async () => {
    let releaseSign!: (v: { signature: string }) => void;
    let releaseExec!: (v: typeof DONE) => void;
    const signSponsoredBytes = vi.fn(() => new Promise<{ signature: string }>((r) => { releaseSign = r; }));
    execute.mockImplementationOnce(() => new Promise((r) => { releaseExec = r; }));
    const { result } = setup({ signSponsoredBytes });
    let p!: Promise<unknown>;
    act(() => { p = result.current.run({ kind: 'createChain' }); });
    await waitFor(() => expect(result.current.phase).toBe('signing'));
    expect(result.current.pending).toBe(true);
    await act(async () => { releaseSign({ signature: 'S' }); });
    await waitFor(() => expect(result.current.phase).toBe('submitting'));
    await act(async () => { releaseExec(DONE); await p; });
    expect(result.current.phase).toBe('idle');
  });

  it('does nothing when the selected credential cannot sign', async () => {
    const { result } = setup({ status: 'needsReauth' });
    await act(async () => { await expect(result.current.run({ kind: 'createChain' })).rejects.toThrow(); });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('a credential that is no longer the account\'s refreshes the account', async () => {
    prepare.mockRejectedValueOnce(new ApiClientError('CREDENTIAL_NOT_OWNED', 'x', 403));
    const { result, invalidate } = setup();
    await act(async () => { await expect(result.current.run({ kind: 'createChain' })).rejects.toThrow(); });
    expect(invalidatedKeys(invalidate)).toContain(JSON.stringify(['me']));
    expect(result.current.error?.message).toMatch(/no longer linked to your account/);
  });
});

describe('describeChainError', () => {
  const E = (code: string, message = 'server text') => new ApiClientError(code, message, 409);
  it.each([
    ['NOT_A_SIGNER', "The credential used for signing is not on this company's signer list."],
    ['CREDENTIAL_NOT_OWNED', 'That signing credential is no longer linked to your account. Choose another under Signing credentials.'],
    ['SPONSOR_UNAVAILABLE', 'On-chain actions are unavailable right now. Nothing changed. Try again in a few minutes.'],
    ['RATE_LIMITED', 'Too many on-chain actions in the last hour. Try again later.'],
    ['CHAIN_NOT_PROVISIONED', 'This company has not enabled on-chain anchoring yet.'],
    ['UNKNOWN_CHAIN_TX', 'That submission is no longer known. Start the action again.'],
    ['ANCHOR_SUPERSEDED', 'A newer snapshot of this period has been frozen. Submit that one instead.'],
    ['CHAIN_UNREACHABLE', 'Could not read the chain. If you just signed, check again in a moment.'],
    ['ILLEGAL_TRANSITION', 'This changed while you were working on it. The latest state is shown.'],
    ['SOMETHING_NEW', 'Something went wrong. Try again.'],
  ])('%s', (code, text) => { expect(describeChainError(E(code))).toBe(text); });

  it('INTENT_STATE_MISMATCH and CHAIN_TX_ABORTED show the server message as it is, with no prefix parsing', () => {
    expect(describeChainError(E('INTENT_STATE_MISMATCH', 'you already have 3 open proposals'))).toBe('you already have 3 open proposals');
    expect(describeChainError(E('INTENT_STATE_MISMATCH', 'the proposal is gone'))).toBe('the proposal is gone');
    expect(describeChainError(E('CHAIN_TX_ABORTED', 'the transaction was aborted on chain: EVotesNotMet'))).toBe('the transaction was aborted on chain: EVotesNotMet');
  });
  it('a plain Error that is not from the server gets the generic line', () => {
    expect(describeChainError(new Error('boom'))).toBe('Something went wrong. Try again.');
  });
});

describe('useChainView', () => {
  it('reads the chain of the company', async () => {
    const view = chainView({ seq: 7 });
    const get = vi.spyOn(endpoints, 'getChainView').mockResolvedValue(view);
    const qc = createAppQueryClient({ retry: false });
    const { result } = renderHook(() => useChainView(ENTITY), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> });
    await waitFor(() => expect(result.current.data).toEqual(view));
    expect(get).toHaveBeenCalledWith(ENTITY);
  });
});
