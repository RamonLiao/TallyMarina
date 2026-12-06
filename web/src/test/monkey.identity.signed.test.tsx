/**
 * Monkey tests: signedFetchJson (two-phase signed approvals) under a hostile signer and a hostile server.
 * Invariants: every failure is a classified ApiClientError whose UI text is one of the known messages; a signature
 * header is never the text "undefined" / "null" / "[object Object]" / empty; the session-lost handler runs only for
 * a 401 whose code is UNAUTHENTICATED.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiClientError, describeApprovalError, setActionSigner, setUnauthenticatedHandler, signedFetchJson } from '../api/client';

const KNOWN = new Set([
  'Sign in again with Google to approve this action.',
  'Signing was cancelled.',
  'Signing failed. Sign in again with Google and retry.',
  'The server returned an invalid approval challenge',
]);
const BOGUS = /^(undefined|null|\[object Object\]|)$/;

type Call = { url: string; headers: Record<string, string>; prepare: boolean };
let calls: Call[];
let lost: ReturnType<typeof vi.fn>;

/** `prepare` / `final` are what the server answers to the first and second request. */
function server(prepare: () => Response, final: () => Response = () => new Response('{}', { status: 200 })) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const isPrepare = headers['x-action-prepare'] === '1';
    calls.push({ url, headers, prepare: isPrepare });
    return isPrepare ? prepare() : final();
  }));
}
const okPrepare = (extra: object = {}) => () => new Response(JSON.stringify({ nonce: 'n1', statement: 'S', expiresAt: Date.now() + 60_000, ...extra }), { status: 200 });
const envelope = (status: number, code: string) => () => new Response(JSON.stringify({ error: { code, message: `raw ${code}` } }), { status });

async function failure(p: Promise<unknown>): Promise<ApiClientError> {
  try { await p; } catch (e) {
    expect(e).toBeInstanceOf(ApiClientError); // a raw TypeError / string would reach the UI as garbage
    return e as ApiClientError;
  }
  throw new Error('expected the signed request to fail');
}
const run = () => signedFetchJson('/x', { method: 'POST', body: '{}' });
const allHeaderValuesSane = () => calls.every((c) => Object.values(c.headers).every((v) => typeof v === 'string' && !BOGUS.test(v)));

beforeEach(() => {
  lost = vi.fn();
  setUnauthenticatedHandler(lost);
  setActionSigner(async () => ({ signature: 'SIG', address: '0xabc' }));
});
afterEach(() => { setActionSigner(null); setUnauthenticatedHandler(null); vi.unstubAllGlobals(); });

it.each([
  ['undefined', undefined, 'Signing failed. Sign in again with Google and retry.'],
  ['a string', 'boom', 'Signing failed. Sign in again with Google and retry.'],
  ['an object without a message', { code: 7 }, 'Signing failed. Sign in again with Google and retry.'],
  ['null', null, 'Signing failed. Sign in again with Google and retry.'],
  ['an Error whose message contains "cancel"', new Error('User cancelled the request'), 'Signing was cancelled.'],
  ['an Error with an empty message', new Error(''), 'Signing failed. Sign in again with Google and retry.'],
] as const)('the signer throws %s: classified, one request only, nothing signed is sent', async (_n, thrown, shown) => {
  server(okPrepare());
  setActionSigner(async () => { throw thrown; });
  const e = await failure(run());
  expect(describeApprovalError(e)).toBe(shown);
  expect(calls.map((c) => c.prepare)).toEqual([true]); // the real request never leaves without a signature
  expect(lost).not.toHaveBeenCalled();
});

it.each([
  ['undefined', undefined],
  ['an empty object', {}],
  ['no signature', { address: '0xabc' }],
  ['no address', { signature: 'SIG' }],
  ['a non-string signature', { signature: { x: 1 }, address: '0xabc' }],
  ['a numeric address', { signature: 'SIG', address: 7 }],
  ['an empty signature', { signature: '', address: '0xabc' }],
])('the signer RETURNS %s: no signature header with a bogus value is ever sent', async (_n, returned) => {
  server(okPrepare());
  setActionSigner((async () => returned) as never);
  const e = await failure(run());
  expect(KNOWN.has(describeApprovalError(e))).toBe(true);
  expect(calls.filter((c) => !c.prepare)).toEqual([]);
  expect(allHeaderValuesSane()).toBe(true);
});

it('without a registered signer the prepare request is sent and nothing else; the user is told to sign in again', async () => {
  server(okPrepare());
  setActionSigner(null);
  const e = await failure(run());
  expect(describeApprovalError(e)).toBe('Sign in again with Google to approve this action.');
  expect(calls).toHaveLength(1);
});

it.each([
  ['no nonce', () => new Response(JSON.stringify({ statement: 'S' }), { status: 200 })],
  ['a numeric nonce', () => new Response(JSON.stringify({ nonce: 5, statement: 'S' }), { status: 200 })],
  ['no statement', () => new Response(JSON.stringify({ nonce: 'n' }), { status: 200 })],
  ['a non-JSON body', () => new Response('<html>oops</html>', { status: 200 })],
  ['a 2xx with an empty body', () => new Response('', { status: 200 })],
  ['a JSON null', () => new Response('null', { status: 200 })],
  ['a JSON array', () => new Response('[]', { status: 200 })],
])('prepare answers %s: PREPARE_INVALID, the signer is never asked', async (_n, prepare) => {
  server(prepare);
  const signer = vi.fn(async () => ({ signature: 'SIG', address: '0xabc' }));
  setActionSigner(signer);
  const e = await failure(run());
  expect(e.code).toBe('PREPARE_INVALID');
  expect(signer).not.toHaveBeenCalled();
  expect(calls).toHaveLength(1);
});

it('prepare answers with an expiry in the past: the client does not judge expiry (the server does); the outcome is still classified', async () => {
  // Observation, not pinned: the client ignores expiresAt. Invariant only: either success or a classified failure.
  server(okPrepare({ expiresAt: 1 }), envelope(401, 'ACTION_CHALLENGE_MISMATCH'));
  const e = await failure(run());
  expect(describeApprovalError(e)).toBe('This approval request changed or expired. Try again.');
  expect(allHeaderValuesSane()).toBe(true);
});

it.each([
  ['a 500 with a non-JSON body', () => new Response('<html>', { status: 500 })],
  ['a 401 with a non-JSON body', () => new Response('nope', { status: 401 })],
  ['a 401 whose code is not UNAUTHENTICATED', envelope(401, 'SOMETHING_ELSE')],
  ['a 403 whose code is UNAUTHENTICATED', envelope(403, 'UNAUTHENTICATED')],
  ['a 200 whose body is an error-looking envelope', () => new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED' } }), { status: 200 })],
])('prepare answers %s: no session-lost, no signing', async (_n, prepare) => {
  server(prepare);
  const signer = vi.fn(async () => ({ signature: 'SIG', address: '0xabc' }));
  setActionSigner(signer);
  try { await run(); } catch { /* a 200 envelope is a successful prepare without a nonce: PREPARE_INVALID */ }
  expect(lost).not.toHaveBeenCalled();
  expect(signer).not.toHaveBeenCalled();
});

it('the second request answers 401 INVALID_SIGNATURE: the classified message, and the session is NOT treated as lost', async () => {
  server(okPrepare(), envelope(401, 'INVALID_SIGNATURE'));
  const e = await failure(run());
  expect(describeApprovalError(e)).toBe('The signature could not be verified. Sign in again with Google and retry.');
  expect(lost).not.toHaveBeenCalled();
  expect(calls.filter((c) => !c.prepare)).toHaveLength(1); // no automatic retry, no silent re-sign
});

it('the second request answers 401 UNAUTHENTICATED: the session-lost handler runs exactly once', async () => {
  server(okPrepare(), envelope(401, 'UNAUTHENTICATED'));
  const e = await failure(run());
  expect(e.status).toBe(401);
  expect(lost).toHaveBeenCalledTimes(1);
  expect(typeof describeApprovalError(e)).toBe('string');
  expect(describeApprovalError(e)).not.toBe('');
});

it('the second request answers 409 with an unknown code: the server message is shown, session intact', async () => {
  server(okPrepare(), envelope(409, 'PERIOD_ILLEGAL'));
  const e = await failure(run());
  expect(e.status).toBe(409);
  expect(describeApprovalError(e)).toBe('raw PERIOD_ILLEGAL');
  expect(lost).not.toHaveBeenCalled();
});

it('the second request answers a 500 with an HTML body: a readable message, not an empty one', async () => {
  server(okPrepare(), () => new Response('<html>Bad gateway</html>', { status: 502 }));
  const e = await failure(run());
  expect(describeApprovalError(e)).toBe('HTTP 502');
});

it('the second request fails at the network: the failure reaches the caller and no second attempt is made', async () => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => {
    const h = (init.headers ?? {}) as Record<string, string>;
    calls.push({ url: '', headers: h, prepare: h['x-action-prepare'] === '1' });
    if (h['x-action-prepare'] === '1') return okPrepare()();
    throw new TypeError('Failed to fetch');
  }));
  await expect(run()).rejects.toThrow('Failed to fetch');
  expect(calls.filter((c) => !c.prepare)).toHaveLength(1);
  expect(lost).not.toHaveBeenCalled();
});

it('hostile statement and nonce text is handed to the signer verbatim and the nonce header is the server\'s string', async () => {
  server(okPrepare({ nonce: '<img src=x onerror=alert(1)>'.repeat(3), statement: '\u202Eevil\u200B'.repeat(1000) }));
  const signer = vi.fn(async (s: string) => ({ signature: `sig:${s.length}`, address: '0xabc' }));
  setActionSigner(signer);
  await run();
  expect(signer).toHaveBeenCalledWith('\u202Eevil\u200B'.repeat(1000));
  expect(calls[1]!.headers['x-action-nonce']).toBe('<img src=x onerror=alert(1)>'.repeat(3));
});

it('triple concurrent signed requests: each is its own two-phase exchange (count reported, not pinned)', async () => {
  server(okPrepare());
  await Promise.all([run(), run(), run()]);
  console.info(`[monkey] 3 concurrent signedFetchJson calls sent ${calls.length} requests (${calls.filter((c) => c.prepare).length} prepare)`);
  expect(calls.filter((c) => !c.prepare).length).toBeGreaterThan(0);
  expect(allHeaderValuesSane()).toBe(true);
});

it('the server answers the signed request with an error envelope whose message is empty: the user is still given words', async () => {
  server(okPrepare(), () => new Response(JSON.stringify({ error: { code: 'PERIOD_ILLEGAL', message: '' } }), { status: 409 }));
  const e = await failure(run());
  expect(describeApprovalError(e).trim()).not.toBe('');
});

it.each([['undefined', undefined], ['null', null], ['an object', {}], ['an Error with no message', new Error('')]])('describeApprovalError(%s) never returns an empty or "undefined" text', (_n, e) => {
  const text = describeApprovalError(e);
  expect(text.trim()).not.toBe('');
  expect(text).not.toMatch(/^(undefined|null|\[object Object\])$/);
});
