// The only place that turns a period into status words.
import type { PeriodDTO } from '../api/types';

export type MonthKind = 'upcoming' | 'active' | 'locked' | 'anchored';

export const STATUS_WORDS: Record<MonthKind, string> = {
  upcoming: 'Upcoming',
  active: 'Active',
  locked: 'Locked',
  anchored: 'Locked · Anchored',
};

export function monthKind(p: Pick<PeriodDTO, 'status' | 'anchored'>): MonthKind {
  if (p.status === 'FUTURE') return 'upcoming';
  if (p.status === 'ACTIVE') return 'active';
  return p.anchored ? 'anchored' : 'locked';
}

export const monthLabel = (p: PeriodDTO): string => `${p.periodId} · ${STATUS_WORDS[monthKind(p)]}`;

/** Locked and anchored: nothing about it can be decided. A reopened month is ACTIVE again, so it is not this. */
export const readOnlyForDecisions = (p: PeriodDTO | null | undefined): boolean => p?.status === 'LOCKED' && p.anchored;

export const lockedReason = (periodId: string): string => `${periodId} is locked`;
export const closeFirstReason = (activePeriodId: string): string => `Close ${activePeriodId} first`;
