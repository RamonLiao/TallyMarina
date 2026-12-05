import { fetchJson, signedFetchJson } from './client';
import type {
  EntityDTO, EventDTO, JournalDTO, AnchorDTO, CopilotAdvice,
  SnapshotDTO, PrepareDTO, InclusionProof, PolicyActiveDTO,
  OnboardingDTO, ChallengeDTO, VerifyResultDTO,
  PolicyDocDTO, CoaRuleDTO, PolicyHistoryDTO,
  PricePointDTO, RevaluationPreviewDTO, RevaluationRunResultDTO,
  EntityAssetDTO,
  TrialBalanceResponseDTO, RollForwardResponseDTO,
  AccountDTO, MeDTO, LoginChallengeDTO,
  MembersResponse, AddressRowDTO,
  ReconciliationResponse, CloseCockpitResponse,
} from './types';

const enc = encodeURIComponent;

// 1. GET /entities
export async function listEntities(): Promise<EntityDTO[]> {
  return (await fetchJson<{ entities: EntityDTO[] }>('/entities')).entities;
}

// 2. POST /entities/:id/ingest
export async function ingest(entityId: string): Promise<{ ingested: number; events: EventDTO[] }> {
  return fetchJson(`/entities/${enc(entityId)}/ingest`, { method: 'POST', body: '{}' });
}

// 3. GET /entities/:id/events
export async function listEvents(entityId: string): Promise<EventDTO[]> {
  return (await fetchJson<{ events: EventDTO[] }>(`/entities/${enc(entityId)}/events`)).events;
}

// 4. POST /events/:id/classify
export async function classifyEvent(eventId: string): Promise<{ event: EventDTO; degraded: boolean }> {
  return fetchJson(`/events/${enc(eventId)}/classify`, { method: 'POST', body: '{}' });
}

// 5. GET /entities/:id/review-queue
export async function reviewQueue(entityId: string): Promise<EventDTO[]> {
  return (await fetchJson<{ events: EventDTO[] }>(`/entities/${enc(entityId)}/review-queue`)).events;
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

// 9. GET /entities/:id/journal
export async function getJournal(entityId: string): Promise<JournalDTO[]> {
  return (await fetchJson<{ journal: JournalDTO[] }>(`/entities/${enc(entityId)}/journal`)).journal;
}

// 10. POST /entities/:id/snapshot
export async function snapshot(entityId: string, periodId: string): Promise<SnapshotDTO> {
  return (await fetchJson<{ snapshot: SnapshotDTO }>(`/entities/${enc(entityId)}/snapshot`, {
    method: 'POST', body: JSON.stringify({ periodId }),
  })).snapshot;
}

// 11. POST /entities/:id/anchor/prepare
export async function prepareAnchor(
  entityId: string,
  body: { snapshotId: string; walletAddress: string },
): Promise<PrepareDTO> {
  return fetchJson(`/entities/${enc(entityId)}/anchor/prepare`, {
    method: 'POST', body: JSON.stringify(body),
  });
}

// 12. POST /entities/:id/anchor/confirm
export async function confirmAnchor(
  entityId: string,
  body: { snapshotId: string; digest: string; expectedSeq: number },
): Promise<AnchorDTO> {
  return (await fetchJson<{ anchor: AnchorDTO }>(`/entities/${enc(entityId)}/anchor/confirm`, {
    method: 'POST', body: JSON.stringify(body),
  })).anchor;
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

// 23. GET /entities/:id/trial-balance?periodId=
export function getTrialBalance(entityId: string, periodId: string): Promise<TrialBalanceResponseDTO> {
  return fetchJson<TrialBalanceResponseDTO>(
    `/entities/${enc(entityId)}/trial-balance?periodId=${enc(periodId)}`,
  );
}

// 24. GET /entities/:id/roll-forward?periodId=
export function getRollForward(entityId: string, periodId: string): Promise<RollForwardResponseDTO> {
  return fetchJson<RollForwardResponseDTO>(
    `/entities/${enc(entityId)}/roll-forward?periodId=${enc(periodId)}`,
  );
}

// ── Auth: session cookie is set/cleared by the API; the web app never stores it ──
export function postLoginChallenge(): Promise<LoginChallengeDTO> {
  return fetchJson<LoginChallengeDTO>('/auth/login-challenge', { method: 'POST', body: '{}' });
}

export async function postLogin(body: { jwt: string; nonce: string; signature: string }): Promise<AccountDTO> {
  return (await fetchJson<{ account: AccountDTO }>('/auth/login', {
    method: 'POST', body: JSON.stringify(body),
  })).account;
}

export function getMe(): Promise<MeDTO> {
  return fetchJson<MeDTO>('/auth/me');
}

export async function postLogout(): Promise<void> {
  await fetchJson<null>('/auth/logout', { method: 'POST', body: '{}' });
}

// GET /entities/:id/reconciliation
export function getReconciliation(entityId: string): Promise<ReconciliationResponse> {
  return fetchJson<ReconciliationResponse>(`/entities/${enc(entityId)}/reconciliation`);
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

// POST /entities/:id/period/reopen
export function reopenPeriod(
  entityId: string,
  body: { periodId: string; restatementReason: string; reasonCode: string; affectedAmountEstimate?: string },
): Promise<unknown> {
  return signedFetchJson(`/entities/${enc(entityId)}/period/reopen`, {
    method: 'POST', body: JSON.stringify(body),
  });
}

// POST /exceptions/:exceptionId/disposition
export function disposeException(
  exceptionId: string,
  body: { state: string; reasonCode: string; reasonNote?: string; periodId?: string },
): Promise<unknown> {
  return signedFetchJson(`/exceptions/${enc(exceptionId)}/disposition`, {
    method: 'POST', body: JSON.stringify(body),
  });
}

// POST /entities/:id/recon-breaks/:breakId/disposition
export function disposeReconBreak(
  entityId: string,
  breakId: string,
  body: { state: string; reasonCode: string; reasonNote: string | null },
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

export async function createEntity(displayName: string): Promise<EntityDTO> {
  return (await fetchJson<{ entity: EntityDTO }>('/entities', {
    method: 'POST', body: JSON.stringify({ displayName }),
  })).entity;
}

export function listMembers(entityId: string): Promise<MembersResponse> {
  return fetchJson<MembersResponse>(`/entities/${enc(entityId)}/members`);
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
  return (await fetchJson<{ addresses: AddressRowDTO[] }>(`/entities/${enc(entityId)}/addresses`)).addresses;
}

export async function bindAddress(entityId: string, body: { address: string; label?: string }): Promise<AddressRowDTO> {
  return (await fetchJson<{ address: AddressRowDTO }>(`/entities/${enc(entityId)}/addresses`, {
    method: 'POST', body: JSON.stringify(body),
  })).address;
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
