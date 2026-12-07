import { Transaction } from '@mysten/sui/transactions';
import { toBase64 } from '@mysten/sui/utils';
import { AnchorError, HASH_LEN, MAX_REF_LEN, U64_MAX, type ChainIntent } from '../domain/types.js';
import { normalizeAddress } from './address.js';

const MODULE = 'audit_anchor';

/** The ten functions that are sponsored. `migrate` is deliberately not one of them. */
const FUNCTIONS = [
  'create_chain', 'propose_add_signer', 'propose_remove_signer', 'propose_set_thresholds', 'propose_anchor',
  'approve', 'withdraw', 'veto', 'execute_matured', 'prune',
] as const;

const FN_OF: Record<ChainIntent['kind'], (typeof FUNCTIONS)[number]> = {
  createChain: 'create_chain',
  proposeAddSigner: 'propose_add_signer',
  proposeRemoveSigner: 'propose_remove_signer',
  proposeSetThresholds: 'propose_set_thresholds',
  proposeAnchor: 'propose_anchor',
  approve: 'approve',
  withdraw: 'withdraw',
  veto: 'veto',
  executeMatured: 'execute_matured',
  prune: 'prune',
};

/** `packageId` = the CURRENT package id (call target), not the original one used for event types. */
export function allChainMoveCallTargets(packageId: string): string[] {
  const pkg = normalizeAddress(packageId);
  return FUNCTIONS.map((f) => `${pkg}::${MODULE}::${f}`);
}

export interface BuildChainTxOptions {
  /**
   * Initial shared version of the chain object. Required by every intent that
   * touches a chain: without it the shared-object input cannot be encoded
   * offline (read it from the object's `owner.Shared.initialSharedVersion`).
   */
  chainInitialSharedVersion?: bigint | string;
}

function u64(n: bigint, field: string): bigint {
  if (typeof n !== 'bigint' || n < 0n || n > U64_MAX) {
    throw new AnchorError('SEQ_OUT_OF_RANGE', `${field} must be a u64, got ${String(n)}`);
  }
  return n;
}
function ref(b: Uint8Array, field: string): number[] {
  if (b.length > MAX_REF_LEN) throw new AnchorError('REF_TOO_LONG', `${field} is ${b.length} bytes (max ${MAX_REF_LEN})`);
  return Array.from(b);
}
function hash(b: Uint8Array, field: string): number[] {
  if (b.length !== HASH_LEN) throw new AnchorError('BAD_HASH_LEN', `${field} must be ${HASH_LEN} bytes, got ${b.length}`);
  return Array.from(b);
}

/**
 * Build the sender-less, gas-less TransactionKind (base64 BCS) for one chain
 * intent: exactly one Move call into `packageId::audit_anchor`.
 * `packageId` = the CURRENT package id (call target); event types use the original id (see getTxOutcome).
 */
export async function buildChainTx(
  packageId: string,
  intent: ChainIntent,
  opts: BuildChainTxOptions = {},
): Promise<{ txKind: string; moveCallTarget: string }> {
  let pkg: string;
  try { pkg = normalizeAddress(packageId); } catch { throw new Error(`invalid package id "${packageId}"`); }
  const fn = FN_OF[intent.kind];
  if (!fn) throw new Error(`unknown intent kind ${(intent as { kind: string }).kind}`);
  const target = `${pkg}::${MODULE}::${fn}`;

  const tx = new Transaction();
  const chain = (objectId: string) => {
    if (opts.chainInitialSharedVersion === undefined) {
      throw new Error('chainInitialSharedVersion is required to build a transaction on an existing chain');
    }
    return tx.sharedObjectRef({
      objectId: normalizeAddress(objectId),
      initialSharedVersion: opts.chainInitialSharedVersion.toString(),
      mutable: true,
    });
  };
  const vec = (b: number[]) => tx.pure.vector('u8', b);

  switch (intent.kind) {
    case 'createChain':
      tx.moveCall({ target, arguments: [vec(ref(intent.entityRef, 'entityRef')), vec(ref(intent.memberRef, 'memberRef'))] });
      break;
    case 'proposeAddSigner':
      tx.moveCall({ target, arguments: [chain(intent.chainObjectId), tx.pure.address(normalizeAddress(intent.address)), vec(ref(intent.memberRef, 'memberRef')), tx.object.clock()] });
      break;
    case 'proposeRemoveSigner':
      tx.moveCall({ target, arguments: [chain(intent.chainObjectId), tx.pure.address(normalizeAddress(intent.address)), tx.object.clock()] });
      break;
    case 'proposeSetThresholds':
      tx.moveCall({ target, arguments: [chain(intent.chainObjectId), tx.pure.u64(u64(intent.admin, 'admin')), tx.pure.u64(u64(intent.anchor, 'anchor')), tx.object.clock()] });
      break;
    case 'proposeAnchor':
      tx.moveCall({
        target,
        arguments: [
          chain(intent.chainObjectId),
          vec(hash(intent.args.manifestHash, 'manifestHash')),
          vec(hash(intent.args.merkleRoot, 'merkleRoot')),
          vec(ref(intent.args.periodId, 'periodId')),
          tx.pure.u64(u64(intent.baseSeq, 'baseSeq')),
          tx.pure.u64(u64(intent.args.supersedesSeq, 'supersedesSeq')),
          tx.object.clock(),
        ],
      });
      break;
    case 'withdraw':
    case 'veto':
      tx.moveCall({ target, arguments: [chain(intent.chainObjectId), tx.pure.u64(u64(intent.proposalId, 'proposalId'))] });
      break;
    case 'approve':
    case 'executeMatured':
    case 'prune':
      tx.moveCall({ target, arguments: [chain(intent.chainObjectId), tx.pure.u64(u64(intent.proposalId, 'proposalId')), tx.object.clock()] });
      break;
    default: {
      const never: never = intent;
      throw new Error(`unknown intent ${JSON.stringify(never)}`);
    }
  }
  const bytes = await tx.build({ onlyTransactionKind: true });
  return { txKind: toBase64(bytes), moveCallTarget: target };
}
