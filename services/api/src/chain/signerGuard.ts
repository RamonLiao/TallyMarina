import { ApiError } from '../http/errors.js';
import { getEntity } from '../store/entityStore.js';
import { isMember, removeMember } from '../store/tenancyStore.js';
import { deriveMemberRef } from './memberRef.js';
import { hex } from './proposalFacts.js';
import { readState, type ChainDeps } from './chainService.js';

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
} as const;

/**
 * Removes a member (admin removal or self-leave: one path) unless they are, or are about to become, an on-chain signer.
 * Order: target must be a current member (404 before any chain read, so strangers learn nothing) -> read the chain ->
 * delete. The company mutex serialises this with chain-transaction preparation; the remaining window is the chain
 * changing outside the service between the read and the delete.
 */
export async function removeMemberUnlessSigner(deps: ChainDeps, entityId: string, accountId: string, actorEmail: string): Promise<void> {
  await deps.mutex.run(entityId, async () => {
    if (isMember(deps.db, entityId, accountId)) {
      const standing = await signerStanding(deps, entityId, accountId);
      if (standing !== null) throw new ApiError(409, 'MEMBER_IS_SIGNER', REFUSAL[standing]);
    }
    removeMember(deps.db, entityId, accountId, actorEmail, deps.now().getTime());
  });
}

