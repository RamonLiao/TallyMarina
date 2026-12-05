import { EnokiClient } from '@mysten/enoki';
import type { ZkAddressResolver } from '../ports.js';

/** Resolves the zkLogin address for a Google id token via Enoki. Network/Enoki errors propagate (environmental). */
export function makeEnokiAddressResolver(secretKey: string): ZkAddressResolver {
  const enoki = new EnokiClient({ apiKey: secretKey });
  return {
    async resolve(jwt) {
      const { address } = await enoki.getZkLogin({ jwt });
      return address;
    },
  };
}
