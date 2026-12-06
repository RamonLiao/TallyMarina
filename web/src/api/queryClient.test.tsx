// WHY: a member removed from a company gets 404 ENTITY_NOT_FOUND on every route keyed by that company.
// The client must notice app-wide (any query or mutation) and refresh the company list, once, without looping.
import type { ReactNode } from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { focusManager, MutationObserver, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { EntityDTO } from './types';
import { ApiClientError } from './client';
import * as endpoints from './endpoints';
import { useEntities, useEvents } from './hooks';
import { createAppQueryClient } from './queryClient';

const gone = () => new ApiClientError('ENTITY_NOT_FOUND', 'no entity e1', 404);
const entity = { id: 'e1', displayName: 'Acme', chainObjectId: null, capObjectId: null, originalPackageId: null };
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

afterEach(() => { vi.restoreAllMocks(); focusManager.setFocused(undefined); });

function mountEntities(client = createAppQueryClient({ retry: false })) {
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const view = renderHook(() => useEntities(), { wrapper });
  return { client, wrapper, ...view };
}

const failQuery = (client: ReturnType<typeof createAppQueryClient>, key: string[], err: unknown) =>
  client.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(err), retry: false }).catch(() => undefined);

it('a failing query with 404 ENTITY_NOT_FOUND refreshes the company list', async () => {
  const list = vi.spyOn(endpoints, 'listEntities').mockResolvedValue([entity]);
  const { client, result } = mountEntities();
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  await failQuery(client, ['events', 'e1'], gone());
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
});

it('a failing mutation with 404 ENTITY_NOT_FOUND refreshes the company list', async () => {
  const list = vi.spyOn(endpoints, 'listEntities').mockResolvedValue([entity]);
  const { client, result } = mountEntities();
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  await new MutationObserver(client, { mutationFn: () => Promise.reject(gone()) }).mutate().catch(() => undefined);
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
});

it('a 404 with a different code (EVENT_NOT_FOUND, ADDRESS_NOT_FOUND) does not refresh the company list', async () => {
  const list = vi.spyOn(endpoints, 'listEntities').mockResolvedValue([entity]);
  const { client, result } = mountEntities();
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  await failQuery(client, ['events', 'e1'], new ApiClientError('EVENT_NOT_FOUND', 'no event', 404));
  await new MutationObserver(client, { mutationFn: () => Promise.reject(new ApiClientError('ADDRESS_NOT_FOUND', 'no address', 404)) }).mutate().catch(() => undefined);
  await failQuery(client, ['events', 'e1'], new ApiClientError('ENTITY_NOT_FOUND', 'wrong status', 500));
  await tick();
  expect(list).toHaveBeenCalledTimes(1);
});

it('an error of the company-list query itself does not trigger another refresh (no loop)', async () => {
  // The worst case: the list request itself answers 404 ENTITY_NOT_FOUND.
  const list = vi.spyOn(endpoints, 'listEntities').mockRejectedValue(gone());
  const { result } = mountEntities();
  await waitFor(() => expect(result.current.isError).toBe(true));
  await tick(200);
  expect(list).toHaveBeenCalledTimes(1);
});

it('several requests failing together refresh the list once', async () => {
  const list = vi.spyOn(endpoints, 'listEntities').mockResolvedValue([entity]);
  const { client, result } = mountEntities();
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  await Promise.all([
    failQuery(client, ['events', 'e1'], gone()),
    failQuery(client, ['journal', 'e1'], gone()),
    failQuery(client, ['anchors', 'e1'], gone()),
  ]);
  await tick(100);
  expect(list).toHaveBeenCalledTimes(2);
});

it('window focus refetches the company list and nothing else', async () => {
  // focusManager.setFocused drives the same path react-query's window listener does; jsdom's
  // visibilitychange/focus events are not reliable enough to assert call counts on.
  const list = vi.spyOn(endpoints, 'listEntities').mockResolvedValue([entity]);
  const events = vi.spyOn(endpoints, 'listEvents').mockResolvedValue([]);
  const client = createAppQueryClient({ retry: false, staleTime: 0 });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const a = renderHook(() => useEntities(), { wrapper });
  const b = renderHook(() => useEvents('e1'), { wrapper });
  await waitFor(() => expect(a.result.current.isSuccess && b.result.current.isSuccess).toBe(true));
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  await tick(100);
  expect(events).toHaveBeenCalledTimes(1);
});

it('a company-gone refresh is requested AFTER the 404: it never reuses a list fetch that was already in flight', async () => {
  // The in-flight fetch was answered by the server before the removal, so it will settle with the OLD list.
  let resolveStale!: (l: EntityDTO[]) => void;
  const list = vi.spyOn(endpoints, 'listEntities')
    .mockResolvedValueOnce([entity])
    .mockReturnValueOnce(new Promise<EntityDTO[]>((r) => { resolveStale = r; }))
    .mockResolvedValue([]);
  const { client, result } = mountEntities();
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  void client.invalidateQueries({ queryKey: ['entities'] }); // fetch #2, deferred, will return the old list
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  await failQuery(client, ['events', 'e1'], gone()); // the 404 arrives while #2 is in flight
  await waitFor(() => expect(list).toHaveBeenCalledTimes(3)); // a fresh request made after the 404
  resolveStale([entity]); // the stale answer settles late and must not win
  await tick(100);
  expect(client.getQueryData(['entities'])).toEqual([]);
});
