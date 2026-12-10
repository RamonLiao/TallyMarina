// Thin adapter from GasSponsorPort to Enoki. Not yet exercised against the real service (design §8 V1–V3):
// written strictly to the installed @mysten/enoki 1.1.1 types (EnokiClient.createSponsoredTransaction /
// executeSponsoredTransaction). The private key is passed in by the caller and never stored or logged here.
import { EnokiClient } from '@mysten/enoki';
import type { GasSponsorPort } from './ports.js';
import { ApiError } from '../http/errors.js';

export type EnokiSponsorNetwork = 'mainnet' | 'testnet' | 'devnet';

export function makeEnokiSponsor(o: { apiKey: string; network: EnokiSponsorNetwork }): GasSponsorPort {
  const client = new EnokiClient({ apiKey: o.apiKey });
  return {
    async sponsor({ txKind, sender, allowedMoveCallTargets }) {
      const r = await client.createSponsoredTransaction({
        network: o.network, transactionKindBytes: txKind, sender, allowedMoveCallTargets,
      });
      return { bytes: r.bytes, digest: r.digest };
    },
    async execute({ digest, signature }) {
      await client.executeSponsoredTransaction({ digest, signature });
    },
  };
}

/**
 * Wired in when no sponsor key is configured. It is not a stand-in for a sponsor: it refuses, so the app boots and
 * every chain write answers 503 with nothing changed.
 */
export const unavailableSponsor: GasSponsorPort = {
  async sponsor() { throw sponsorUnavailable('no sponsor key is configured'); },
  async execute() { throw sponsorUnavailable('no sponsor key is configured'); },
};

export function sponsorUnavailable(why: string): ApiError {
  return new ApiError(503, 'SPONSOR_UNAVAILABLE', `gas sponsorship is unavailable: ${why}`);
}
