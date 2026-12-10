import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../http/errors.js';
import { entityAccess, fromParam } from '../http/access.js';
import { executeChainTx, getChainView, parseClientIntent, prepareChainTx, type ChainDeps } from './chainService.js';

const prepareBody = z.object({ sender: z.string().min(1).max(100), intent: z.unknown() }).strict();
const executeBody = z.object({ digest: z.string().min(1).max(128), signature: z.string().min(1).max(8192) }).strict();

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (!r.success) throw new ApiError(400, 'VALIDATION', `invalid request: ${r.error.issues[0]?.message ?? 'malformed body'}`);
  return r.data;
}

/**
 * Chain governance routes. All three are company-member routes (access.ts); none is a signed approval of the
 * `x-action-*` kind, because the transaction signature itself is the user's act.
 */
export function registerChainRoutes(app: FastifyInstance, deps: ChainDeps): void {
  const entityScoped = { config: { access: entityAccess(fromParam('id')) } };

  app.get<{ Params: { id: string } }>('/entities/:id/chain', entityScoped, async (req) => (
    getChainView(deps, req.entityId!, req.auth!.accountId)
  ));

  app.post<{ Params: { id: string } }>('/entities/:id/chain/tx', entityScoped, async (req) => {
    const b = parse(prepareBody, req.body);
    // Validated here as well as in the service: nothing reaches the sponsor port from a malformed request.
    const intent = parseClientIntent(b.intent);
    return prepareChainTx(deps, { entityId: req.entityId!, accountId: req.auth!.accountId, sender: b.sender, intent });
  });

  app.post<{ Params: { id: string } }>('/entities/:id/chain/tx/execute', entityScoped, async (req, reply) => {
    const b = parse(executeBody, req.body);
    const r = await executeChainTx(deps, { entityId: req.entityId!, accountId: req.auth!.accountId, digest: b.digest, signature: b.signature });
    return reply.code(r.status === 'SUBMITTED' ? 202 : 200).send(r);
  });
}
