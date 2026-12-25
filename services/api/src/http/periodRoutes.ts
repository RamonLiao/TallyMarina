import type { FastifyInstance } from 'fastify';
import type { Db } from '../store/db.js';
import type { AuthDeps } from '../auth/ports.js';
import { entityAccess, fromParam } from './access.js';
import { ApiError } from './errors.js';
import { getPeriodLock } from '../periodLock/store.js';
import { isAnchoredMonth } from '../store/snapshotStore.js';
import { rollups, type Rollup } from '../period/calendar.js';
import { changePeriodSettings, settingsEditable, type GivenSettings } from '../period/settings.js';
import { activePeriodId, getPeriodSettings, hasOpenMonth, listPeriodRows, type PeriodSettings } from '../period/store.js';

export interface PeriodsDTO {
  settings: PeriodSettings & { editable: boolean };
  activePeriodId: string;
  /** Ascending. `anchored`: some version of the month is on chain, also while it is reopened. */
  periods: {
    periodId: string; startDate: string; endDate: string;
    status: 'LOCKED' | 'ACTIVE' | 'FUTURE'; anchored: boolean; ended: boolean;
  }[];
  rollups: (Rollup & { hasOpen: boolean })[];
}

/** Fills the months up to the current one first (design 1c §5), through `activePeriodId`. */
function periodsDTO(db: Db, entityId: string, now: number): PeriodsDTO {
  const active = activePeriodId(db, entityId, now);
  const settings = getPeriodSettings(db, entityId);
  const rows = listPeriodRows(db, entityId);
  return {
    settings: { ...settings, editable: settingsEditable(db, entityId) },
    activePeriodId: active,
    periods: rows.map((p) => ({
      periodId: p.periodId, startDate: p.startDate, endDate: p.endDate,
      status: getPeriodLock(db, entityId, p.periodId).status === 'LOCKED' ? 'LOCKED' : p.periodId === active ? 'ACTIVE' : 'FUTURE',
      anchored: isAnchoredMonth(db, entityId, p.periodId),
      ended: now >= Date.parse(p.endAt),
    })),
    rollups: rollups(rows.map((p) => p.periodId), settings.fiscalYearStartMonth)
      .map((r) => ({ ...r, hasOpen: hasOpenMonth(db, entityId, r.from, r.to) })),
  };
}

const FIELDS: readonly string[] = ['timezone', 'firstPeriod', 'fiscalYearStartMonth'] satisfies (keyof PeriodSettings)[];

/** A misspelt setting must not be answered as if it had been changed. */
function givenSettings(body: unknown): GivenSettings {
  const keys = body !== null && typeof body === 'object' ? Object.keys(body) : [];
  if (keys.length === 0 || keys.some((k) => !FIELDS.includes(k))) {
    throw new ApiError(400, 'VALIDATION', `the body must hold one or more of ${FIELDS.join(', ')}, and nothing else`);
  }
  return body as GivenSettings;
}

/** A company's accounting months, and the settings they are made from. */
export function registerPeriodRoutes(app: FastifyInstance, deps: { db: Db; auth: AuthDeps }): void {
  const { db, auth } = deps;
  const entityScoped = { config: { access: entityAccess(fromParam('id')) } };

  app.get('/entities/:id/periods', entityScoped, async (req) => periodsDTO(db, req.entityId!, auth.now()));

  app.patch('/entities/:id/period-settings', entityScoped, async (req) => {
    changePeriodSettings(db, req.entityId!, givenSettings(req.body), req.auth!.email, auth.now());
    return periodsDTO(db, req.entityId!, auth.now());
  });
}
