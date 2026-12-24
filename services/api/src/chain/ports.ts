import type { SuiChainPort } from '@subledger/anchor-svc';

/**
 * Pays gas for transactions the server built. The only difference between production and tests is which
 * implementation is injected here; there is no flag and no bypass path.
 */
export interface GasSponsorPort {
  sponsor(input: { txKind: string; sender: string; allowedMoveCallTargets: string[] }): Promise<{ bytes: string; digest: string }>;
  /** May throw or time out although the transaction landed; the caller must never conclude anything from it. */
  execute(input: { digest: string; signature: string }): Promise<void>;
}

/** What the chain service reads: SuiChainPort plus the one extra read `buildChainTx` needs (SuiGrpcChainAdapter has both). */
export interface ChainPort extends SuiChainPort {
  /** Never changes after creation, so callers may cache it. */
  getChainInitialSharedVersion(chainObjectId: string): Promise<bigint>;
}
