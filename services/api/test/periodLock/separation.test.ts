import { describe, it, expect } from 'vitest';
import { judgeSeparation } from '../../src/periodLock/separation.js';

// WHY: this is the whole separation-of-duties rule. Self-approval is only legitimate when nobody else could approve,
// and it must then be recorded as not separated.
describe('judgeSeparation', () => {
  it.each([
    ['a', 'b', 2, 'SEPARATED'], ['a', 'b', 1, 'SEPARATED'], // requester has left
    ['a', 'a', 1, 'SINGLE_MEMBER'], ['a', 'a', 2, null], ['a', 'a', 3, null],
    ['a', 'a', 0, null], // never happens; must not fall open
  ] as const)('requester %s, approver %s, %i member(s) -> %s', (r, p, n, want) => {
    expect(judgeSeparation({ requesterAccountId: r, approverAccountId: p, memberCount: n })).toBe(want);
  });
});
