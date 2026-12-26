import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReconciliationResponse } from '../api/types';
import { ApiClientError } from '../api/client';
import { getReconciliation } from '../api/endpoints';

interface FetchedState {
  key: string;
  data?: ReconciliationResponse;
  error?: string;
}

export function useReconciliation(entityId: string | null, periodId: string) {
  // The answer is kept with the company and month it was asked for, and shown only for those.
  const key = `${entityId}|${periodId}`;
  const [state, setState] = useState<FetchedState>(() => ({ key }));
  const [loading, setLoading] = useState(false);
  // Tracks the current request generation so stale resolutions are dropped.
  const genRef = useRef(0);

  const refetch = useCallback(async () => {
    if (!entityId || !periodId) return;
    const gen = ++genRef.current;
    setLoading(true); setState((prev) => ({ ...prev, error: undefined }));
    try {
      const json = await getReconciliation(entityId, periodId);
      if (gen === genRef.current) setState({ key, data: json });
    } catch (e) {
      // Keep the message the raw-fetch version showed for HTTP failures.
      const msg = e instanceof ApiClientError ? `reconciliation ${e.status}` : (e as Error).message;
      if (gen === genRef.current) setState({ key, error: msg });
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [entityId, periodId, key]);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  const fresh = state.key === key;
  return { data: fresh ? state.data : undefined, loading, error: fresh ? state.error : undefined, refetch };
}
