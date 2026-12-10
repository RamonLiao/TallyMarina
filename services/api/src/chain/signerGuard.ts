import { ApiError } from '../http/errors.js';
import { getEntity } from '../store/entityStore.js';
import { isMember, removeMember } from '../store/tenancyStore.js';
import { deriveMemberRef } from './memberRef.js';
import { hex } from './proposalFacts.js';
import { readState, type ChainDeps, type ClientIntent } from './chainService.js';
import { listChainTxByStatus } from '../store/chainTxStore.js';

/**
 * Where a member stands on the company's chain: 'listed' (an address with their member code is on the signer list),
 * 'pending' (an open proposal would add one), or null. Decided from the chain by member code, never from the credential
 * table: a revoked credential's address can still be on the list. A chain that cannot be read throws (never null).
 */
export async function signerStanding(deps: ChainDeps, entityId: string, accountId: string): Promise<'listed' | 'pending' | null> {
  const ent = getEntity(deps.db, entityId);
  if (!ent || ent.chainObjectId === null) return null;
  const state = await readState(deps, entityId, ent.chainObjectId);
  const ref = hex(deriveMemberRef(entityId, accountId));
  if (state.signers.some((s) => hex(s.memberRef) === ref)) return 'listed';
  // Every open add proposal counts, expired or not: it stays until pruned, and the clocks here and on chain can differ.
  if (state.proposals.some((p) => p.action.kind === 'addSigner' && hex(p.action.memberRef) === ref)) return 'pending';
  return null;
}

const REFUSAL = {
  listed: 'this member is a signer of the company chain; remove all their addresses on chain first',
  pending: 'a pending proposal would make this member a signer of the company chain; withdraw or let it expire first',
  inFlight: 'a transaction adding this member as a signer of the company chain is being signed or submitted; wait until it completes or expires',
} as const;

/**
 * A signer addition prepared by this service for any credential of the member (revoked or not) that is not final yet
 * (AWAITING_SIGNATURE / SUBMITTED) and not past its lifetime. Nothing of it is on the chain object until it lands.
 */
function additionInFlight(deps: ChainDeps, entityId: string, accountId: string): boolean {
  const mine = new Set((deps.db.prepare('SELECT address FROM credential WHERE account_id = ?').all(accountId) as { address: string }[]).map((r) => r.address));
  const now = deps.now().getTime();
  return listChainTxByStatus(deps.db, entityId, ['AWAITING_SIGNATURE', 'SUBMITTED']).some((r) => {
    if (Date.parse(r.expiresAt) <= now) return false;
    const i = JSON.parse(r.intentJson) as ClientIntent;
    return i.kind === 'proposeAddSigner' && mine.has(i.credentialAddress);
  });
}

/**
 * Removes a member (admin removal or self-leave: one path) unless they are, or are about to become, an on-chain signer.
 * Order: target must be a current member (404 before any chain read, so strangers learn nothing) -> a signer addition for
 * them in flight through this service -> read the chain -> delete. All in the company mutex, which is also where
 * executeChainTx re-checks an addition's target before handing it to the sponsor, so neither order of "remove" and
 * "execute the addition" ends with a non-member on the list through this service. What remains is the chain changing
 * outside the service (a signer paying their own gas) between the read and the delete.
 */
export async function removeMemberUnlessSigner(deps: ChainDeps, entityId: string, accountId: string, actorEmail: string): Promise<void> {
  await deps.mutex.run(entityId, async () => {
    if (isMember(deps.db, entityId, accountId)) {
      if (additionInFlight(deps, entityId, accountId)) throw new ApiError(409, 'MEMBER_IS_SIGNER', REFUSAL.inFlight);
      const standing = await signerStanding(deps, entityId, accountId);
      if (standing !== null) throw new ApiError(409, 'MEMBER_IS_SIGNER', REFUSAL[standing]);
    }
    removeMember(deps.db, entityId, accountId, actorEmail, deps.now().getTime());
  });
}

