import { notifyManager } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { EntityDTO, PeriodDTO, PeriodRollupDTO, PeriodSettingsDTO } from '../api/types';
import { usePeriods } from '../data/usePeriods';
import { STEPS, type StepId } from './steps';

interface EntityCtx {
  entity: EntityDTO | null;
  setEntity(e: EntityDTO | null): void;
  step: StepId;
  setStep(s: StepId): void;
  goNext(): void;
  /** The month the switcher shows. Empty while the company's month list is not known: nothing is substituted. */
  periodId: string;
  period: PeriodDTO | null;
  periods: PeriodDTO[];
  activePeriodId: string;
  /** The quarters and years the server groups the months into. */
  rollups: PeriodRollupDTO[];
  /** Null while the list is not known. */
  periodSettings: PeriodSettingsDTO | null;
  /** Also resets the close flow to its first step. */
  setPeriodId(id: string): void;
  /** True when the list was read successfully. */
  refetchPeriods(): Promise<boolean>;
  /** The list could not be read and nothing is known. */
  periodsFailed: boolean;
  periodsFetching: boolean;
}

const Ctx = createContext<EntityCtx | null>(null);
const NO_PERIODS: PeriodDTO[] = [];
const NO_ROLLUPS: PeriodRollupDTO[] = [];

const storageKey = (entityId: string) => `tally.period.${entityId}`;
// Storage may be unavailable (private mode): the choice then lasts as long as the page.
function readStored(entityId: string): string | null {
  try { return sessionStorage.getItem(storageKey(entityId)); } catch { return null; }
}
function writeStored(entityId: string, periodId: string | null): void {
  try {
    if (periodId === null) sessionStorage.removeItem(storageKey(entityId));
    else sessionStorage.setItem(storageKey(entityId), periodId);
  } catch { /* see readStored */ }
}

export function EntityProvider({ children }: { children: ReactNode }) {
  const [entity, setEntity] = useState<EntityDTO | null>(null);
  const [step, setStep] = useState<StepId>('ingest');
  // Per company: the month on screen. Held so that a later list (after a lock) does not move it under the reader.
  const [shown, setShown] = useState<Record<string, string>>({});
  const { data: list, errorUpdateCount, isFetching, refetch } = usePeriods(entity?.id);

  const periods = list?.periods ?? NO_PERIODS;
  const wanted = entity ? (shown[entity.id] ?? readStored(entity.id)) : null;
  const has = (id: string | null | undefined) => periods.find((p) => p.periodId === id);
  const period = has(wanted) ?? has(list?.activePeriodId) ?? null;
  const periodId = period?.periodId ?? '';
  if (entity && periodId && shown[entity.id] !== periodId) setShown({ ...shown, [entity.id]: periodId });

  // A stored month the company does not have is dropped.
  useEffect(() => {
    if (!entity || !list) return;
    const stored = readStored(entity.id);
    if (stored !== null && !list.periods.some((p) => p.periodId === stored)) writeStored(entity.id, null);
  }, [entity, list]);

  const setPeriodId = useCallback((id: string) => {
    if (!entity || id === periodId) return;
    writeStored(entity.id, id);
    setShown((prev) => ({ ...prev, [entity.id]: id }));
    // Here and not in an effect: a caller that sets a step right after (the pending anchor) must come last.
    setStep('ingest');
  }, [entity, periodId]);

  const refetchPeriods = useCallback(async () => {
    const { isError } = await refetch();
    // react-query settles the promise before it tells its subscribers: resolve only once the screen has the list, or
    // a caller that then stops being busy shows one frame of the old status.
    await new Promise<void>((resolve) => notifyManager.schedule(() => resolve()));
    return !isError;
  }, [refetch]);

  const value = useMemo<EntityCtx>(() => ({
    entity,
    setEntity,
    step,
    setStep,
    periodId,
    period,
    periods,
    activePeriodId: list?.activePeriodId ?? '',
    rollups: list?.rollups ?? NO_ROLLUPS,
    periodSettings: list?.settings ?? null,
    setPeriodId,
    refetchPeriods,
    periodsFailed: !list && errorUpdateCount > 0,
    periodsFetching: isFetching,
    goNext: () => {
      setStep((prev) => {
        const idx = STEPS.findIndex((s) => s.id === prev);
        // Clamp at last step (Anchor) — never advance past it
        const clampedIdx = Math.min(idx + 1, STEPS.length - 1);
        return STEPS[clampedIdx]!.id;
      });
    },
  }), [entity, step, periodId, period, periods, list, setPeriodId, refetchPeriods, errorUpdateCount, isFetching]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useEntityCtx(): EntityCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('useEntityCtx must be used within EntityProvider');
  return v;
}
