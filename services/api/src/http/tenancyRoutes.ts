import type { FastifyInstance } from 'fastify';
import type { Db } from '../store/db.js';
import type { AuthDeps } from '../auth/ports.js';
import { accountAccess, entityAccess, fromParam } from './access.js';
import { entityDTO } from '../store/entityStore.js';
import { createEntity, listMembers, parseDisplayName } from '../store/tenancyStore.js';
import { removeMemberUnlessSigner } from '../chain/signerGuard.js';
import type { ChainDeps } from '../chain/chainService.js';
import type { GivenSettings } from '../period/settings.js';
import { createInvitation, listOpenInvitations, revokeInvitation } from '../store/invitationStore.js';

export interface TenancyRouteDeps { db: Db; auth: AuthDeps; chain: ChainDeps }

/** Company creation, membership and invitations. None of these routes is signed; each acts on the session account. */
export function registerTenancyRoutes(app: FastifyInstance, deps: TenancyRouteDeps): void {
  const { db, auth, chain } = deps;
  const entityScoped = { config: { access: entityAccess(fromParam('id')) } };

  app.post<{ Body: { displayName?: unknown } & GivenSettings }>('/entities', { config: { access: accountAccess } }, async (req, reply) => {
    const displayName = parseDisplayName(req.body?.displayName);
    const { timezone, firstPeriod, fiscalYearStartMonth } = req.body;
    const entity = createEntity(db, displayName, req.auth!, auth.now(), { timezone, firstPeriod, fiscalYearStartMonth });
    return reply.code(201).send({ entity: entityDTO(entity) });
  });

  app.get<{ Params: { id: string } }>('/entities/:id/members', entityScoped, async (req) => ({
    members: listMembers(db, req.entityId!),
    invitations: listOpenInvitations(db, req.entityId!),
  }));

  app.post<{ Params: { id: string }; Body: { email?: unknown } }>('/entities/:id/invitations', entityScoped, async (req, reply) => {
    const status = createInvitation(db, req.entityId!, req.body?.email as string, req.auth!.email, auth.now());
    return reply.code(201).send({ status });
  });

  app.delete<{ Params: { id: string; invitationId: string } }>('/entities/:id/invitations/:invitationId', entityScoped, async (req, reply) => {
    revokeInvitation(db, req.entityId!, req.params.invitationId, req.auth!.email, auth.now());
    return reply.code(204).send();
  });

  app.delete<{ Params: { id: string; accountId: string } }>('/entities/:id/members/:accountId', entityScoped, async (req, reply) => {
    await removeMemberUnlessSigner(chain, req.entityId!, req.params.accountId, req.auth!.email);
    return reply.code(204).send();
  });
}
