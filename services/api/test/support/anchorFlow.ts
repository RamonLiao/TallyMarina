/** Shared steps for the anchoring tests (chain.anchor, chain.reconcile): companies with a chain, snapshots, rows. */
import { createHash } from 'node:crypto';
import { ApiError } from '../../src/http/errors.js';
import { executeChainTx, getChainView, prepareChainTx, type ClientIntent } from '../../src/chain/chainService.js';
import { insertSnapshot } from '../../src/store/snapshotStore.js';
import { getEntity } from '../../src/store/entityStore.js';
import { markLocked } from '../helpers/periods.js';
import { makeHarness, type Harness, type Person } from './chainHarness.js';

export const E = 'co-1';
export const P = '2026-06';
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export async function fails(p: Promise<unknown>): Promise<{ status: number; code: string }> {
  try { await p; } catch (e) {
    if (e instanceof ApiError) return { status: e.statusCode, code: e.code };
    throw e;
  }
  throw new Error('expected the call to be refused');
}

export const prep = (h: Harness, p: Person, intent: unknown, o: { entityId?: string; sender?: string } = {}) =>
  prepareChainTx(h.deps, { entityId: o.entityId ?? E, accountId: p.accountId, sender: o.sender ?? p.signers[0]!.address, intent: intent as ClientIntent });
export const exec = (h: Harness, p: Person, digest: string, entityId = E) =>
  executeChainTx(h.deps, { entityId, accountId: p.accountId, digest, signature: 'sig' });
export async function run(h: Harness, p: Person, intent: ClientIntent, entityId = E) {
  const { digest } = await prep(h, p, intent, { entityId });
  return exec(h, p, digest, entityId);
}
export const view = (h: Harness, p: Person, entityId = E) => getChainView(h.deps, entityId, p.accountId);
export const chainId = (h: Harness, entityId = E) => getEntity(h.db, entityId)!.chainObjectId!;

/** A company with its chain enabled by alice (alone: anchoring needs min(2, 1 member) = 1 vote). */
export async function enabled(h: Harness = makeHarness()) {
  h.company(E);
  const alice = h.person('alice'); h.join(E, alice);
  await run(h, alice, { kind: 'createChain' });
  return { h, alice };
}
/** alice + bob on the chain list; anchor threshold 2, so an anchor needs both. */
export async function twoPeople() {
  const { h, alice } = await enabled();
  const bob = h.person('bob'); h.join(E, bob);
  await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: bob.signers[0]!.address });
  return { h, alice, bob };
}
/** alice, bob, carol on the list; anchor threshold 2. */
export async function threePeople() {
  const { h, alice, bob } = await twoPeople();
  const carol = h.person('carol'); h.join(E, carol);
  await run(h, alice, { kind: 'proposeAddSigner', credentialAddress: carol.signers[0]!.address });
  const id = (await view(h, alice)).proposals[0]!.id;
  await run(h, bob, { kind: 'approve', proposalId: id });
  return { h, alice, bob, carol };
}

/** A FROZEN snapshot of a locked month, with real 32-byte hashes derived from its id. */
export function freeze(h: Harness, id: string, o: { seq?: number; periodId?: string; entityId?: string; status?: 'FROZEN' | 'ANCHORED' } = {}) {
  markLocked(h.db, o.entityId ?? E, o.periodId ?? P);
  insertSnapshot(h.db, {
    id, entityId: o.entityId ?? E, periodId: o.periodId ?? P, manifestJson: '{}',
    manifestHash: sha(`m:${id}`), merkleRoot: sha(`r:${id}`), leafCount: 1, supersedesSeq: null, seq: o.seq ?? 1,
    status: o.status ?? 'FROZEN',
  });
  return id;
}

export const snap = (h: Harness, id: string) =>
  h.db.prepare('SELECT status, proposal_id AS proposalId FROM snapshots WHERE id = ?').get(id) as { status: string; proposalId: string | null };

export interface AnchorDbRow {
  id: string; snapshot_id: string; seq: number; digest: string; package_id: string | null;
  proposal_id: string | null; preparer: string | null; approvers_json: string | null;
}
export const anchorRows = (h: Harness, entityId = E) =>
  h.db.prepare('SELECT * FROM anchors WHERE entity_id = ? ORDER BY rowid').all(entityId) as AnchorDbRow[];
