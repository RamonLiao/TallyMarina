import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { qk } from '../../api/hooks';
import { useEntityCtx } from '../../app/EntityContext';

/** The selected company can no longer be read: refresh the list first, then deselect, so the gate sees fresh data. */
export function useCompanyGone(): () => Promise<void> {
  const qc = useQueryClient();
  const { setEntity } = useEntityCtx();
  return useCallback(async () => {
    await qc.invalidateQueries({ queryKey: qk.entities() });
    setEntity(null);
  }, [qc, setEntity]);
}
