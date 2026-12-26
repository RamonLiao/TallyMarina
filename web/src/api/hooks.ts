import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from './endpoints';
import { fetchJson } from './client';
import { notifyChainActionDone, refreshOnMonthRefusal } from '../data/cockpitSignal';
import type { DispositionState, EntityDTO, ExceptionsResponse, ProposalsResponse, ReasonCode, PeriodSettingsChange } from './types';

export const qk = {
  entities: () => ['entities'] as const,
  // Without a month these are the prefix of every month's key, which is what an invalidation wants.
  events: (entityId: string, periodId?: string) => (periodId === undefined ? ['events', entityId] as const : ['events', entityId, periodId] as const),
  reviewQueue: (entityId: string, periodId?: string) => (periodId === undefined ? ['review-queue', entityId] as const : ['review-queue', entityId, periodId] as const),
  journal: (entityId: string, periodId?: string) => (periodId === undefined ? ['journal', entityId] as const : ['journal', entityId, periodId] as const),
  anchors: (entityId: string, key?: string) => ['anchors', entityId, key ?? null] as const,
  members: (entityId: string) => ['members', entityId] as const,
  addresses: (entityId: string) => ['addresses', entityId] as const,
  me: () => ['me'] as const,
  chain: (entityId: string) => ['chain', entityId] as const,
  snapshots: (entityId: string) => ['snapshots', entityId] as const,
};

// ---- Query hooks ----

export function useEntities() {
  // Refetches on window focus (unlike the other queries) so returning to the tab notices a removal from a company.
  return useQuery({ queryKey: qk.entities(), queryFn: api.listEntities, refetchOnWindowFocus: true });
}

export function useEvents(entityId: string | undefined, periodId: string) {
  return useQuery({
    queryKey: qk.events(entityId ?? '', periodId),
    queryFn: () => api.listEvents(entityId!, periodId),
    enabled: !!entityId && !!periodId,
  });
}

export function useReviewQueue(entityId: string | undefined, periodId: string) {
  return useQuery({
    queryKey: qk.reviewQueue(entityId ?? '', periodId),
    queryFn: () => api.reviewQueue(entityId!, periodId),
    enabled: !!entityId && !!periodId,
  });
}

export function useJournal(entityId: string | undefined, periodId: string) {
  return useQuery({
    queryKey: qk.journal(entityId ?? '', periodId),
    queryFn: () => api.getJournal(entityId!, periodId),
    enabled: !!entityId && !!periodId,
  });
}

export function useAnchors(entityId: string | undefined, idempotencyKey?: string) {
  return useQuery({
    queryKey: qk.anchors(entityId ?? '', idempotencyKey),
    queryFn: () => api.getAnchors(entityId!, idempotencyKey),
    enabled: !!entityId,
  });
}

// ---- Reports: trial balance / roll-forward (Task 6/8) ----

export function useTrialBalance(entityId: string | undefined, from: string, to: string) {
  return useQuery({
    queryKey: ['trial-balance', entityId ?? '', from, to],
    queryFn: () => api.getTrialBalance(entityId!, from, to),
    enabled: !!entityId && !!from && !!to,
  });
}

export function useRollForward(entityId: string | undefined, from: string, to: string) {
  return useQuery({
    queryKey: ['roll-forward', entityId ?? '', from, to],
    queryFn: () => api.getRollForward(entityId!, from, to),
    enabled: !!entityId && !!from && !!to,
  });
}

// ---- Mutation hooks ----

export function useIngest(entityId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.ingest(entityId),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.events(entityId) }),
  });
}

/**
 * classify is per-event (caller loops over events).
 * Invalidates events + review-queue so the UI reflects the new routing status.
 */
export function useClassify(entityId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (eventId: string) => api.classifyEvent(eventId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.events(entityId) });
      qc.invalidateQueries({ queryKey: qk.reviewQueue(entityId) });
    },
  });
}

export function useCopilot() {
  return useMutation({ mutationFn: (eventId: string) => api.copilot(eventId) });
}

export function useDecide(entityId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { eventId: string; finalEventType: string; finalPurpose: string }) =>
      api.decide(args.eventId, {
        finalEventType: args.finalEventType,
        finalPurpose: args.finalPurpose,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.events(entityId) });
      qc.invalidateQueries({ queryKey: qk.reviewQueue(entityId) });
      // A decide can change the CLASSIFY_REVIEW exception's underlying event and outrun a
      // still-`proposed` agent proposal on it (same reasoning as useDisposition).
      qc.invalidateQueries({ queryKey: ['exceptions', entityId] });
      qc.invalidateQueries({ queryKey: ['triage-proposals', entityId] });
    },
    onError: (e) => refreshOnMonthRefusal(e, entityId),
  });
}

export function useRunRules(entityId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (periodId: string) => api.runRules(entityId, periodId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.journal(entityId) });
      qc.invalidateQueries({ queryKey: qk.events(entityId) });
      qc.invalidateQueries({ queryKey: ['exceptions', entityId] }); // a skipped event is listed there
      notifyChainActionDone(entityId); // the cockpit's lights are about what was just posted
    },
    onError: (e) => refreshOnMonthRefusal(e, entityId),
  });
}

export function useSnapshot(entityId: string) {
  return useMutation({
    mutationFn: (periodId: string) => api.snapshot(entityId, periodId),
    onError: (e) => refreshOnMonthRefusal(e, entityId),
  });
}

// ---- Exception Queue hooks ----

export function useExceptions(entityId: string | undefined, periodId: string) {
  return useQuery({
    queryKey: ['exceptions', entityId ?? '', periodId],
    queryFn: () =>
      fetchJson<ExceptionsResponse>(
        `/entities/${encodeURIComponent(entityId!)}/exceptions?periodId=${encodeURIComponent(periodId)}`,
      ),
    enabled: !!entityId && !!periodId,
  });
}

export function useDisposition(entityId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { exceptionId: string; state: DispositionState; reasonCode: ReasonCode; reasonNote?: string; periodId: string }) =>
      api.disposeException(v.exceptionId, {
        state: v.state, reasonCode: v.reasonCode, reasonNote: v.reasonNote, periodId: v.periodId,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['exceptions', entityId ?? ''] });
      // A manual disposition can outrun a still-`proposed` agent proposal on the same
      // exception; without this the list/detail keep showing the stale agent badge.
      qc.invalidateQueries({ queryKey: ['triage-proposals', entityId ?? ''] });
      qc.invalidateQueries({ queryKey: qk.reviewQueue(entityId ?? '') }); // a dismissed event is not reviewed any more
    },
    onError: (e) => refreshOnMonthRefusal(e, entityId ?? ''),
  });
}

// ---- Triage agent hooks ----

export function useTriageProposals(entityId: string | undefined) {
  return useQuery({
    queryKey: ['triage-proposals', entityId ?? ''],
    queryFn: () => fetchJson<ProposalsResponse>(`/entities/${encodeURIComponent(entityId!)}/triage/proposals`),
    enabled: !!entityId,
  });
}

function invalidateTriage(qc: ReturnType<typeof useQueryClient>, entityId: string | undefined) {
  qc.invalidateQueries({ queryKey: ['triage-proposals', entityId ?? ''] });
  qc.invalidateQueries({ queryKey: ['exceptions', entityId ?? ''] });
  qc.invalidateQueries({ queryKey: qk.reviewQueue(entityId ?? '') }); // accepting a proposal can dismiss a review item
}

export function useAcceptProposal(entityId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (proposalId: number) =>
      api.acceptProposal(proposalId),
    onSuccess: () => invalidateTriage(qc, entityId),
    // 409 stale → refresh so the card disappears
    onError: (e) => { invalidateTriage(qc, entityId); refreshOnMonthRefusal(e, entityId ?? ''); },
  });
}

export function useRejectProposal(entityId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { proposalId: number; note?: string }) =>
      api.rejectProposal(v.proposalId, v.note),
    onSuccess: () => invalidateTriage(qc, entityId),
    // 409 stale → refresh so the card disappears
    onError: (e) => { invalidateTriage(qc, entityId); refreshOnMonthRefusal(e, entityId ?? ''); },
  });
}

// ---- Tenancy: company, members, invitations ----

export function useCreateEntity() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (company: api.NewCompany) => api.createEntity(company),
    onSuccess: (entity) => {
      // Add it to the cached list at once so the gate never sees "no companies" for a company that exists.
      qc.setQueryData<EntityDTO[]>(qk.entities(), (old) => [...(old ?? []).filter((e) => e.id !== entity.id), entity]);
      return qc.invalidateQueries({ queryKey: qk.entities() });
    },
  });
}

/**
 * A changed setting can move transactions to other months. The answer is the new month list; what was read for a month
 * and is not on screen is dropped, so it cannot show again as it was.
 */
export function useUpdatePeriodSettings(entityId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (change: PeriodSettingsChange) => api.patchPeriodSettings(entityId, change),
    onSuccess: async (list) => {
      // A read sent before the change must not arrive after it and put the old months back.
      await qc.cancelQueries({ queryKey: ['periods', entityId] });
      qc.setQueryData(['periods', entityId], list);
      qc.removeQueries({ type: 'inactive', predicate: (q) => q.queryKey[0] !== 'periods' && q.queryKey.includes(entityId) });
    },
  });
}

export function useMembers(entityId: string | undefined) {
  return useQuery({
    queryKey: qk.members(entityId ?? ''),
    queryFn: () => api.listMembers(entityId!),
    enabled: !!entityId,
    retry: false,
  });
}

export function useInviteMember(entityId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (email: string) => api.inviteMember(entityId, email),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.members(entityId) }),
  });
}

export function useRevokeInvitation(entityId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (invitationId: string) => api.revokeInvitation(entityId, invitationId),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.members(entityId) }),
  });
}

/** Also used to leave (remove yourself): the company list is refreshed and awaited before the caller reacts. */
export function useRemoveMember(entityId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (accountId: string) => api.removeMember(entityId, accountId),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: qk.members(entityId) }),
        qc.invalidateQueries({ queryKey: qk.entities() }),
      ]);
    },
  });
}

// ---- Bookkeeping addresses ----

export function useAddresses(entityId: string | undefined) {
  return useQuery({
    queryKey: qk.addresses(entityId ?? ''),
    queryFn: () => api.listAddresses(entityId!),
    enabled: !!entityId,
    retry: false,
  });
}

export function useBindAddress(entityId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { address: string; label?: string }) => api.bindAddress(entityId, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.addresses(entityId) }),
  });
}

export function useUnbindAddress(entityId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (addressId: string) => api.unbindAddress(entityId, addressId),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.addresses(entityId) }),
  });
}

// ---- Signing credentials of the signed-in account ----

export function useMe() {
  return useQuery({ queryKey: qk.me(), queryFn: api.getMe, retry: false });
}

/** Bind challenge for `address` → `sign(statement)` by that address's wallet → post. Nothing is posted if signing fails. */
export function useLinkWallet() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (args: { address: string; sign: (statement: string) => Promise<string> }) => {
      const { nonce, statement } = await api.postCredentialChallenge(args.address);
      const signature = await args.sign(statement);
      return api.bindCredential({ address: args.address, nonce, signature });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['chain'] }); // the signer list's "credentials that could be added" changed
      return qc.invalidateQueries({ queryKey: qk.me() });
    },
  });
}

export function useRevokeCredential() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (address: string) => api.revokeCredential(address),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['chain'] }); // a removed credential shows as such on the signer list
      return qc.invalidateQueries({ queryKey: qk.me() });
    },
  });
}
