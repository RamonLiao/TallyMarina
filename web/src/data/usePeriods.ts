import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getPeriods } from '../api/endpoints';
import { onChainActionDone } from './cockpitSignal';

/**
 * The company's months. Re-read on window focus (another tab may have locked one) and when a chain action of this
 * company completes (a month just anchored becomes read-only). A failed re-read keeps the list already known.
 */
export function usePeriods(entityId: string | undefined) {
  const query = useQuery({
    queryKey: ['periods', entityId ?? ''],
    queryFn: () => getPeriods(entityId!),
    enabled: !!entityId,
    refetchOnWindowFocus: true,
  });
  const { refetch } = query;
  useEffect(() => onChainActionDone((id) => { if (id === entityId) void refetch(); }), [entityId, refetch]);
  return query;
}
