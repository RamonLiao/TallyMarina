import { MutationCache, QueryCache, QueryClient, type QueryClientConfig } from '@tanstack/react-query';
import { ApiClientError } from './client';

const ENTITIES_KEY = ['entities'] as const;

/** The server's answer to a non-member on any route keyed by a company id. */
function isCompanyLost(e: unknown): boolean {
  return e instanceof ApiClientError && e.status === 404 && e.code === 'ENTITY_NOT_FOUND';
}

/**
 * Losing access to a company shows up as 404 ENTITY_NOT_FOUND on whatever request happens to run next.
 * Any query or mutation failing that way refreshes the company list; the App gate deselects the company
 * once the list no longer has it (the one deselection path). Never reacts to the list query's own errors.
 */
export function createAppQueryClient(queryDefaults: NonNullable<NonNullable<QueryClientConfig['defaultOptions']>['queries']> = {}): QueryClient {
  let refreshing: Promise<void> | null = null;
  const onLost = (error: unknown, queryKey?: readonly unknown[]) => {
    if (queryKey?.[0] === ENTITIES_KEY[0] || !isCompanyLost(error) || refreshing) return;
    // Default cancelRefetch: an in-flight list fetch may have been answered before the removal, so the list
    // that settles must be one requested after this 404. `refreshing` still coalesces 404s during OUR refresh.
    refreshing = client.invalidateQueries({ queryKey: ENTITIES_KEY })
      .finally(() => { refreshing = null; });
  };
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError: (error, query) => onLost(error, query.queryKey) }),
    mutationCache: new MutationCache({ onError: (error) => onLost(error) }),
    defaultOptions: {
      queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 2_000, ...queryDefaults },
    },
  });
  return client;
}

export const appQueryClient = createAppQueryClient();
