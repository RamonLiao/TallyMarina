import type { FastifyInstance } from 'fastify';
import type { Db } from '../store/db.js';
import type { AuthDeps } from '../auth/ports.js';
import { entityAccess, fromParam } from './access.js';
import { ApiError } from './errors.js';
import { bindAddress, listAddresses, parseLabel, parseSuiAddress, unbindAddress } from '../store/addressStore.js';

export interface AddressRouteDeps { db: Db; auth: AuthDeps }

/** Bookkeeping addresses of a company. Registering is a plain paste: no signature from the address, and no ownership claim. */
export function registerAddressRoutes(app: FastifyInstance, deps: AddressRouteDeps): void {
  const { db, auth } = deps;
  const entityScoped = { config: { access: entityAccess(fromParam('id')) } };

  app.get<{ Params: { id: string } }>('/entities/:id/addresses', entityScoped, async (req) => ({
    addresses: listAddresses(db, req.entityId!),
  }));

  app.post<{ Params: { id: string }; Body: { address?: unknown; label?: unknown } }>('/entities/:id/addresses', entityScoped, async (req, reply) => {
    const address = typeof req.body?.address === 'string' ? parseSuiAddress(req.body.address) : null;
    if (address === null) throw new ApiError(400, 'INVALID_ADDRESS', 'address must be 0x followed by 1-64 hex digits');
    const label = parseLabel(req.body?.label);
    const id = bindAddress(db, req.entityId!, address, label, req.auth!.email, auth.now());
    return reply.code(201).send({ address: listAddresses(db, req.entityId!).find((a) => a.id === id) });
  });

  app.delete<{ Params: { id: string; addressId: string } }>('/entities/:id/addresses/:addressId', entityScoped, async (req, reply) => {
    unbindAddress(db, req.entityId!, req.params.addressId, auth.now());
    return reply.code(204).send();
  });
}
