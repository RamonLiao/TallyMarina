import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Db } from '../store/db.js';
import type { AuthDeps } from '../auth/ports.js';
import { entityAccess, fromParam } from './access.js';
import { ApiError } from './errors.js';
import { optStr } from './body.js';
import { commitActionSignature } from '../auth/actionSignature.js';
import { REOPEN_REASON_CODES, type ReopenReasonCode } from '../periodLock/state.js';
import { judgeSeparation } from '../periodLock/separation.js';
import {
  approveReopenRequest, closeReopenRequest, countMembers, createReopenRequest, joinedSinceLock, listReopenRequests,
  type Actor, type ReopenRequestRow,
} from '../periodLock/reopenRequests.js';

/** A request as sent to the browser: no company id and no account ids. */
export type ReopenRequestDTO = Omit<ReopenRequestRow, 'entityId' | 'requestedByAccount' | 'decidedByAccount'>;

function toDTO({ entityId: _e, requestedByAccount: _r, decidedByAccount: _d, ...dto }: ReopenRequestRow): ReopenRequestDTO {
  return dto;
}

type Body = { periodId?: unknown; restatementReason?: unknown; reasonCode?: unknown; affectedAmountEstimate?: unknown };

/** No default period: a reopen is asked for one named period, or not at all. */
function requiredPeriodId(body: unknown): string {
  const periodId = optStr((body as Body | null | undefined)?.periodId, 'periodId');
  if (!periodId) throw new ApiError(400, 'VALIDATION', 'periodId is required');
  return periodId;
}

const requestIdOf = (req: FastifyRequest): string => (req.params as { requestId: string }).requestId;
const actorOf = (req: FastifyRequest): Actor => ({ accountId: req.auth!.accountId, email: req.auth!.email });

/** Reopening a locked period: one member asks, then the request is approved or closed. Each write is signed. */
export function registerReopenRoutes(app: FastifyInstance, deps: { db: Db; auth: AuthDeps }): void {
  const { db, auth } = deps;
  const access = entityAccess(fromParam('id'));
  const base = '/entities/:id/period/reopen-requests';

  // Target functions run before the challenge is written, so a bad periodId never gets a statement to sign.
  const requestSigned = { action: 'period.reopen.request', target: (r: FastifyRequest) => `period:${requiredPeriodId(r.body)}` };
  const decisionSigned = (action: string) => ({ action, target: (r: FastifyRequest) => `reopen_request:${requestIdOf(r)}` });

  /** The store write and the signature evidence commit or roll back together. */
  const signedWrite = <T>(req: FastifyRequest, write: () => T): T => db.transaction(() => {
    const out = write();
    commitActionSignature(db, req);
    return out;
  })();

  app.get<{ Querystring: { periodId?: unknown } }>(base, { config: { access } }, async (req) => {
    const periodId = req.query.periodId;
    if (periodId === undefined || periodId === '') throw new ApiError(400, 'PERIOD_ID_REQUIRED', 'periodId query param is required');
    if (typeof periodId !== 'string') throw new ApiError(400, 'VALIDATION', 'periodId must be a string');
    const requests = listReopenRequests(db, req.entityId!, periodId);
    const open = requests.find((r) => r.status === 'OPEN');
    const viewer = open
      ? {
          isRequester: open.requestedByAccount === req.auth!.accountId,
          approvalWouldBe: judgeSeparation({
            requesterAccountId: open.requestedByAccount, approverAccountId: req.auth!.accountId,
            memberCount: countMembers(db, req.entityId!),
          }),
          joinedSinceLock: joinedSinceLock(db, open, req.auth!.email),
        }
      : { isRequester: false, approvalWouldBe: null, joinedSinceLock: [] };
    return { requests: requests.map(toDTO), viewer };
  });

  app.post<{ Body: Body }>(base, { config: { access, signed: requestSigned } }, async (req, reply) => {
    const b: Body = req.body ?? {};
    const periodId = requiredPeriodId(b);
    const restatementReason = (optStr(b.restatementReason, 'restatementReason') ?? '').trim();
    const affectedAmountEstimate = optStr(b.affectedAmountEstimate, 'affectedAmountEstimate') ?? null;
    const reasonCode = optStr(b.reasonCode, 'reasonCode');
    if (!restatementReason) throw new ApiError(400, 'VALIDATION', 'restatementReason required');
    if (restatementReason.length > 512) throw new ApiError(400, 'VALIDATION', 'restatementReason exceeds 512 chars');
    if (!reasonCode || !REOPEN_REASON_CODES.includes(reasonCode as ReopenReasonCode)) {
      throw new ApiError(400, 'VALIDATION', `unknown reasonCode ${reasonCode}`);
    }
    if (affectedAmountEstimate !== null && affectedAmountEstimate.length > 64) {
      throw new ApiError(400, 'VALIDATION', 'affectedAmountEstimate exceeds 64 chars');
    }
    const request = signedWrite(req, () => createReopenRequest(db, {
      entityId: req.entityId!, periodId, reasonCode: reasonCode as ReopenReasonCode, restatementReason,
      affectedAmountEstimate, actor: actorOf(req), now: auth.now(),
    }));
    return reply.code(201).send({ request: toDTO(request) });
  });

  app.post(`${base}/:requestId/approve`, { config: { access, signed: decisionSigned('period.reopen.approve') } }, async (req) => {
    const { request, lock } = signedWrite(req, () => approveReopenRequest(db, {
      entityId: req.entityId!, requestId: requestIdOf(req), actor: actorOf(req), now: auth.now(),
    }));
    return { request: toDTO(request), lock };
  });

  app.post(`${base}/:requestId/close`, { config: { access, signed: decisionSigned('period.reopen.close') } }, async (req) => {
    const request = signedWrite(req, () => closeReopenRequest(db, {
      entityId: req.entityId!, requestId: requestIdOf(req), actor: actorOf(req), now: auth.now(),
    }));
    return { request: toDTO(request) };
  });
}
