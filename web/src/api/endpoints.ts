import { ApiClientError, fetchJson, fetchJsonWithStatus, signedFetchJson } from './client';
import type {
  EntityDTO, EventDTO, JournalDTO, AnchorDTO, CopilotAdvice,
  SnapshotDTO, InclusionProof, PolicyActiveDTO,
  OnboardingDTO, ChallengeDTO, VerifyResultDTO,
  PolicyDocDTO, CoaRuleDTO, PolicyHistoryDTO,
  PricePointDTO, RevaluationPreviewDTO, RevaluationRunResultDTO,
  EntityAssetDTO,
  TrialBalanceResponseDTO, RollForwardResponseDTO,
  AccountDTO, MeDTO, LoginChallengeDTO,
  MembersResponse, AddressRowDTO,
  ReconciliationResponse, CloseCockpitResponse, ReopenRequestsResponse,
  ChainViewDTO, ChainTxResultDTO, ClientIntent, PeriodsDTO, PeriodSettingsChange,
} from './types';

const enc = encodeURIComponent;

// ---- Reading the identity/tenancy answers ----
// These answers feed rendering code that reads fields without checking them. An answer of the wrong shape (a proxy
// error page parsed as `null`, a half-written row) must surface as an ordinary failed request with a message, never
// as a render crash or a session that is "authenticated" without an account.
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === 'string';
const isStrOrNull = (x: unknown): x is string | null => x === null || typeof x === 'string';
const isList = (x: unknown): x is unknown[] => Array.isArray(x);
function unreadable(): never {
  throw new ApiClientError('BAD_RESPONSE', 'The server sent an answer this app cannot read. Try again.', 0);
}
function need(ok: boolean): asserts ok { if (!ok) unreadable(); }

function readAccount(x: unknown): AccountDTO {
  need(isObj(x) && isStr(x['id']) && isStr(x['email']));
  return x as unknown as AccountDTO;
}
function readAddress(x: unknown): AddressRowDTO {
  need(isObj(x) && isStr(x['id']) && isStr(x['address']) && isStrOrNull(x['label']) && isStr(x['addedBy'])
    && isObj(x['ownership']) && typeof x['ownership']['verified'] === 'boolean');
  return x as unknown as AddressRowDTO;
}
function readEntity(x: unknown): EntityDTO {
  need(isObj(x) && isStr(x['id']) && isStr(x['displayName'])
    && isStrOrNull(x['chainObjectId']) && isStrOrNull(x['originalPackageId']));
  return x as unknown as EntityDTO;
}

// 1. GET /entities
export async function listEntities(): Promise<EntityDTO[]> {
  const body = await fetchJson<unknown>('/entities');
  need(isObj(body) && isList(body['entities']));
  return (body['entities'] as unknown[]).map(readEntity);
}

function readPeriods(body: unknown): PeriodsDTO {
  need(isObj(body) && isStr(body['activePeriodId']) && isList(body['periods']) && isObj(body['settings']) && isList(body['rollups']));
  for (const p of body['periods'] as unknown[]) {
    need(isObj(p) && isStr(p['periodId']) && isStr(p['startDate']) && isStr(p['endDate'])
      && ['LOCKED', 'ACTIVE', 'FUTURE'].includes(p['status'] as string)
      && typeof p['anchored'] === 'boolean' && typeof p['ended'] === 'boolean');
  }
  // The screen starts from the active month; a list without it is unreadable, not a reason to pick another.
  need((body['periods'] as Array<Record<string, unknown>>).some((p) => p['periodId'] === body['activePeriodId']));
  return body as unknown as PeriodsDTO;
}

// GET /entities/:id/periods
export async function getPeriods(entityId: string): Promise<PeriodsDTO> {
  return readPeriods(await fetchJson<unknown>(`/entities/${enc(entityId)}/periods`));
}

// PATCH /entities/:id/period-settings — answers the month list as it is after the change. Not a signed approval.
export async function patchPeriodSettings(entityId: string, change: PeriodSettingsChange): Promise<PeriodsDTO> {
  return readPeriods(await fetchJson<unknown>(`/entities/${enc(entityId)}/period-settings`, { method: 'PATCH', body: JSON.stringify(change) }));
}

// 2. POST /entities/:id/ingest
export async function ingest(entityId: string): Promise<{ ingested: number; events: EventDTO[] }> {
  return fetchJson(`/entities/${enc(entityId)}/ingest`, { method: 'POST', body: '{}' });
}

// 3. GET /entities/:id/events?periodId=
export async function listEvents(entityId: string, periodId: string): Promise<EventDTO[]> {
  return (await fetchJson<{ events: EventDTO[] }>(`/entities/${enc(entityId)}/events?periodId=${enc(periodId)}`)).events;
}

// 4. POST /events/:id/classify
export async function classifyEvent(eventId: string): Promise<{ event: EventDTO; degraded: boolean }> {
  return fetchJson(`/events/${enc(eventId)}/classify`, { method: 'POST', body: '{}' });
}

// 5. GET /entities/:id/review-queue?periodId=
export async function reviewQueue(entityId: string, periodId: string): Promise<EventDTO[]> {
  return (await fetchJson<{ events: EventDTO[] }>(`/entities/${enc(entityId)}/review-queue?periodId=${enc(periodId)}`)).events;
}

// 6. POST /reviews/:eventId/copilot
export async function copilot(eventId: string): Promise<CopilotAdvice> {
  return (await fetchJson<{ advice: CopilotAdvice }>(`/reviews/${enc(eventId)}/copilot`, { method: 'POST', body: '{}' })).advice;
}

// 7. POST /reviews/:eventId/decide
export async function decide(
  eventId: string,
  body: { finalEventType: string; finalPurpose: string },
): Promise<EventDTO> {
  return (await signedFetchJson<{ event: EventDTO }>(`/reviews/${enc(eventId)}/decide`, {
    method: 'POST', body: JSON.stringify(body),
  })).event;
}

// 8. POST /entities/:id/run-rules
export async function runRules(
  entityId: string,
  periodId: string,
): Promise<{ posted: number; skipped: number; journal: JournalDTO[] }> {
  return fetchJson(`/entities/${enc(entityId)}/run-rules`, {
    method: 'POST', body: JSON.stringify({ periodId }),
  });
}

// 9. GET /entities/:id/journal?periodId=
export async function getJournal(entityId: string, periodId: string): Promise<JournalDTO[]> {
  return (await fetchJson<{ journal: JournalDTO[] }>(`/entities/${enc(entityId)}/journal?periodId=${enc(periodId)}`)).journal;
}

// 10. POST /entities/:id/snapshot
export async function snapshot(entityId: string, periodId: string): Promise<SnapshotDTO> {
  return (await fetchJson<{ snapshot: SnapshotDTO }>(`/entities/${enc(entityId)}/snapshot`, {
    method: 'POST', body: JSON.stringify({ periodId }),
  })).snapshot;
}

// 13. GET /entities/:id/anchors?idempotencyKey=<k>
export async function getAnchors(
  entityId: string,
  idempotencyKey?: string,
): Promise<{ anchors: AnchorDTO[]; inclusionProof: InclusionProof | null }> {
  const q = idempotencyKey ? `?idempotencyKey=${enc(idempotencyKey)}` : '';
  return fetchJson(`/entities/${enc(entityId)}/anchors${q}`);
}

// 14. GET /policy/active
export async function getPolicyActive(entityId: string): Promise<PolicyActiveDTO> {
  return fetchJson<PolicyActiveDTO>(`/policy/active?entity=${enc(entityId)}`);
}

// 14a. PATCH /policy/policy-set
export async function patchPolicySet(body: {
  entity: string; reason: string; changes: Partial<PolicyDocDTO>;
}): Promise<{ policyVersion: number; policyDoc: PolicyDocDTO }> {
  return signedFetchJson('/policy/policy-set', { method: 'PATCH', body: JSON.stringify(body) });
}

// 14b. PUT /policy/coa-mapping
export async function putCoaMapping(body: {
  entity: string; reason: string; rules: CoaRuleDTO[];
}): Promise<{ coaVersion: number; ruleVersion: string; policyVersion: number; rules: CoaRuleDTO[] }> {
  return signedFetchJson('/policy/coa-mapping', { method: 'PUT', body: JSON.stringify(body) });
}

// 14c. GET /policy/history
export async function getPolicyHistory(entityId: string): Promise<PolicyHistoryDTO> {
  return fetchJson(`/policy/history?entity=${enc(entityId)}`);
}

// 15. GET /onboarding/:entityId
export function getOnboarding(entityId: string): Promise<OnboardingDTO> {
  return fetchJson<OnboardingDTO>(`/onboarding/${enc(entityId)}`);
}

// 16. POST /entities/:id/onboarding/challenge
export function postOnboardingChallenge(entityId: string, wallet: string): Promise<ChallengeDTO> {
  return fetchJson<ChallengeDTO>(`/entities/${enc(entityId)}/onboarding/challenge`, { method: 'POST', body: JSON.stringify({ wallet }) });
}

// 17. POST /entities/:id/onboarding/verify
export function postOnboardingVerify(
  entityId: string,
  body: { wallet: string; nonce: string; signature: string; connectedAccount: string },
): Promise<VerifyResultDTO> {
  return fetchJson<VerifyResultDTO>(`/entities/${enc(entityId)}/onboarding/verify`, { method: 'POST', body: JSON.stringify(body) });
}

// ---- Period-end revaluation (Task 6/11) ----

// 18. GET /entities/:id/prices?coinType=
export async function getPrices(entityId: string, coinType?: string): Promise<PricePointDTO[]> {
  const q = coinType ? `?coinType=${enc(coinType)}` : '';
  return (await fetchJson<{ prices: PricePointDTO[] }>(`/entities/${enc(entityId)}/prices${q}`)).prices;
}

// 19. POST /entities/:id/prices
export function postPrice(
  entityId: string,
  body: { coinType: string; asOf: string; price: string },
): Promise<PricePointDTO> {
  return fetchJson<PricePointDTO>(`/entities/${enc(entityId)}/prices`, {
    method: 'POST', body: JSON.stringify(body),
  });
}

// 20. GET /entities/:id/revaluation/preview?periodId=
export function getRevaluationPreview(entityId: string, periodId: string): Promise<RevaluationPreviewDTO> {
  return fetchJson<RevaluationPreviewDTO>(
    `/entities/${enc(entityId)}/revaluation/preview?periodId=${enc(periodId)}`,
  );
}

// 21. POST /entities/:id/revaluation/run
export function postRevaluationRun(entityId: string, periodId: string): Promise<RevaluationRunResultDTO> {
  return fetchJson<RevaluationRunResultDTO>(`/entities/${enc(entityId)}/revaluation/run`, {
    method: 'POST', body: JSON.stringify({ periodId }),
  });
}

// 22. GET /entities/:id/assets — registered assets (Task 12: price-entry dropdown + lot scale)
export async function getAssets(entityId: string): Promise<EntityAssetDTO[]> {
  return (await fetchJson<{ assets: EntityAssetDTO[] }>(`/entities/${enc(entityId)}/assets`)).assets;
}

// ---- Reports: trial balance / roll-forward (Task 6/8) ----

// 23. GET /entities/:id/trial-balance?from=&to=
export function getTrialBalance(entityId: string, from: string, to: string): Promise<TrialBalanceResponseDTO> {
  return fetchJson<TrialBalanceResponseDTO>(
    `/entities/${enc(entityId)}/trial-balance?from=${enc(from)}&to=${enc(to)}`,
  );
}

// 24. GET /entities/:id/roll-forward?from=&to=
export function getRollForward(entityId: string, from: string, to: string): Promise<RollForwardResponseDTO> {
  return fetchJson<RollForwardResponseDTO>(
    `/entities/${enc(entityId)}/roll-forward?from=${enc(from)}&to=${enc(to)}`,
  );
}

// ── Auth: session cookie is set/cleared by the API; the web app never stores it ──
export function postLoginChallenge(): Promise<LoginChallengeDTO> {
  return fetchJson<LoginChallengeDTO>('/auth/login-challenge', { method: 'POST', body: '{}' });
}

export async function postLogin(body: { jwt: string; nonce: string; signature: string }): Promise<AccountDTO> {
  const res = await fetchJson<unknown>('/auth/login', { method: 'POST', body: JSON.stringify(body) });
  need(isObj(res));
  return readAccount(res['account']);
}

export async function getMe(): Promise<MeDTO> {
  const body = await fetchJson<unknown>('/auth/me');
  need(isObj(body) && isList(body['credentials']));
  const credentials = (body['credentials'] as unknown[]).map((c) => {
    need(isObj(c) && isStr(c['address']) && (c['kind'] === 'zklogin' || c['kind'] === 'wallet') && isStr(c['addedAt']));
    return c as unknown as MeDTO['credentials'][number];
  });
  return { account: readAccount(body['account']), credentials };
}

export async function postLogout(): Promise<void> {
  await fetchJson<null>('/auth/logout', { method: 'POST', body: '{}' });
}

// GET /entities/:id/reconciliation?periodId=
export function getReconciliation(entityId: string, periodId: string): Promise<ReconciliationResponse> {
  return fetchJson<ReconciliationResponse>(`/entities/${enc(entityId)}/reconciliation?periodId=${enc(periodId)}`);
}

// GET /entities/:id/close-cockpit?periodId=
export function getCloseCockpit(entityId: string, periodId: string): Promise<CloseCockpitResponse> {
  return fetchJson<CloseCockpitResponse>(
    `/entities/${enc(entityId)}/close-cockpit?periodId=${enc(periodId)}`,
  );
}

// ---- Signed approvals (two-phase, see signedFetchJson) ----

// POST /entities/:id/period/lock
export function lockPeriod(entityId: string, periodId: string): Promise<unknown> {
  return signedFetchJson(`/entities/${enc(entityId)}/period/lock`, {
    method: 'POST', body: JSON.stringify({ periodId }),
  });
}

// GET /entities/:id/period/reopen-requests?periodId=  (not signed)
export async function getReopenRequests(entityId: string, periodId: string): Promise<ReopenRequestsResponse> {
  const body = await fetchJson<unknown>(`/entities/${enc(entityId)}/period/reopen-requests?periodId=${enc(periodId)}`);
  need(isObj(body) && isList(body['requests']) && isObj(body['viewer']));
  for (const r of body['requests'] as unknown[]) {
    need(isObj(r) && isStr(r['id']) && isStr(r['status']) && isStr(r['requestedBy']) && isStr(r['restatementReason'])
      && typeof r['requestedAt'] === 'number');
  }
  const v = body['viewer'] as Record<string, unknown>;
  need(typeof v['isRequester'] === 'boolean' && [null, 'SEPARATED', 'SINGLE_MEMBER'].includes(v['approvalWouldBe'] as string | null));
  need(isList(v['joinedSinceLock']) && v['joinedSinceLock'].every(isStr));
  return body as unknown as ReopenRequestsResponse;
}

// POST /entities/:id/period/reopen-requests
export function requestReopen(
  entityId: string,
  body: { periodId: string; restatementReason: string; reasonCode: string; affectedAmountEstimate?: string },
): Promise<unknown> {
  return signedFetchJson(`/entities/${enc(entityId)}/period/reopen-requests`, {
    method: 'POST', body: JSON.stringify(body),
  });
}

// POST /entities/:id/period/reopen-requests/:requestId/approve
export function approveReopen(entityId: string, requestId: string): Promise<unknown> {
  return signedFetchJson(`/entities/${enc(entityId)}/period/reopen-requests/${enc(requestId)}/approve`, {
    method: 'POST', body: JSON.stringify({}),
  });
}

// POST /entities/:id/period/reopen-requests/:requestId/close  (withdraw by the requester, decline by anyone else)
export function closeReopen(entityId: string, requestId: string): Promise<unknown> {
  return signedFetchJson(`/entities/${enc(entityId)}/period/reopen-requests/${enc(requestId)}/close`, {
    method: 'POST', body: JSON.stringify({}),
  });
}

// POST /exceptions/:exceptionId/disposition
export function disposeException(
  exceptionId: string,
  body: { state: string; reasonCode: string; reasonNote?: string; periodId: string },
): Promise<unknown> {
  return signedFetchJson(`/exceptions/${enc(exceptionId)}/disposition`, {
    method: 'POST', body: JSON.stringify(body),
  });
}

// POST /entities/:id/recon-breaks/:breakId/disposition
export function disposeReconBreak(
  entityId: string,
  breakId: string,
  body: { state: string; reasonCode: string; reasonNote: string | null; periodId: string },
): Promise<unknown> {
  return signedFetchJson(`/entities/${enc(entityId)}/recon-breaks/${enc(breakId)}/disposition`, {
    method: 'POST', body: JSON.stringify(body),
  });
}

// POST /triage/proposals/:id/accept
export function acceptProposal(proposalId: number): Promise<unknown> {
  return signedFetchJson(`/triage/proposals/${proposalId}/accept`, { method: 'POST', body: JSON.stringify({}) });
}

// POST /triage/proposals/:id/reject
export function rejectProposal(proposalId: number, note?: string): Promise<unknown> {
  return signedFetchJson(`/triage/proposals/${proposalId}/reject`, {
    method: 'POST', body: JSON.stringify({ note }),
  });
}

// ---- Tenancy: company creation, members, invitations (none of these are signed approvals) ----

/** A setting left out is the server's choice (a first month left out is the current one). */
export interface NewCompany { displayName: string; timezone?: string; firstPeriod?: string }

export async function createEntity(company: NewCompany): Promise<EntityDTO> {
  const res = await fetchJson<unknown>('/entities', { method: 'POST', body: JSON.stringify(company) });
  need(isObj(res));
  return readEntity(res['entity']);
}

export async function listMembers(entityId: string): Promise<MembersResponse> {
  const body = await fetchJson<unknown>(`/entities/${enc(entityId)}/members`);
  need(isObj(body) && isList(body['members']) && isList(body['invitations']));
  for (const m of body['members'] as unknown[]) need(isObj(m) && isStr(m['accountId']) && isStr(m['email']) && isStr(m['joinedAt']));
  for (const i of body['invitations'] as unknown[]) {
    need(isObj(i) && isStr(i['id']) && isStr(i['email']) && isStr(i['invitedBy']) && isStr(i['createdAt']));
  }
  return body as unknown as MembersResponse;
}

export function inviteMember(entityId: string, email: string): Promise<{ status: 'invited' }> {
  return fetchJson(`/entities/${enc(entityId)}/invitations`, { method: 'POST', body: JSON.stringify({ email }) });
}

export async function revokeInvitation(entityId: string, invitationId: string): Promise<void> {
  await fetchJson(`/entities/${enc(entityId)}/invitations/${enc(invitationId)}`, { method: 'DELETE' });
}

export async function removeMember(entityId: string, accountId: string): Promise<void> {
  await fetchJson(`/entities/${enc(entityId)}/members/${enc(accountId)}`, { method: 'DELETE' });
}

// ---- Bookkeeping addresses ----

export async function listAddresses(entityId: string): Promise<AddressRowDTO[]> {
  const body = await fetchJson<unknown>(`/entities/${enc(entityId)}/addresses`);
  need(isObj(body) && isList(body['addresses']));
  return (body['addresses'] as unknown[]).map(readAddress);
}

export async function bindAddress(entityId: string, body: { address: string; label?: string }): Promise<AddressRowDTO> {
  const res = await fetchJson<unknown>(`/entities/${enc(entityId)}/addresses`, { method: 'POST', body: JSON.stringify(body) });
  need(isObj(res));
  return readAddress(res['address']);
}

export async function unbindAddress(entityId: string, addressId: string): Promise<void> {
  await fetchJson(`/entities/${enc(entityId)}/addresses/${enc(addressId)}`, { method: 'DELETE' });
}

// ---- Signing credentials of the signed-in account ----

export function postCredentialChallenge(address: string): Promise<LoginChallengeDTO> {
  return fetchJson<LoginChallengeDTO>('/auth/credentials/challenge', { method: 'POST', body: JSON.stringify({ address }) });
}

export function bindCredential(body: { address: string; nonce: string; signature: string }): Promise<{ address: string; kind: 'wallet' }> {
  return fetchJson('/auth/credentials', { method: 'POST', body: JSON.stringify(body) });
}

export async function revokeCredential(address: string): Promise<void> {
  await fetchJson(`/auth/credentials/${enc(address)}`, { method: 'DELETE' });
}

// ---- On-chain signers: the chain view and server-built, sponsored transactions ----

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
function readChainView(x: unknown): ChainViewDTO {
  need(isObj(x) && typeof x['enabled'] === 'boolean' && isNum(x['adminThreshold']) && isNum(x['anchorThreshold'])
    && isList(x['signers']) && isList(x['proposals']) && isList(x['addCandidates']) && typeof x['unrecordedAnchors'] === 'boolean');
  for (const s of x['signers'] as unknown[]) need(isObj(s) && isStr(s['address']) && typeof s['credentialRevoked'] === 'boolean');
  for (const p of x['proposals'] as unknown[]) {
    need(isObj(p) && isStr(p['id']) && isObj(p['action']) && isStr(p['action']['kind']) && isObj(p['proposer']) && isList(p['approvals'])
      && isStr(p['expiresAt']) && isNum(p['votesHave']) && isNum(p['votesNeeded']));
  }
  for (const c of x['addCandidates'] as unknown[]) need(isObj(c) && isStr(c['address']) && isStr(c['memberAccountId']) && isStr(c['memberEmail']));
  return x as unknown as ChainViewDTO;
}

export async function getChainView(entityId: string): Promise<ChainViewDTO> {
  return readChainView(await fetchJson<unknown>(`/entities/${enc(entityId)}/chain`));
}

/** The server builds the transaction from the intent and has the sponsor wrap it; nothing is executed yet. */
export async function prepareChainTx(entityId: string, body: { sender: string; intent: ClientIntent }): Promise<{ bytes: string; digest: string }> {
  const res = await fetchJson<unknown>(`/entities/${enc(entityId)}/chain/tx`, { method: 'POST', body: JSON.stringify(body) });
  need(isObj(res) && isStr(res['bytes']) && isStr(res['digest']) && res['bytes'] !== '' && res['digest'] !== '');
  return { bytes: res['bytes'], digest: res['digest'] };
}

/** 200 = settled (`SUCCEEDED` with the fresh chain view); 202 = `SUBMITTED`, the chain has not confirmed yet (not an error). */
export async function executeChainTx(entityId: string, body: { digest: string; signature: string }): Promise<ChainTxResultDTO> {
  const { status, body: res } = await fetchJsonWithStatus<unknown>(`/entities/${enc(entityId)}/chain/tx/execute`, { method: 'POST', body: JSON.stringify(body) });
  need(isObj(res));
  if (status === 202 || res['status'] === 'SUBMITTED') return { status: 'SUBMITTED' };
  need(res['status'] === 'SUCCEEDED');
  readChainView(res['chain']);
  return res as unknown as ChainTxResultDTO;
}
