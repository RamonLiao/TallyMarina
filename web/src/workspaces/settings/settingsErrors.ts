import { ApiClientError } from '../../api/client';
import { describeChainError } from '../../api/chain';

const MESSAGES: Record<string, string> = {
  ALREADY_INVITED: 'That person is already a member or already invited.',
  LAST_MEMBER: 'A company must keep at least one member.',
  INVALID_ADDRESS: 'That is not a valid Sui address.',
  ADDRESS_ALREADY_BOUND: "That address is already on this company's list.",
  CREDENTIAL_IN_USE: 'That wallet is already linked to another account.',
  INVALID_SIGNATURE: 'The wallet signature could not be verified.',
};

/** Codes of the chain routes: their copy lives with the chain actions (`describeChainError`). */
const CHAIN_CODES = new Set([
  'NOT_A_SIGNER', 'CREDENTIAL_NOT_OWNED', 'INTENT_STATE_MISMATCH', 'CHAIN_TX_ABORTED', 'SPONSOR_UNAVAILABLE', 'RATE_LIMITED',
  'CHAIN_NOT_PROVISIONED', 'ANCHOR_SUPERSEDED', 'UNKNOWN_CHAIN_TX', 'CHAIN_UNREACHABLE',
]);

/** The one place the company/settings area turns an error into UI copy. */
export function describeSettingsError(e: unknown): string {
  if (e instanceof ApiClientError && Object.hasOwn(MESSAGES, e.code)) return MESSAGES[e.code]!;
  // Removing a member or leaving is refused while they are on the signer list or a proposal to add them is open; the
  // server's sentence says which, so it is shown as it is.
  if (e instanceof ApiClientError && e.code === 'MEMBER_IS_SIGNER' && e.message) return e.message;
  if (e instanceof ApiClientError && CHAIN_CODES.has(e.code)) return describeChainError(e);
  return (e instanceof Error && e.message) || 'Something went wrong. Try again.';
}

/** The server no longer shows this company to the caller (left, removed, or it never existed). */
export function isCompanyGone(e: unknown): boolean {
  return e instanceof ApiClientError && e.status === 404 && e.code === 'ENTITY_NOT_FOUND';
}
