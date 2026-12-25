import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReopenRequestsResponse } from '../api/types';
import { getReopenRequests } from '../api/endpoints';

interface FetchedState {
  entityId: string;
  periodId: string;
  data?: ReopenRequestsResponse;
  error?: string;
}

/**
 * The reopen requests of one period. Same generation and render-time gate as useCloseCockpit. Unlike it, a failed
 * re-read keeps the older data beside `error`, and `error` stays until a read succeeds: the screen offers no action
 * while it is set.
 */
export function useReopenRequests(entityId: string, periodId: string) {
  const [state, setState] = useState<FetchedState>(() => ({ entityId, periodId }));
  const [loading, setLoading] = useState(false);
  const genRef = useRef(0);

  const refetch = useCallback(async () => {
    if (!entityId || !periodId) return;
    const gen = ++genRef.current;
    setLoading(true);
    try {
      const data = await getReopenRequests(entityId, periodId);
      if (gen === genRef.current) setState({ entityId, periodId, data });
    } catch (e) {
      if (gen === genRef.current) {
        setState((prev) => ({
          entityId,
          periodId,
          data: prev.entityId === entityId && prev.periodId === periodId ? prev.data : undefined,
          error: (e as Error).message,
        }));
      }
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [entityId, periodId]);

  useEffect(() => { void refetch(); }, [refetch]);

  const fresh = state.entityId === entityId && state.periodId === periodId;
  return { data: fresh ? state.data : undefined, loading, error: fresh ? state.error : undefined, refetch };
}
