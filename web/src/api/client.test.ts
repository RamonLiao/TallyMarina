import { fetchJson, fetchJsonWithStatus, ApiClientError, setUnauthenticatedHandler, signedFetchJson, setActionSigner, describeApprovalError } from './client';

beforeEach(() => { vi.restoreAllMocks(); });

it('parses a success body', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } }),
  );
  await expect(fetchJson<{ ok: number }>('/x')).resolves.toEqual({ ok: 1 });
});

it('throws ApiClientError carrying the envelope code', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ error: { code: 'BAD_STATE', message: 'nope' } }), {
      status: 409, headers: { 'content-type': 'application/json' },
    }),
  );
  await expect(fetchJson('/x')).rejects.toMatchObject({ code: 'BAD_STATE', message: 'nope' });
});

it('throws a generic ApiClientError on a non-envelope 500', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('boom', { status: 500 }));
  await expect(fetchJson('/x')).rejects.toBeInstanceOf(ApiClientError);
});

describe('session cookie handling', () => {
  const envelope = (code: string, status: number) =>
    new Response(JSON.stringify({ error: { code, message: 'm' } }), {
      status, headers: { 'content-type': 'application/json' },
    });

  afterEach(() => { setUnauthenticatedHandler(null); });

  it('sends credentials on every request', async () => {
    // WHY: the session is an httpOnly cookie on another origin; without
    // credentials:'include' the browser silently drops it and every call is 401.
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 200 }));
    await fetchJson('/x');
    await fetchJson('/y', { method: 'POST', body: '{}', credentials: 'omit' });
    for (const call of spy.mock.calls) expect(call[1]).toMatchObject({ credentials: 'include' });
  });

  it('calls the unauthenticated handler on 401 UNAUTHENTICATED and still throws', async () => {
    const handler = vi.fn();
    setUnauthenticatedHandler(handler);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(envelope('UNAUTHENTICATED', 401));
    await expect(fetchJson('/x')).rejects.toMatchObject({ code: 'UNAUTHENTICATED', status: 401 });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('does not call it on other 401 codes', async () => {
    // WHY: a missing action signature is not a logged-out session; bouncing to /login would lose the user's work.
    const handler = vi.fn();
    setUnauthenticatedHandler(handler);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(envelope('ACTION_SIGNATURE_REQUIRED', 401));
    await expect(fetchJson('/x')).rejects.toMatchObject({ code: 'ACTION_SIGNATURE_REQUIRED' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('does not call it on a 403 or a 200', async () => {
    const handler = vi.fn();
    setUnauthenticatedHandler(handler);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(envelope('UNAUTHENTICATED', 403));
    await expect(fetchJson('/x')).rejects.toBeInstanceOf(ApiClientError);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await fetchJson('/x');
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('fetchJsonWithStatus', () => {
  it('returns the HTTP status with the body, and uses the same session-aware path', async () => {
    // WHY: the asset registry distinguishes 200 (already known) from 201 (newly registered).
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"a":1}', { status: 201 }));
    await expect(fetchJsonWithStatus('/x')).resolves.toEqual({ status: 201, body: { a: 1 } });
    expect(spy.mock.calls[0]![1]).toMatchObject({ credentials: 'include' });
  });
});

describe('signedFetchJson', () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const envelope = (code: string, status: number) => json({ error: { code, message: `m-${code}` } }, status);
  const prepared = { nonce: 'n1', statement: 'approve: lock 2026-Q2', expiresAt: 123 };

  afterEach(() => { setActionSigner(null); setUnauthenticatedHandler(null); });

  it('prepares, signs the returned statement, then resends the identical body with the three headers', async () => {
    // WHY: the server hashes the exact request body into the statement; any byte that differs
    // between the prepare and final request is rejected as ACTION_CHALLENGE_MISMATCH.
    const signer = vi.fn(async (_s: string) => ({ signature: 'sig1', address: '0xabc' }));
    setActionSigner(signer);
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(prepared))
      .mockResolvedValueOnce(json({ ok: 1 }));
    const body = '{"b":1,"a":2}';
    await expect(signedFetchJson('/x', { method: 'POST', body })).resolves.toEqual({ ok: 1 });

    expect(signer).toHaveBeenCalledWith('approve: lock 2026-Q2');
    type Req = RequestInit & { headers: Record<string, string> };
    const prep = spy.mock.calls[0]![1] as Req;
    const final = spy.mock.calls[1]![1] as Req;
    expect(prep.headers['x-action-prepare']).toBe('1');
    expect(prep.headers['x-action-nonce']).toBeUndefined();
    expect(prep.headers['x-action-signature']).toBeUndefined();
    expect(final.headers['x-action-prepare']).toBeUndefined();
    expect(final.headers['x-action-nonce']).toBe('n1');
    expect(final.headers['x-action-signature']).toBe('sig1');
    expect(final.headers['x-action-address']).toBe('0xabc');
    expect(final.method).toBe(prep.method);
    expect(spy.mock.calls[1]![0]).toBe(spy.mock.calls[0]![0]);
    expect(final.body === prep.body).toBe(true);
    expect(final.body).toBe(body);
    expect(final).toMatchObject({ credentials: 'include' });
  });

  it('throws NO_SIGNER and sends no final request when no signer is registered', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(prepared));
    await expect(signedFetchJson('/x', { method: 'POST', body: '{}' })).rejects.toMatchObject({ code: 'NO_SIGNER' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0]![1] as { headers: Record<string, string> }).headers['x-action-prepare']).toBe('1');
  });

  it('propagates the server error of the second request (e.g. CREDENTIAL_NOT_BOUND)', async () => {
    setActionSigner(async () => ({ signature: 's', address: '0xabc' }));
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(prepared))
      .mockResolvedValueOnce(envelope('CREDENTIAL_NOT_BOUND', 403));
    await expect(signedFetchJson('/x', { method: 'POST', body: '{}' }))
      .rejects.toMatchObject({ code: 'CREDENTIAL_NOT_BOUND', status: 403 });
  });

  it('does not retry or re-sign automatically on failure', async () => {
    const signer = vi.fn(async (_s: string) => ({ signature: 's', address: '0xabc' }));
    setActionSigner(signer);
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(prepared))
      .mockResolvedValue(envelope('ACTION_CHALLENGE_MISMATCH', 400));
    await expect(signedFetchJson('/x', { method: 'POST', body: '{}' })).rejects.toMatchObject({ code: 'ACTION_CHALLENGE_MISMATCH' });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(signer).toHaveBeenCalledTimes(1);
  });

  it('a cancelled signature throws SIGNING_CANCELLED and never sends the final request', async () => {
    setActionSigner(async () => { throw new Error('User rejected the request'); });
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(prepared));
    await expect(signedFetchJson('/x', { method: 'POST', body: '{}' })).rejects.toMatchObject({ code: 'SIGNING_CANCELLED' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ACTION_SIGNATURE_REQUIRED', 401], ['INVALID_SIGNATURE', 401], ['ACTION_CHALLENGE_MISMATCH', 400],
    ['ACTION_NONCE_USED', 409], ['CREDENTIAL_NOT_BOUND', 403], ['SIGNATURE_VERIFY_UNAVAILABLE', 503],
  ])('%s does not trigger the session-lost handler', async (code, status) => {
    // WHY: only UNAUTHENTICATED means the session is gone; a bad approval must not log the user out.
    const handler = vi.fn();
    setUnauthenticatedHandler(handler);
    setActionSigner(async () => ({ signature: 's', address: '0xabc' }));
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(prepared)).mockResolvedValueOnce(envelope(code, status));
    await expect(signedFetchJson('/x', { method: 'POST', body: '{}' })).rejects.toMatchObject({ code });
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects a malformed prepare response without signing', async () => {
    const signer = vi.fn(async (_s: string) => ({ signature: 's', address: '0xabc' }));
    setActionSigner(signer);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ nope: 1 }));
    await expect(signedFetchJson('/x', { method: 'POST', body: '{}' })).rejects.toMatchObject({ code: 'PREPARE_INVALID' });
    expect(signer).not.toHaveBeenCalled();
  });
});

describe('signedFetchJson signer failure classification', () => {
  const prepared = new Response(JSON.stringify({ nonce: 'n1', statement: 'S', expiresAt: 1 }), { status: 200 });
  afterEach(() => { setActionSigner(null); });

  async function failWith(thrown: unknown) {
    setActionSigner(async () => { throw thrown; });
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(prepared.clone());
    const err = await signedFetchJson('/x', { method: 'POST', body: '{}' }).then(() => null, (e: unknown) => e as ApiClientError);
    expect(spy).toHaveBeenCalledTimes(1); // prepare only: no final request in any failure class
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err!.status).toBe(0);
    return err!;
  }
  // Same shape @wallet-standard/errors throws for a rejected prompt (name + context.__code 4001000).
  const walletStandardRejected = Object.assign(new Error('The user rejected the request'), {
    name: 'WalletStandardError', context: { __code: 4001000 },
  });
  // dApp Kit does not export these classes; same shape as its `class X extends Error {}`.
  class WalletNotConnectedError extends Error {}
  class WalletAccountNotFoundError extends Error {}

  it.each([
    ['wallet-standard USER__REQUEST_REJECTED', walletStandardRejected],
    ['plain "User rejected the request"', new Error('User rejected the request')],
  ])('%s -> SIGNING_CANCELLED', async (_n, thrown) => {
    const err = await failWith(thrown);
    expect(err.code).toBe('SIGNING_CANCELLED');
    expect(describeApprovalError(err)).toBe('Signing was cancelled.');
  });

  it('a session failure is SIGNING_FAILED, keeps the original error as cause, and hides its text', async () => {
    // WHY: Enoki signs without a prompt, so these are failures, not cancellations; the user needs a re-login path.
    const original = new Error('Failed to retrieve an active session.');
    const err = await failWith(original);
    expect(err.code).toBe('SIGNING_FAILED');
    expect(err.cause).toBe(original);
    expect(describeApprovalError(err)).toBe('Signing failed. Sign in again with Google and retry.');
    expect(err.message).not.toContain('active session');
  });

  it.each(['Native signer not found in store.', 'Popup closed'])('%s -> SIGNING_FAILED, not cancelled', async (m) => {
    const err = await failWith(new Error(m));
    expect(err.code).toBe('SIGNING_FAILED');
  });

  it.each([
    ['WalletNotConnectedError', new WalletNotConnectedError('No wallet is connected.')],
    ['WalletAccountNotFoundError', new WalletAccountNotFoundError('No account with address 0x1 is connected to Google.')],
    ['same errors after minification (class name lost, library message kept)', new Error('No wallet is connected.')],
  ])('%s -> NO_SIGNER', async (_n, thrown) => {
    const err = await failWith(thrown);
    expect(err.code).toBe('NO_SIGNER');
    expect(describeApprovalError(err)).toBe('Sign in again with Google to approve this action.');
  });

  it.each([['a string', 'boom'], ['undefined', undefined]])('non-Error throwable (%s) -> SIGNING_FAILED', async (_n, thrown) => {
    const err = await failWith(thrown);
    expect(err.code).toBe('SIGNING_FAILED');
    expect(err.cause).toBe(thrown);
  });
});

describe('describeApprovalError', () => {
  const e = (code: string, message = 'orig') => new ApiClientError(code, message, 400);
  it.each([
    ['NO_SIGNER', 'Sign in again with Google to approve this action.'],
    ['CREDENTIAL_NOT_BOUND', 'This wallet is not linked to your account as a signing credential.'],
    ['ACTION_CHALLENGE_MISMATCH', 'This approval request changed or expired. Try again.'],
    ['ACTION_NONCE_USED', 'This approval was already submitted.'],
    ['INVALID_SIGNATURE', 'The signature could not be verified. Sign in again with Google and retry.'],
    ['SIGNATURE_VERIFY_UNAVAILABLE', 'Signature verification is temporarily unavailable. Try again shortly.'],
    ['SIGNING_CANCELLED', 'Signing was cancelled.'],
    ['SIGNING_FAILED', 'Signing failed. Sign in again with Google and retry.'],
  ])('maps %s', (code, text) => { expect(describeApprovalError(e(code))).toBe(text); });
  it('falls back to the error message for anything else', () => {
    expect(describeApprovalError(e('PERIOD_LOCKED', 'period is locked'))).toBe('period is locked');
    expect(describeApprovalError(new Error('boom'))).toBe('boom');
  });
});
