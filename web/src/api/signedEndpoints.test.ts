import { afterEach, describe, expect, it } from 'vitest';
import * as ep from './endpoints';
import { stubSignedServer, cleanupSignedServer } from '../test/signedFetchHarness';

afterEach(() => { cleanupSignedServer(); });

// WHY: each of these eleven routes is rejected by the server with 401 ACTION_SIGNATURE_REQUIRED unless the
// request goes through the two-phase protocol. Every row must prove: a prepare request first, then ONE
// final request with the same method/path/body and the signature headers.
const cases: Array<[string, string, string, () => Promise<unknown>, unknown]> = [
  ['decide', 'POST', '/reviews/ev%201/decide', () => ep.decide('ev 1', { finalEventType: 'T', finalPurpose: 'P' }), { event: {} }],
  ['lockPeriod', 'POST', '/entities/e1/period/lock', () => ep.lockPeriod('e1', '2026-06'), {}],
  ['requestReopen', 'POST', '/entities/e1/period/reopen-requests', () => ep.requestReopen('e1', { periodId: '2026-06', restatementReason: 'r', reasonCode: 'ERROR_CORRECTION' }), {}],
  ['approveReopen', 'POST', '/entities/e1/period/reopen-requests/ror%201/approve', () => ep.approveReopen('e1', 'ror 1'), {}],
  ['closeReopen', 'POST', '/entities/e1/period/reopen-requests/ror%201/close', () => ep.closeReopen('e1', 'ror 1'), {}],
  ['disposeException', 'POST', '/exceptions/x%3A1/disposition', () => ep.disposeException('x:1', { state: 'resolved', reasonCode: 'RECLASSIFIED', periodId: '2026-06' }), {}],
  ['disposeReconBreak', 'POST', '/entities/e1/recon-breaks/w%7Cc/disposition', () => ep.disposeReconBreak('e1', 'w|c', { state: 'deferred', reasonCode: 'error', reasonNote: null, periodId: '2026-06' }), {}],
  ['acceptProposal', 'POST', '/triage/proposals/7/accept', () => ep.acceptProposal(7), {}],
  ['rejectProposal', 'POST', '/triage/proposals/7/reject', () => ep.rejectProposal(7, 'no'), {}],
  ['patchPolicySet', 'PATCH', '/policy/policy-set', () => ep.patchPolicySet({ entity: 'e1', reason: 'r', changes: {} }), {}],
  ['putCoaMapping', 'PUT', '/policy/coa-mapping', () => ep.putCoaMapping({ entity: 'e1', reason: 'r', rules: [] }), {}],
];

describe.each(cases)('%s', (_name, method, path, call, resp) => {
  it(`prepares then signs ${method} ${path} with an identical body`, async () => {
    const { fetchMock } = stubSignedServer(resp);
    await call();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    type Call = [string, RequestInit & { headers: Record<string, string> }];
    const [u1, i1] = fetchMock.mock.calls[0] as unknown as Call;
    const [u2, i2] = fetchMock.mock.calls[1] as unknown as Call;
    expect(u1.endsWith(path)).toBe(true);
    expect(u2).toBe(u1);
    expect(i1.method).toBe(method);
    expect(i2.method).toBe(method);
    expect(i1.headers['x-action-prepare']).toBe('1');
    expect(i2.headers['x-action-prepare']).toBeUndefined();
    expect(i2.headers).toMatchObject({ 'x-action-nonce': 'n1', 'x-action-signature': 'sig(STATEMENT)', 'x-action-address': '0xabc' });
    expect(i2.body === i1.body).toBe(true);
  });
});

describe('policy bodies', () => {
  it('no longer send actor (the server ignores it)', async () => {
    const { finalCalls } = stubSignedServer({});
    await ep.patchPolicySet({ entity: 'e1', reason: 'r', changes: {} });
    await ep.putCoaMapping({ entity: 'e1', reason: 'r', rules: [] });
    for (const c of finalCalls()) expect(JSON.parse(c[1].body as string)).not.toHaveProperty('actor');
  });
});

describe('moved / re-scoped unsigned endpoints', () => {
  it('getPolicyActive always sends ?entity=', async () => {
    const { fetchMock } = stubSignedServer({});
    await ep.getPolicyActive('acme:pilot-001');
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\/policy\/active\?entity=acme%3Apilot-001$/);
  });

  it('onboarding challenge/verify use the entity-scoped paths without a signature round-trip', async () => {
    const { fetchMock } = stubSignedServer({});
    await ep.postOnboardingChallenge('e1', '0xw');
    await ep.postOnboardingVerify('e1', { wallet: '0xw', nonce: 'n', signature: 's', connectedAccount: '0xw' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\/entities\/e1\/onboarding\/challenge$/);
    expect(String(fetchMock.mock.calls[1]![0])).toMatch(/\/entities\/e1\/onboarding\/verify$/);
  });
});
