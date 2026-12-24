/** How a reopen was approved. Rows written before this was judged keep NULL. */
export type Separation = 'SEPARATED' | 'SINGLE_MEMBER';

/**
 * Separation of duties when a locked period is reopened. People are compared by account id; null means refuse.
 * Self-approval is allowed only when the company has exactly one member, and is recorded as not separated.
 */
export function judgeSeparation(a: { requesterAccountId: string; approverAccountId: string; memberCount: number }): Separation | null {
  if (a.requesterAccountId !== a.approverAccountId) return 'SEPARATED';
  return a.memberCount === 1 ? 'SINGLE_MEMBER' : null;
}
