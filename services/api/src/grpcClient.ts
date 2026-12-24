// services/api/src/grpcClient.ts
// Constructs the real SuiGrpcClient and wires a (read-only) SuiGrpcChainAdapter.
// Called by server.ts and scripts (grpc-probe, demo-e2e).
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { SuiGrpcChainAdapter } from '@subledger/anchor-svc';
import type { ApiConfig } from './config.js';

// Testnet gRPC fullnode — the documented production endpoint.
const TESTNET_GRPC_URL = 'https://fullnode.testnet.sui.io:443';

export function makeGrpcClient(cfg: Pick<ApiConfig, 'suiNetwork' | 'suiGrpcUrl'>): SuiGrpcClient {
  const baseUrl = cfg.suiGrpcUrl || TESTNET_GRPC_URL;
  return new SuiGrpcClient({
    network: cfg.suiNetwork as 'testnet' | 'mainnet' | 'devnet' | 'localnet',
    baseUrl,
  });
}

export interface GrpcAdapterResult {
  grpc: SuiGrpcClient;
  adapter: SuiGrpcChainAdapter;
}

/** Read-only chain access. The API signs nothing: users sign, Enoki pays gas (see chain/chainService.ts). */
export function makeGrpcAdapter(cfg: Pick<ApiConfig, 'suiNetwork' | 'suiGrpcUrl'>): GrpcAdapterResult {
  const grpc = makeGrpcClient(cfg);
  return { grpc, adapter: new SuiGrpcChainAdapter(grpc) };
}
