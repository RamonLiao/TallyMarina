import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReconciliationResponse } from '../api/types';
import { ApiClientError } from '../api/client';
import { getReconciliation } from '../api/endpoints';

export function useReconciliation(entityId: string | null) {
  const [data, setData] = useState<ReconciliationResponse>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  // Tracks the current request generation so stale resolutions are dropped.
  const genRef = useRef(0);

  const refetch = useCallback(async () => {
    if (!entityId) return;
    const gen = ++genRef.current;
    setLoading(true); setError(undefined);
    try {
      const json = await getReconciliation(entityId);
      if (gen === genRef.current) setData(json);
    } catch (e) {
      // Keep the message the raw-fetch version showed for HTTP failures.
      const msg = e instanceof ApiClientError ? `reconciliation ${e.status}` : (e as Error).message;
      if (gen === genRef.current) setError(msg);
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [entityId]);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  return { data, loading, error, refetch };
}
