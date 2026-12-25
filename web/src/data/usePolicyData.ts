import { useCallback, useEffect, useRef, useState } from 'react';
import type { JournalDTO, EventDTO, PolicyActiveDTO, PolicyDocDTO, CoaRuleDTO } from '../api/types';
import { getJournal, listEvents, getPolicyActive, patchPolicySet, putCoaMapping } from '../api/endpoints';

interface PolicyValue {
  policy: PolicyActiveDTO;
  journal: JournalDTO[];
  events: EventDTO[];
}

interface FetchedState {
  entityId: string;
  periodId: string;
  value?: PolicyValue;
  error?: string;
}

export function usePolicyData(entityId: string, periodId: string) {
  // Store fetched payload paired with the entityId it was fetched FOR.
  // Render-time gate (state.entityId === entityId) ensures the exposed data
  // always belongs to the current entity, even if a prior-entity in-flight fetch
  // resolves late. No post-commit effect can close this race; only a same-render
  // check can.
  const [state, setState] = useState<FetchedState>(() => ({ entityId, periodId }));
  const [loading, setLoading] = useState(false);
  const genRef = useRef(0);

  const refetch = useCallback(async () => {
    if (!entityId || !periodId) return;
    const capturedEntityId = entityId;
    const gen = ++genRef.current;
    setLoading(true);
    setState((prev) => ({ ...prev, error: undefined }));
    try {
      const [policy, journal, events] = await Promise.all([
        getPolicyActive(capturedEntityId),
        getJournal(capturedEntityId, periodId),
        listEvents(capturedEntityId, periodId),
      ]);
      if (gen === genRef.current) {
        setState({ entityId: capturedEntityId, periodId, value: { policy, journal, events } });
      }
    } catch (e) {
      if (gen === genRef.current) {
        setState({ entityId: capturedEntityId, periodId, error: (e as Error).message });
      }
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [entityId, periodId]);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  // Render-time gate: expose data/error only when the stored entityId matches
  // the current entityId. This fires on every render so the moment entityId
  // changes the consumer sees undefined data — no stale frame, no effect delay.
  const fresh = state.entityId === entityId && state.periodId === periodId;
  const data = fresh ? state.value : undefined;
  const error = fresh ? state.error : undefined;

  // Mutations: throw on API error (caller renders the message — never swallow),
  // and on success await refetch() before resolving so consumers see fresh data.
  const applyPolicyChanges = useCallback(
    async (changes: Partial<PolicyDocDTO>, reason: string) => {
      await patchPolicySet({ entity: entityId, reason, changes });
      await refetch();
    },
    [entityId, refetch],
  );

  const applyCoaMapping = useCallback(
    async (rules: CoaRuleDTO[], reason: string) => {
      await putCoaMapping({ entity: entityId, reason, rules });
      await refetch();
    },
    [entityId, refetch],
  );

  return { data, loading, error, refetch, applyPolicyChanges, applyCoaMapping };
}
