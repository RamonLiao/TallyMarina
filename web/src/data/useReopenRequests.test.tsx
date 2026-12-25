import { it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useReopenRequests } from './useReopenRequests';

afterEach(() => { vi.unstubAllGlobals(); });

const row = (id: string) => ({
  id, periodId: 'p', status: 'OPEN', reasonCode: 'OTHER', restatementReason: 'r', affectedAmountEstimate: null,
  requestedBy: 'a@x.test', requestedAt: 1, decidedBy: null, decidedAt: null, separation: null, membersRemovedSinceLock: null,
  membersJoinedSinceLock: null,
});
const answer = (id: string) =>
  new Response(JSON.stringify({ requests: [row(id)], viewer: { isRequester: true, approvalWouldBe: null, joinedSinceLock: [] } }), { status: 200 });

it('reads the requests of one period of one company', async () => {
  const fetchMock = vi.fn(async (_url: string) => answer('r1'));
  vi.stubGlobal('fetch', fetchMock);
  const { result } = renderHook(() => useReopenRequests('acme:1', '2026-Q2'));
  await waitFor(() => expect(result.current.data?.requests[0]?.id).toBe('r1'));
  expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\/entities\/acme%3A1\/period\/reopen-requests\?periodId=2026-Q2$/);
});

it('a late answer for the previous period is never exposed', async () => {
  // WHY: an approve button bound to another period's request would reopen the wrong books.
  const pending: Array<(r: Response) => void> = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((res) => { pending.push(res); })));
  let periodId = '2026-Q1';
  const { result, rerender } = renderHook(() => useReopenRequests('e1', periodId));
  periodId = '2026-Q2';
  rerender();
  await act(async () => { pending[1]!(answer('q2')); });
  await waitFor(() => expect(result.current.data?.requests[0]?.id).toBe('q2'));
  await act(async () => { pending[0]!(answer('q1')); });
  expect(result.current.data?.requests[0]?.id).toBe('q2');
});

it('hides the previous period data on the same render the period changes', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => answer('r1')));
  let periodId = '2026-Q1';
  const { result, rerender } = renderHook(() => useReopenRequests('e1', periodId));
  await waitFor(() => expect(result.current.data).toBeDefined());
  periodId = '2026-Q2';
  rerender();
  expect(result.current.data).toBeUndefined();
});

it('a failed re-read keeps the older data and says why; the error stays until a read succeeds', async () => {
  // WHY: the screen withholds every action while `error` is set, so clearing it before an answer would offer
  // approve on data nobody has confirmed.
  const fetchMock = vi.fn(async () => answer('r1'));
  vi.stubGlobal('fetch', fetchMock);
  const { result } = renderHook(() => useReopenRequests('e1', 'p'));
  await waitFor(() => expect(result.current.data).toBeDefined());
  fetchMock.mockImplementation(async () => { throw new Error('offline'); });
  await act(() => result.current.refetch());
  expect(result.current.error).toBe('offline');
  expect(result.current.data?.requests[0]?.id).toBe('r1');
  let release!: (r: Response) => void;
  fetchMock.mockImplementation(() => new Promise<Response>((res) => { release = res; }));
  act(() => { void result.current.refetch(); });
  expect(result.current.error).toBe('offline');
  await act(async () => { release(answer('r2')); });
  await waitFor(() => expect(result.current.error).toBeUndefined());
});

it('an unreadable answer is an error, not an empty list', async () => {
  // WHY: "no requests" and "could not read the requests" must not look the same.
  vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 200 })));
  const { result } = renderHook(() => useReopenRequests('e1', 'p'));
  await waitFor(() => expect(result.current.error).toMatch(/cannot read/));
  expect(result.current.data).toBeUndefined();
});

it.each([['missing', undefined], ['not a list', 'b@x.test'], ['not a list of strings', [1]]])(
  'a viewer whose joinedSinceLock is %s is an error', async (_what, joinedSinceLock) => {
    // WHY: read as "nobody new", the approver would sign without being told the record names a newcomer.
    const viewer = { isRequester: false, approvalWouldBe: 'SEPARATED', joinedSinceLock };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ requests: [row('r1')], viewer }), { status: 200 })));
    const { result } = renderHook(() => useReopenRequests('e1', 'p'));
    await waitFor(() => expect(result.current.error).toMatch(/cannot read/));
    expect(result.current.data).toBeUndefined();
  });

it('does not fetch without a company or a period', () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  renderHook(() => useReopenRequests('', 'p'));
  renderHook(() => useReopenRequests('e1', ''));
  expect(fetchMock).not.toHaveBeenCalled();
});
