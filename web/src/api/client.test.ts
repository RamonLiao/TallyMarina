import { fetchJson, fetchJsonWithStatus, ApiClientError, setUnauthenticatedHandler } from './client';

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
