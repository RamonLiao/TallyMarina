// The month list the API answers (GET /entities/:id/periods). Dates are written out: the app never derives them.
import type { PeriodDTO, PeriodsDTO } from '../api/types';

export const APRIL: PeriodDTO = { periodId: '2026-04', startDate: '2026-04-01', endDate: '2026-04-30', status: 'LOCKED', anchored: true, ended: true };
export const MAY: PeriodDTO = { periodId: '2026-05', startDate: '2026-05-01', endDate: '2026-05-31', status: 'LOCKED', anchored: false, ended: true };
export const JUNE: PeriodDTO = { periodId: '2026-06', startDate: '2026-06-01', endDate: '2026-06-30', status: 'ACTIVE', anchored: false, ended: true };
export const JULY: PeriodDTO = { periodId: '2026-07', startDate: '2026-07-01', endDate: '2026-07-31', status: 'FUTURE', anchored: false, ended: false };

export function periodsBody(periods: PeriodDTO[] = [APRIL, MAY, JUNE, JULY], activePeriodId = '2026-06'): PeriodsDTO {
  return {
    settings: { timezone: 'Asia/Taipei', firstPeriod: periods[0]!.periodId, fiscalYearStartMonth: 1, editable: false },
    activePeriodId,
    periods,
    rollups: [],
  };
}
