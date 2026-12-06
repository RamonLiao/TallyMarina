import { ApiClientError } from '../../api/client';

const MESSAGES: Record<string, string> = {
  ALREADY_INVITED: 'That person is already a member or already invited.',
  LAST_MEMBER: 'A company must keep at least one member.',
  INVALID_ADDRESS: 'That is not a valid Sui address.',
  ADDRESS_ALREADY_BOUND: "That address is already on this company's list.",
  CREDENTIAL_IN_USE: 'That wallet is already linked to another account.',
  INVALID_SIGNATURE: 'The wallet signature could not be verified.',
};

/** The one place the company/settings area turns an error into UI copy. */
export function describeSettingsError(e: unknown): string {
  if (e instanceof ApiClientError && Object.hasOwn(MESSAGES, e.code)) return MESSAGES[e.code]!;
  return (e instanceof Error && e.message) || 'Something went wrong. Try again.';
}

/** The server no longer shows this company to the caller (left, removed, or it never existed). */
export function isCompanyGone(e: unknown): boolean {
  return e instanceof ApiClientError && e.status === 404 && e.code === 'ENTITY_NOT_FOUND';
}
