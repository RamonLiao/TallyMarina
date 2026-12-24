// Builders for the chain view the web app reads (GET /entities/:id/chain), shared by the chain tests of tasks 10-12.
import type { Mock, MockInstance } from 'vitest';
import type { AddCandidateDTO, ChainProposalDTO, ChainSignerDTO, ChainViewDTO } from '../api/types';
import { GOOGLE_ADDRESS, WALLET_ADDRESS } from '../signing/testUtils';

export { GOOGLE_ADDRESS, WALLET_ADDRESS };
/** A second member's credentials (a Google sign-in and a wallet). */
export const OTHER_ADDRESS = `0x${'2'.repeat(64)}`;
export const OTHER_WALLET_ADDRESS = `0x${'b'.repeat(64)}`;
export const THIRD_ADDRESS = `0x${'3'.repeat(64)}`;

export const ME_ACCOUNT = 'a-me';
export const ME_EMAIL = 'me@x.co';
export const OTHER_ACCOUNT = 'a-other';
export const OTHER_EMAIL = 'other@x.co';

export const signer = (over: Partial<ChainSignerDTO> & Pick<ChainSignerDTO, 'address'>): ChainSignerDTO => ({
  memberAccountId: null, memberEmail: null, credentialKind: 'zklogin', credentialRevoked: false, ...over,
});
export const meSigner = (over: Partial<ChainSignerDTO> = {}): ChainSignerDTO =>
  signer({ address: GOOGLE_ADDRESS, memberAccountId: ME_ACCOUNT, memberEmail: ME_EMAIL, ...over });
export const otherSigner = (over: Partial<ChainSignerDTO> = {}): ChainSignerDTO =>
  signer({ address: OTHER_ADDRESS, memberAccountId: OTHER_ACCOUNT, memberEmail: OTHER_EMAIL, ...over });

// A minute of margin so "in 3 days" does not become "in 2 days" a few milliseconds later.
const IN_DAYS = (d: number) => new Date(Date.now() + d * 86_400_000 + 60_000).toISOString();
export const inDays = IN_DAYS;

export const proposal = (over: Partial<ChainProposalDTO> & Pick<ChainProposalDTO, 'id' | 'action'>): ChainProposalDTO => ({
  proposer: { address: OTHER_ADDRESS, memberAccountId: OTHER_ACCOUNT, memberEmail: OTHER_EMAIL },
  approvals: [{ address: OTHER_ADDRESS, counted: true, memberAccountId: OTHER_ACCOUNT, memberEmail: OTHER_EMAIL }],
  expiresAt: IN_DAYS(3), delayEndsAt: null, votesHave: 1, votesNeeded: 2,
  iCanApprove: false, iCanVeto: false, iCanWithdraw: false, iCanExecute: false, iCanPrune: false, staleReason: null,
  ...over,
});

export const notEnabledView = (): ChainViewDTO => ({
  enabled: false, chainObjectId: null, seq: 0, adminThreshold: 0, anchorThreshold: 0, signers: [], proposals: [],
  unrecordedAnchors: false, addCandidates: [], anchorVotesNeeded: null,
});

/** Enabled, one signer (the viewer's Google credential), thresholds 2 / 1, nothing open. */
export const chainView = (over: Partial<ChainViewDTO> = {}): ChainViewDTO => ({
  enabled: true, chainObjectId: '0xchain', seq: 0, adminThreshold: 2, anchorThreshold: 1,
  signers: [meSigner()], proposals: [], unrecordedAnchors: false, addCandidates: [], anchorVotesNeeded: 1,
  ...over,
});

export const candidate = (over: Partial<AddCandidateDTO> = {}): AddCandidateDTO => ({
  address: OTHER_ADDRESS, memberAccountId: OTHER_ACCOUNT, memberEmail: OTHER_EMAIL, credentialKind: 'zklogin', ...over,
});

/** Two signers (the viewer and another member): thresholds 2 / 2, so a proposal needs the other signer too. */
export const twoSignerView = (over: Partial<ChainViewDTO> = {}): ChainViewDTO =>
  chainView({ signers: [meSigner(), otherSigner()], anchorThreshold: 2, anchorVotesNeeded: 2, ...over });

/** Loosely typed spies and mocks, so tests can hold them in variables and still change the answer of one call. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Spy = MockInstance<any[], any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Fn = Mock<any[], any>;
