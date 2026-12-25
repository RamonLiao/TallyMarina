export type EventStatus = 'INGESTED' | 'AUTO' | 'NEEDS_REVIEW' | 'APPROVED' | 'POSTED';
export type Side = 'DEBIT' | 'CREDIT';
export type Routing = 'AUTO' | 'NEEDS_REVIEW' | null;

export interface ApiError {
  error: { code: string; message: string; field?: string };
}

export interface EntityDTO {
  id: string;
  displayName: string;
  // null = a company created in the app has no on-chain anchor chain (yet).
  chainObjectId: string | null;
  originalPackageId: string | null;
}

// ---- Accounting periods (mirror of services/api/src/http/periodRoutes.ts) ----

export type PeriodStatus = 'LOCKED' | 'ACTIVE' | 'FUTURE';
/** One month of a company. Dates, status and order come from the server; nothing is read out of the id. */
export interface PeriodDTO {
  periodId: string;
  startDate: string;
  endDate: string;
  status: PeriodStatus;
  anchored: boolean;
  /** The month is over in the company's timezone, so it can be locked. */
  ended: boolean;
}
export interface PeriodRollupDTO { kind: 'QUARTER' | 'YEAR'; label: string; from: string; to: string; hasOpen: boolean }
export interface PeriodSettingsDTO { timezone: string; firstPeriod: string; fiscalYearStartMonth: number; editable: boolean }
export type PeriodSettingsChange = Partial<Omit<PeriodSettingsDTO, 'editable'>>;
export interface PeriodsDTO {
  settings: PeriodSettingsDTO;
  activePeriodId: string;
  /** Ascending. */
  periods: PeriodDTO[];
  rollups: PeriodRollupDTO[];
}

export interface EventAi {
  eventType: string;
  purpose: string;
  counterparty: string | null;
  confidence: number | null; // null pre-classify, else 0..1
  reasoning: string;
}

export interface EventFinal {
  eventType: string;
  purpose: string;
}

export interface EventDTO {
  id: string;
  entityId: string;
  status: EventStatus;
  normalized: Record<string, unknown>;
  ai: EventAi | null;
  final: EventFinal | null;
  routing: Routing;
}

export interface JournalLine {
  account: string;
  side: Side;
  amountMinor: string;
  origCoinType: string | null;
  origQtyMinor: string | null;
  priceRef: string | null;
  fxRef: string | null;
  leg: unknown;
  // Read-DTO join off the asset registry (GET /entities/:id/journal, additive — never part of
  // the leaf preimage). null = this asset's scale is unknown (unregistered) or the leg carries
  // no asset (fiat/gas). Never a default (spec D6): the wire sends null, and the export refuses
  // to build a bundle when a leg has an origCoinType but a null origDecimals. Optional on the
  // type because the many existing test fixtures predate the columns; production always sends them.
  origDecimals?: number | null;
  origSource?: 'chain' | 'manual' | null;
}

export interface JournalEntryBody {
  idempotencyKey: string;
  lineageHash: string;
  reversalOf: string | null;
  lines: JournalLine[];
}

export interface JournalDTO {
  id: string;
  eventId: string;
  idempotencyKey: string;
  leafHash: string;
  je: JournalEntryBody;
}

export interface AnchorDTO {
  id: string;
  snapshotId: string;
  seq: number;
  link: string;
  digest: string;
  explorerUrl: string;
  anchoredAt: string;
  merkleRoot: string | null; // joined from the anchored snapshot (Task 1)
  periodId: string;   // joined from the anchored snapshot (Task 1, export)
  leafCount: number;  // joined from the anchored snapshot (Task 1, export)
  superseded?: boolean; // true when a later snapshot has since superseded this anchor (H2 T4/T5)
  // 1b: how the anchor came about (server AnchorDTO). Addresses are normalised; `legacy` = recorded under the pre-1b contract.
  proposalId: string | null;
  preparer: string | null;
  approvers: string[];
  legacy: boolean;
}

export interface CopilotDraftLine {
  account: string;
  side: Side;
  amountMinor: string;
}

export interface CopilotAdvice {
  explanation: string;
  redFlags: string[];
  suggestedEntry: { lines: CopilotDraftLine[] } | null;
  citations: string[];
}

export interface SnapshotDTO {
  id: string;
  periodId: string;
  manifestHash: string;
  merkleRoot: string;
  leafCount: number;
  supersedesSeq: number | null;
  /** 'PENDING_REVIEW': its anchor proposal waits for more approvals (1b). The freeze route never answers ANCHORED (it is a 409). */
  status: 'FROZEN' | 'PENDING_REVIEW';
  /** The open anchor proposal while PENDING_REVIEW, when the server sends it. */
  proposalId?: string | null;
}

export interface InclusionProof {
  idempotencyKey: string;
  leafIndex: number;
  siblings: Array<{ hash: string; position: 'L' | 'R' }>;
  merkleRoot: string;
}

// ---- Exception Queue types ----

export type ExceptionCategory = 'RULES_FAILED' | 'CLASSIFY_REVIEW' | 'LOW_CONFIDENCE_AUTO';
export type DispositionState = 'open' | 'resolved' | 'dismissed' | 'deferred';
export type ReasonCode =
  | 'MAPPING_ADDED' | 'RECLASSIFIED' | 'DUPLICATE_CONFIRMED'
  | 'IMMATERIAL_WAIVED' | 'PENDING_DOC' | 'CARRIED_FORWARD' | 'OTHER';

export interface ExceptionDTO {
  exceptionId: string;
  category: ExceptionCategory;
  eventId: string;
  severity: number;
  reason: string;
  amount: string | null;
  ai: { eventType: string | null; purpose: string | null; confidence: number | null; reasoning: string | null } | null;
  disposition: { state: DispositionState; reasonCode: ReasonCode; decidedBy: string; decidedAt: number } | null;
  anchoredReadOnly: boolean;
}

export interface ExceptionsResponse {
  exceptions: ExceptionDTO[];
  summary: { open: number; blocking: number; byCategory: Record<string, number> };
}

// ---- Reconciliation types ----

// Mirror of services/api/src/assets/precision.ts BreakPrecision — where a break stops being zero.
// Truncation semantics, never rounding (all arithmetic on digit strings).
export interface BreakPrecision {
  /** The break is zero. */
  exactlyZero: boolean;
  /** Truncating to this many decimals yields zero. null = the break reaches the integer place. */
  flatToDecimal: number | null;
  /** First nonzero decimal place, 1-based. null iff flatToDecimal is null or exactlyZero. */
  firstSignificantDecimal: number | null;
  /** Least significant decimal place, 1-based. 0 when the break is a whole-unit multiple. */
  lastSignificantDecimal: number;
}

export interface ReconRowDTO {
  wallet: string; coinType: string;
  // null = asset not registered; its scale is unknown. Never a default (spec D6) — the wire
  // sends null and fmtMinor must refuse it rather than silently treat it as 0.
  decimals: number | null;
  symbol: string | null;
  assetSource: 'chain' | 'manual' | null;
  unregisteredAsset: boolean;
  precision: BreakPrecision | null; // null iff decimals is null
  openingMinor: string; movementMinor: string; computedMinor: string;
  statementMinor: string; breakMinor: string; thresholdMinor: string;
  /** 'NONE' = no statement for this month; statementMinor '0' is then a placeholder. */
  statement: 'MOCK' | 'NONE';
  material: boolean;
  control: { debitMinor: string; creditMinor: string; legs: number };
  provenance: { computed: 'book'; statement: 'mock'; chain: 'live' | 'n/a' | 'unavailable' };
  disposition: { state: string; reasonCode: string; reasonNote: string | null } | null;
}
export interface ReconciliationResponse {
  rows: ReconRowDTO[];
  realWallet: string | null;
  summary: { material: number; blockingMaterial: number; balanced: number; unregistered: number };
}
export interface ReconBreakDispositionDTO { state: string; reasonCode: string; reasonNote: string | null; }
export interface CloseReadiness {
  exceptions: { blocking: number; blockers: unknown[] };
  recon: { blocking: number; blockers: string[] };
  closeable: boolean;
}

// ---- Reopen reason codes ----

// Mirror of services/api/src/periodLock/state.ts REOPEN_REASON_CODES (keep in sync with backend state.ts).
export const REOPEN_REASON_CODES = ['ERROR_CORRECTION', 'ESTIMATE_CHANGE', 'LATE_ARRIVING_TXN', 'RECLASSIFICATION', 'OTHER'] as const;
export type ReopenReasonCode = (typeof REOPEN_REASON_CODES)[number];

// ---- Reopen requests (mirror of services/api/src/periodLock/reopenRequests.ts; times are epoch ms) ----

export type ReopenSeparation = 'SEPARATED' | 'SINGLE_MEMBER';
export interface ReopenRequestDTO {
  id: string;
  periodId: string;
  status: 'OPEN' | 'APPROVED' | 'WITHDRAWN' | 'DECLINED';
  reasonCode: ReopenReasonCode;
  restatementReason: string;
  affectedAmountEstimate: string | null;
  requestedBy: string;
  requestedAt: number;
  decidedBy: string | null;
  decidedAt: number | null;
  separation: ReopenSeparation | null;
  /** null unless APPROVED. */
  membersRemovedSinceLock: string[] | null;
  /** Requester and approver who joined after the lock. null = not recorded (not APPROVED, or approved before this was tracked). */
  membersJoinedSinceLock: string[] | null;
}
/** What the server says about the signed-in member and the open request. null = may not approve. */
export interface ReopenViewer {
  isRequester: boolean;
  approvalWouldBe: ReopenSeparation | null;
  /** Who the record would name if this viewer approved now; [] when no request is open. */
  joinedSinceLock: string[];
}
export interface ReopenRequestsResponse {
  requests: ReopenRequestDTO[];
  viewer: ReopenViewer;
}

// ---- Close Cockpit types ----

// Wire/API LightStatus from the backend is 'green' | 'red' | 'stale' | 'mock'.
// 'derived' is a FRONTEND-ONLY display state computed by effectiveStatus() in lightMeta.ts
// (green + real:false → rendered as derived/≈). The backend never returns 'derived'.
// 'stale' (Task 7/11, spec D12/D13): the revaluation light — a prior run exists but prices
// or lots have moved since, so the last run no longer reflects the books. Blocks close
// exactly like 'red' (see LockPanel/CloseCockpit blockers).
export type LightStatus = 'green' | 'red' | 'stale' | 'derived' | 'mock';
export interface CockpitLight {
  key: string;
  status: LightStatus;
  label: string;
  real: boolean;
  /** Why the light is in this state, when the server has something specific to say. */
  note?: string;
}
export interface AnchorStaleness {
  stale: boolean;
  anchoredSeq: number;
  anchoredRoot: string;
  currentRoot: string | null;
  latestSnapshotSeq: number;
}

export interface CloseCockpitResponse {
  lights: CockpitLight[];
  status: 'OPEN' | 'LOCKED';
  anchored: boolean;
  staleAnchor: boolean;
  closeable: boolean;
  reopenCount: number;
  restatementReason: string | null;
  reasonCode: string | null;
  anchorStaleness: AnchorStaleness | null;
  /** A snapshot of this period is PENDING_REVIEW: its anchor proposal waits for approval. Not anchored yet. */
  pendingReview: boolean;
}

// ---- Policy types ----

export interface ResolvedPolicySetDTO {
  policySetVersion: string;
  assetPolicyVersion: string;
  eventPolicyVersion: string;
  ruleVersion: string;
  parserVersion: string;
  normalizationVersion: string;
  costBasisMethod: 'FIFO';
  functionalCurrency: string;
  roundingThresholdMinor: string;
  periodOpen: boolean;
}

export interface CoaRuleDTO {
  eventType: string;
  leg: string;
  account: string;
}

export interface PolicyDocDTO {
  accountingStandard: 'IFRS' | 'US_GAAP';
  functionalCurrency: string; reportingCurrency: string;
  costBasisMethod: 'FIFO' | 'WAC';
  stablecoinTreatment: 'FINANCIAL_ASSET_IFRS9' | 'INTANGIBLE_ASSET' | 'CASH_EQUIVALENT';
  cryptoClassificationDefault: string;
  stakingIncomePolicy: 'OPERATING_REVENUE' | 'OTHER_INCOME';
  feeExpensePolicy: 'EXPENSE_IMMEDIATE' | 'CAPITALIZE_TO_ASSET';
  revaluationPolicy: 'cost' | 'revaluation';
  asu202308Applies: Record<string, boolean>;
  policySetVersion: string; assetPolicyVersion: string; eventPolicyVersion: string;
  ruleVersion: string; parserVersion: string; normalizationVersion: string;
  roundingThresholdMinor: string;
}

export interface ChangeRowDTO {
  seq: number; entityId: string; actor: string; at: string;
  objectType: string; objectRef: string; before: string | null; after: string; reason: string;
}

export interface PolicyHistoryDTO {
  changes: ChangeRowDTO[];
  policyVersions: Array<{ version: number; createdAt: string; createdBy: string }>;
  coaVersions: Array<{ version: number; ruleVersion: string; createdAt: string; createdBy: string }>;
}

export interface PolicyActiveDTO {
  policySet: ResolvedPolicySetDTO;
  // null = fail-closed: unmapped legs raise MAPPING_MISSING instead of a suspense default.
  coaMapping: { rules: CoaRuleDTO[]; defaultAccount: string | null; version: number; ruleVersion: string };
  periodId: string;
  // Additive (Task 7): full policy doc + version dims, mirrors GET /policy/active's top-level fields.
  policyDoc: PolicyDocDTO;
  policyVersion: number;
  coaVersion: number;
}

// ---- Onboarding types ----

export interface OnboardingSourceDTO {
  wallet: string;
  eventCount: number;
  isDemoOwned: boolean;
  ownership: { verified: boolean; verifiedAt?: number };
}

export interface OnboardingDTO {
  entity: {
    id: string;
    displayName: string;
    meta: { functionalCurrency: string; reportingCurrency: string; fiscalCalendar: string; timezone: string } | null;
  };
  sources: OnboardingSourceDTO[];
  unlistedVerified: { wallet: string; verifiedAt: number }[];
}

export interface ChallengeDTO {
  nonce: string;
  message: string;
  expiresAt: number;
  wallet: string;
}

export interface VerifyResultDTO {
  verdict: 'VERIFIED';
  attestation: { wallet: string; verifiedAt: number; verifier: string; templateVersion: string };
}

// ---- Exception-Triage Agent types ----

export interface ProposalDTO {
  id: number;
  exceptionId: string;
  eventId: string;
  entityId: string;
  periodId: string;
  action: 'resolved' | 'deferred' | 'dismissed';
  reasonCode: ReasonCode;
  reasonNote: string | null;
  rationale: string;
  confidence: number;
  status: 'proposed' | 'accepted' | 'rejected' | 'stale';
  model: string;
  createdAt: number;
  decidedBy?: string | null;
  decidedAt?: number | null;
  decisionNote?: string | null;
}

export interface ProposalsResponse {
  proposals: ProposalDTO[];
}

// ---- Period-end revaluation types (Task 6/11) ----
// Mirrors services/api/src/revaluation/orchestrate.ts PreviewDTO / ExecuteRunResult and
// services/api/src/store/pricePointStore.ts PricePointRow — kept in sync with the backend,
// not with the Task 6 brief (which predates the `superseded` read-time field on prices).

export interface PricePointDTO {
  id: string;
  entityId: string;
  coinType: string;
  asOf: string;
  priceMinor: string;
  quoteCurrency: string;
  principalMarket: string;
  source: string;
  level: string;
  createdAt: string;
  superseded: boolean;
}

export interface RevaluationLotRowDTO {
  lotId: string;
  qtyMinor: string;
  priorCarryingMinor: string;
  currentValueMinor: string;
  deltaMinor: string;
}

export interface RevaluationRowDTO {
  coinType: string;
  basis: 'GAAP_FV' | 'GAAP_COST' | 'IFRS_COST';
  priorCarryingMinor: string;
  currentValueMinor: string;
  deltaMinor: string;
  missingPrice: boolean;
  lots: RevaluationLotRowDTO[];
}

export interface RevaluationPreviewDTO {
  rows: RevaluationRowDTO[];
  journalDraft: Array<{ account: string; side: Side; amountMinor: string }>;
  priceMissing: string[]; // coinTypes
}

// Minimal read view of GET /entities/:id/assets rows — only what the revaluation UI needs
// (coin dropdown limited to the registry + lot-quantity scale). The full AssetRow mirror
// stays local to AssetRegistryPanel on purpose (see its header comment); the wire sends
// extra fields, which structural typing ignores.
export interface EntityAssetDTO {
  coinType: string;
  decimals: number;
  symbol: string;
  source: 'chain' | 'manual';
}

export interface RevaluationRunResultDTO {
  runId: string;
  jeIds: string[];
  reversedRunId: string | null;
}

// ---- Trial Balance / Roll-Forward report types (Task 6/8) ----
// Mirror of services/api/src/reports/trialBalance.ts, rollForward.ts, meta.ts — kept in sync
// with the backend's exact field names (not paraphrased).

export type AccountClass = 'asset' | 'liability' | 'equity' | 'income' | 'expense';

export interface TbRowDTO {
  account: string;
  accountClass: AccountClass | null;
  openingMinor: string;
  debitMinor: string;
  creditMinor: string;
  // null = unknown account class → fail-closed (spec D5). Never default to "0" — render as
  // an explicit unknown, never a computed zero.
  closingMinor: string | null;
}

export interface TbTieOutDTO {
  sumDebitMinor: string;
  sumCreditMinor: string;
  sumSignedClosingMinor: string;
  balanced: boolean;
  failures: string[];
}

export interface ReportMetaDTO {
  accountingStandard: string;
  policySetVersion: string;
  periodStatus: string;
  generatedAt: string;
}

// Multi-dimensional drift (Fix 2, dual-review external round): the frozen LOCKED snapshot pins
// both the 'je' and 'completeness' evidence; a post-lock raw edit can break either independently.
// Each drifting light is one dimension. Mirror of services/api/src/reports/meta.ts.
export type DriftLight = 'je' | 'completeness';
export interface DriftDimensionDTO {
  light: DriftLight;
  frozenStatus: string;
  recomputedGreen: boolean;
}
export interface LockedDriftDTO {
  code: 'LIGHTS_SNAPSHOT_DRIFT';
  dimensions: DriftDimensionDTO[];
}

export interface TrialBalanceResponseDTO {
  rows: TbRowDTO[];
  tieOut: TbTieOutDTO;
  meta: ReportMetaDTO;
  drift: LockedDriftDTO | null;
  /** A month of the range is not locked. The server always sends it; `?` for the same older fixtures as below. */
  hasOpen?: boolean;
}

export interface RollForwardRowDTO {
  coinType: string;
  openingFvMinor: string;
  additionsMinor: string;
  disposalsMinor: string;
  gainsMinor: string;
  lossesMinor: string;
  closingFvMinor: string;
  identityOk: boolean;
}

export interface RollForwardTbTieDTO {
  digitalAssetsClosingMinor: string;
  closingFvTotalMinor: string;
  ok: boolean;
}

export interface RollForwardResponseDTO {
  notApplicable: boolean;
  reason: string | null;
  rows: RollForwardRowDTO[];
  tbTie: RollForwardTbTieDTO | null;
  identitiesOk: boolean;
  meta: ReportMetaDTO;
  // Fix 2: same LOCKED-period drift object the TB endpoint returns (null when OPEN). The backend
  // ALWAYS sends this field now; it is `?`-optional here ONLY because a pre-existing out-of-scope
  // fixture (src/test/mascot-governance.test.tsx) constructs this DTO literal without it. Follow-up
  // (tracked): tighten to required + update that fixture once it is in scope — TB's drift is required.
  drift?: LockedDriftDTO | null;
  hasOpen?: boolean;
}

// ── Auth (identity & tenancy) ────────────────────────────────────────────────
export interface AccountDTO { id: string; email: string }
export interface CredentialDTO { address: string; kind: 'zklogin' | 'wallet'; addedAt: string }
export interface MeDTO { account: AccountDTO; credentials: CredentialDTO[] }
export interface LoginChallengeDTO { nonce: string; statement: string; expiresAt: number }

// ---- Tenancy: members, invitations, bookkeeping addresses ----

export interface MemberDTO { accountId: string; email: string; joinedAt: string }
export interface InvitationDTO { id: string; email: string; invitedBy: string; createdAt: string }
export interface MembersResponse { members: MemberDTO[]; invitations: InvitationDTO[] }

export interface AddressRowDTO {
  id: string;
  chain: 'sui';
  address: string;
  label: string | null;
  addedBy: string;
  addedAt: string;
  ownership: { verified: boolean; verifiedAt: string | null };
}

// ---- On-chain signer list and proposals (sub-project 1b; mirrors services/api/src/chain/chainService.ts) ----

export interface MemberLabelDTO { memberAccountId: string | null; memberEmail: string | null }
export interface ChainSignerDTO extends MemberLabelDTO {
  address: string;
  credentialKind: 'zklogin' | 'wallet' | null;
  credentialRevoked: boolean;
}
export type ChainActionDTO =
  | ({ kind: 'addSigner'; address: string } & MemberLabelDTO)
  | { kind: 'removeSigner'; address: string }
  | { kind: 'setThresholds'; admin: number; anchor: number }
  | {
      kind: 'anchor'; manifestHash: string; merkleRoot: string; periodId: string; baseSeq: number; supersedesSeq: number;
      /** The company's snapshot with exactly this content; null = it matches none (approval is refused). */
      snapshotId: string | null;
    };
export type ChainStaleReason = 'expired' | 'seqMoved' | 'superseded';
export interface ChainProposalDTO {
  id: string;
  action: ChainActionDTO;
  proposer: { address: string } & MemberLabelDTO;
  approvals: ({ address: string; counted: boolean } & MemberLabelDTO)[];
  expiresAt: string;
  delayEndsAt: string | null;
  votesHave: number;
  votesNeeded: number;
  iCanApprove: boolean;
  iCanVeto: boolean;
  iCanWithdraw: boolean;
  iCanExecute: boolean;
  iCanPrune: boolean;
  staleReason: ChainStaleReason | null;
}
export interface AddCandidateDTO {
  address: string; memberAccountId: string; memberEmail: string; credentialKind: 'zklogin' | 'wallet';
}
export interface ChainViewDTO {
  enabled: boolean;
  chainObjectId: string | null;
  seq: number;
  adminThreshold: number;
  anchorThreshold: number;
  signers: ChainSignerDTO[];
  proposals: ChainProposalDTO[];
  unrecordedAnchors: boolean;
  /** A viewer holding an address on the signer list sees all members' candidates; any other member sees only their own. */
  addCandidates: AddCandidateDTO[];
  /** Votes an anchor proposal created now would need; null if the chain is not enabled. */
  anchorVotesNeeded: number | null;
}
/** The anchor a chain transaction completed (server `AnchorDTO` of services/api/src/http/anchorService.ts). */
export interface ChainAnchorResultDTO {
  id: string; snapshotId: string; seq: number; link: string; digest: string; explorerUrl: string; anchoredAt: string;
  proposalId: string | null; preparer: string | null; approvers: string[]; legacy: boolean;
}
export type ChainTxResultDTO =
  | { status: 'SUCCEEDED'; chain: ChainViewDTO; anchor: ChainAnchorResultDTO | null }
  | { status: 'SUBMITTED' };
/** What the client may ask for; the server builds the transaction (it never accepts transaction content). */
export type ClientIntent =
  | { kind: 'createChain' }
  | { kind: 'proposeAddSigner'; credentialAddress: string }
  | { kind: 'proposeRemoveSigner'; address: string }
  | { kind: 'proposeSetThresholds'; admin: number; anchor: number }
  | { kind: 'proposeAnchor'; snapshotId: string }
  | { kind: 'approve' | 'withdraw' | 'veto' | 'executeMatured' | 'prune'; proposalId: string };
