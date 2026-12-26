import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../store/db.js';
import type { ApiConfig } from '../config.js';
import type { GeminiClient } from '../ai/geminiClient.js';
import type { SuiGrpcChainAdapter } from '@subledger/anchor-svc';
import { ApiError, toEnvelope, entityNotFound, eventNotFound, exceptionNotFound, proposalNotFound } from './errors.js';
import { accountAccess, entityAccess, fromParam, fromQuery, fromBody, fromEventParam, fromExceptionParam, fromProposalParam } from './access.js';
import type { AuthDeps } from '../auth/ports.js';
import type { ChainPort, GasSponsorPort } from '../chain/ports.js';
import { registerChainRoutes } from '../chain/chainRoutes.js';
import { unavailableSponsor } from '../chain/enokiSponsor.js';
import { registerAuthRoutes } from './authRoutes.js';
import { acceptInvitationsForEmail } from '../store/invitationStore.js';
import { registerTenancyRoutes } from './tenancyRoutes.js';
import { registerAddressRoutes } from './addressRoutes.js';
import { registerReopenRoutes } from './reopenRoutes.js';
import { registerPeriodRoutes } from './periodRoutes.js';
import { optStr } from './body.js';
import { commitActionSignature } from '../auth/actionSignature.js';
import { StateError } from '../store/stateMachine.js';
import { AnchorError } from '../deps/anchorSvc.js';
import { getEntity, entityDTO } from '../store/entityStore.js';
import { listEntitiesForAccount } from '../store/tenancyStore.js';
import {
  listEvents, listEventsByPeriod, getEvent, listByStatus, setAiSuggestion, setDecision, markPosted, type EventRow,
} from '../store/eventStore.js';
import { insertJournalEntry, listJournal } from '../store/journalStore.js';
import { insertLotMovement, acquireLotSeq, foldAllRemainingLots, foldRemainingLots } from '../store/lotMovementStore.js';
import { assertActivePeriod, assertDecidable, assertNotReadOnly } from '../period/active.js';
import { fiscalYearOf } from '../period/calendar.js';
import { activePeriodId, getPeriodSettings, hasOpenMonth, periodHoldingDate, requirePeriod, requireRange } from '../period/store.js';
import { getSnapshot, isReadOnlyMonth, getLatestSnapshot, getLatestSnapshotSeq } from '../store/snapshotStore.js';
import { collectExceptions } from '../exceptions/collect.js';
import { applyDisposition, blocksClose } from '../exceptions/disposition.js';
import { getDisposition } from '../store/dispositionStore.js';
import { BLOCKING_CATEGORIES, REASON_CODES, type DispositionState } from '../exceptions/types.js';
import { listAnchors } from '../store/anchorStore.js';
import { collectBreaks, openMaterialReconBlockers, unregisteredAssetBlockers } from '../reconciliation/collect.js';
import { applyReconDisposition } from '../reconciliation/disposition.js';
import { getReconDisposition, undecideReconDispositions } from '../store/reconBreakStore.js';
import { RECON_REASON_CODES, type ReconReasonCode } from '../reconciliation/types.js';
import { encodeReconBreakId, decodeReconBreakId, ReconBreakIdError } from '../reconciliation/breakId.js';
import { getPeriodLock, lockPeriod } from '../periodLock/store.js';
import { buildCockpit, stillNeedsReview } from '../periodLock/cockpit.js';
import { buildTrialBalance } from '../reports/trialBalance.js';
import { buildRollForward } from '../reports/rollForward.js';
import { buildReportMeta, rangeDrift } from '../reports/meta.js';
import { classifyEvent } from '../ai/classify.js';
import { reviewCopilot } from '../ai/copilot.js';
import { buildRuleInput } from './buildRuleInput.js';
import { lotsForEvent } from './lotsForEvent.js';
import { valuedLotRefusal } from './valuedLots.js';
import { eventDateOf, pricesForEvent } from './pricesForEvent.js';
import type { LotMovement, PricePoint } from '../deps/rulesEngine.js';
import { buildLotsDTO } from '../lots/dto.js';
import { evaluate, buildMerkle, leafHash, inclusionProof, eventTypeSchema, takenShare, type JournalEntry } from '../deps/rulesEngine.js';
import { buildSnapshot } from '../deps/snapshotSvc.js';
import { SqliteSnapshotRepo } from '../store/sqliteSnapshotRepo.js';
import { toAnchorDTO } from './anchorService.js';
import { SnapshotError } from '@subledger/snapshot-svc';
import {
  getActivePolicy, getActiveCoaMapping, toResolvedPolicySet, buildCoaMappingFromRules, PolicyPersistenceError,
  insertPolicyVersion, insertCoaMappingVersion, bumpVersion, type PolicyDoc,
} from '../store/policyStore.js';
import { appendChange, listChanges } from '../store/changeLogStore.js';
import { deriveSources } from '../onboarding/sources.js';
import { issueChallenge } from '../onboarding/challenge.js';
import { verifyOwnership } from '../onboarding/verify.js';
import { latestAttestation, listAttestations } from '../store/onboardingStore.js';
import { DEMO_ENTITY_META } from '../onboarding/constants.js';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { getProposal, listProposals, decideProposal, revertAcceptedToStale, markEntityProposalsStale, type ProposalStatus, type ProposalRow } from '../store/proposalStore.js';
import { makeTriageRunner, type TriageRunner } from '../triage/scheduler.js';
import type { MemoryClient, MemoryRecord } from '../triage/memory/types.js';
import { amountBand } from '../triage/memory/format.js';
import { ingestEvent, isMisplacedOpeningLot, openingLotNotInFirstPeriod, PeriodLockedError, AssetGateError } from './ingestEvent.js';
import type { SuiGrpcClient } from '@mysten/sui/grpc';
import { registerAsset, correctAsset, RegisterError, makeGrpcCoinInfoFetcher } from '../assets/register.js';
import { listAssets } from '../assets/store.js';
import { getAssetDecimals } from '../assets/registry.js';
import { canonicalCoinType, CoinTypeError } from '../assets/normalize.js';
import { insertPricePoint, latestPricesAt, listPriceHistory } from '../store/pricePointStore.js';
import { previewRun, executeRun, basisOf } from '../revaluation/orchestrate.js';
import {
  RevaluationDataError, insertValuation, latestValuationForLot, activeGaapCoinBasis, carriedCoinBasis, latestRun, releaseImpairment, arriveImpairment, awaitsRerun,
} from '../store/revaluationStore.js';

const COIN_INFO_TIMEOUT_MS = 5000;

export interface RouteDeps {
  db: Db;
  cfg: ApiConfig;
  classifyClient: GeminiClient;
  copilotClient: GeminiClient;
  anchorAdapter: SuiGrpcChainAdapter;
  /** Chain reads for the signer-governance routes; defaults to anchorAdapter (which implements it). */
  chain?: ChainPort;
  /** Pays gas for chain transactions; absent = refuses (503 SPONSOR_UNAVAILABLE), never a stand-in. */
  sponsor?: GasSponsorPort;
  // Optional to mirror anchorAdapter: existing route tests construct RouteDeps without a live
  // gRPC client and never exercise the asset-registration path, which is the only consumer.
  // The POST /assets handler guards on its presence (see routes.ts anchorAdapter precedent).
  grpc?: SuiGrpcClient;
  mutex: { run<T>(key: string, fn: () => Promise<T>): Promise<T> };
  triageRunner?: TriageRunner;
  memory: MemoryClient;
  auth: AuthDeps;
  // Session cookie Secure attribute: true iff every web origin is https (computed in buildApp).
  cookieSecure: boolean;
}

function eventDTO(e: EventRow) {
  const hasAi = e.aiEventType !== null || e.aiConfidence !== null;
  return {
    id: e.id, entityId: e.entityId, status: e.status,
    normalized: JSON.parse(e.rawJson) as unknown,
    ai: hasAi ? {
      eventType: e.aiEventType, purpose: e.aiPurpose, counterparty: e.aiCounterparty,
      confidence: e.aiConfidence, reasoning: e.aiReasoning,
    } : null,
    final: (e.finalEventType !== null || e.finalPurpose !== null)
      ? { eventType: e.finalEventType, purpose: e.finalPurpose } : null,
    routing: (e.status === 'AUTO' || e.status === 'NEEDS_REVIEW') ? e.status : null,
  };
}

// Key-canonicalized deep-equal stringify for the policy-set NO_CHANGE guard: a client resending
// the same asu202308Applies map with reordered keys must compare equal (spec: no-effective-change
// -> 409, never an empty version). Only sorts object keys, never touches array order — Task 5's
// rules comparison is an array where order is meaningful and must NOT reuse this helper.
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, val) => (
    val && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : val
  ));
}

// Events have no eventTime column — it lives in rawJson. insertEvent already
// stored it as a valid UTC time, so absence here is corruption.
function eventTimeOf(ev: EventRow): string {
  const t = (JSON.parse(ev.rawJson) as { eventTime?: unknown }).eventTime;
  if (typeof t !== 'string' || t.length === 0) {
    throw new ApiError(500, 'INTERNAL', `event ${ev.id} has no eventTime`);
  }
  return t;
}

// Raw (ingestion-normalized) event type, before any human/AI decision.
function rawEventTypeOf(rawJson: string): string | null {
  const t = (JSON.parse(rawJson) as { eventType?: unknown }).eventType;
  return typeof t === 'string' ? t : null;
}

/** Posting reads the valuations of the lots it draws on; after a change of standard they must be booked again first. */
function assertValuationsCurrent(db: Db, ev: EventRow, periodId: string): void {
  const { wallet, coinType } = JSON.parse(ev.rawJson) as { wallet: string; coinType?: string | null };
  if (!coinType) return; // draws on no lots, and the rules refuse it (SCHEMA_INVALID): no reason to hold up the others
  const basis = basisOf(getActivePolicy(db, ev.entityId).doc, coinType);
  if (awaitsRerun(db, ev.entityId, periodId, foldRemainingLots(db, ev.entityId, wallet, coinType).map((l) => l.lotId), basis)) {
    throw new ApiError(409, 'REVAL_STALE',
      `the accounting standard changed after ${periodId} was revalued: run the revaluation of ${periodId} again, then post`);
  }
}

/** The lot a move between own wallets brings the units of `fromLotId` to, and what it holds now that they are in. */
function receivingLot(db: Db, entityId: string, fromLotId: string, movements: LotMovement[]): { lotId: string; qtyAfterMinor: string } {
  const into = movements.find((a) => !a.deltaQtyMinor.startsWith('-') && a.lotId === `${fromLotId}@${a.wallet}`);
  const held = into && foldRemainingLots(db, entityId, into.wallet, into.coinType).find((l) => l.lotId === into.lotId);
  if (!held) throw new Error(`run-rules: a move out of lot ${fromLotId} arrives in no lot`);
  return { lotId: held.lotId, qtyAfterMinor: held.remainingQtyMinor };
}

function exceptionDTO(db: Db, entityId: string, periodId: string, lowConf: number) {
  const readOnly = isReadOnlyMonth(db, entityId, periodId);
  return collectExceptions(db, entityId, periodId, lowConf).map((ex) => {
    const d = getDisposition(db, ex.category, ex.eventId);
    return {
      ...ex,
      disposition: d ? { state: d.state, reasonCode: d.reasonCode, decidedBy: d.decidedBy, decidedAt: d.decidedAt } : null,
      anchoredReadOnly: readOnly,
    };
  });
}

// Literal state, for the `open` tally the UI shows. The close gate uses blocksClose instead,
// which also counts `deferred` — an item may be non-open and still undecided.
function isOpen(d: { state: DispositionState } | null): boolean {
  return d === null || d.state === 'open';
}

// Read-DTO only. Enriches each JE line with the asset registry's decimals/source so the export
// can stamp an exact, scaled quantity (and refuse to build when a held asset has no registered
// scale). CRITICAL: this NEVER touches the stored je_json, the leafHash, or any merkle/leaf-codec
// input — the leaf codec whitelists its fields (JE_LEAF_BCS_V1), so these additive fields cannot
// enter the preimage. getAssetDecimals canonicalizes the coinType internally, so origCoinType may
// be short form here and still match the canonical registry key. `?? null` (never `?? <number>`):
// an unregistered or asset-less leg is a real "unknown scale" state, never a default (spec D6).
function enrichLine(db: Db, entityId: string, line: Record<string, unknown>): Record<string, unknown> {
  const coinType = typeof line.origCoinType === 'string' ? line.origCoinType : null;
  const asset = coinType !== null ? getAssetDecimals(db, entityId, coinType) : null;
  return { ...line, origDecimals: asset?.decimals ?? null, origSource: asset?.source ?? null };
}

function journalDTO(db: Db, entityId: string, periodId?: string) {
  return listJournal(db, entityId, periodId).map((r) => {
    const je = JSON.parse(r.jeJson) as { lines?: unknown; [k: string]: unknown };
    const enriched = Array.isArray(je.lines)
      ? { ...je, lines: (je.lines as Record<string, unknown>[]).map((l) => enrichLine(db, entityId, l)) }
      : je;
    return {
      id: r.id, eventId: r.eventId, idempotencyKey: r.idempotencyKey, leafHash: r.leafHash,
      je: enriched as unknown,
    };
  });
}

function requireEntity(db: Db, id: string) {
  const e = getEntity(db, id);
  if (!e) throw entityNotFound(id);
  return e;
}

// Manual price entry (Task 4, period-end revaluation MVP): server-side decimal-string ->
// minor-unit conversion. NEVER parseFloat/Number — a float round-trip through IEEE-754 can
// silently corrupt a price used to value real positions. Reject anything that isn't
// `<digits>` or `<digits>.<1-2 digits>`: no sign (POST rejects price<=0 anyway), no
// exponent notation, no thousands separators, at most 2 decimal places (fiat minor unit).
const PRICE_RE = /^(\d+)(?:\.(\d{1,2}))?$/;

function parsePriceToMinor(price: string): bigint {
  const m = PRICE_RE.exec(price);
  if (!m) throw new ApiError(400, 'VALIDATION', `price must be a plain decimal string with at most 2 decimal places: ${price}`);
  const [, whole = '0', frac = ''] = m;
  const minor = BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
  if (minor <= 0n) throw new ApiError(400, 'VALIDATION', `price must be > 0: ${price}`);
  return minor;
}

function requireEvent(db: Db, id: string): EventRow {
  const e = getEvent(db, id);
  if (!e) throw eventNotFound(id);
  return e;
}

function reconDTO(db: Db, entityId: string, periodId: string, liveWallet: string | undefined) {
  const breaks = collectBreaks(db, entityId, periodId);
  const rows = breaks.map((b) => {
    const d = getReconDisposition(db, entityId, periodId, b.wallet, b.coinType);
    return {
      ...b,
      provenance: {
        computed: 'book' as const,
        statement: 'mock' as const,
        chain: (b.coinType === '0x2::sui::SUI' ? 'live' : 'n/a') as 'live' | 'n/a',
      },
      disposition: d ? { state: d.state, reasonCode: d.reasonCode, reasonNote: d.reasonNote } : null,
    };
  });
  const material = rows.filter((r) => r.material).length;
  // The UI renders this as "N material breaks block close", so it must be counted with the gate's
  // own predicate. Counting `open` alone hid deferred breaks: the badge read 0 while the freeze
  // route still 409'd.
  const blockingMaterial = rows.filter((r) => r.material && blocksClose(r.disposition)).length;
  // Nothing is balanced against a statement that does not exist.
  const balanced = rows.filter((r) => r.statement !== 'NONE' && BigInt(r.breakMinor) === 0n).length;
  // Registry tally (call site 4): assets whose scale we do not know. Counted separately from
  // `material` because it is orthogonal to both materiality and disposition — see
  // unregisteredAssetBlockers. The UI renders this as its own badge / suppresses controls.
  const unregistered = rows.filter((r) => r.unregisteredAsset).length;
  return { rows, realWallet: liveWallet ?? null, summary: { material, blockingMaterial, balanced, unregistered } };
}

/**
 * A live CLASSIFY_REVIEW means nobody has classified the event yet. 'resolved' is final but settles nothing: the event
 * would still hold its month (holdsClose), and could no longer be dismissed either.
 */
function refuseResolvedInReview(category: string, to: string): void {
  if (to === 'resolved' && category === 'CLASSIFY_REVIEW') {
    throw new ApiError(409, 'STILL_IN_REVIEW',
      'this event still waits for review — decide its classification and the exception will clear itself, or dismiss it if it is not a real transaction');
  }
}

export function registerRoutes(app: FastifyInstance, deps: RouteDeps): void {
  // Routes are only safe behind the access guard; a bare Fastify instance must fail loudly, not serve openly.
  if (!app.hasRequestDecorator('auth')) {
    throw new Error('registerRoutes requires installAccessControl(app, ...) to run first (use buildApp)');
  }
  const { db, cfg, memory } = deps;
  // The signed target of a period lock. It runs before the challenge is written, so a period the company does not have
  // never gets a statement to sign.
  const periodInBody = (r: FastifyRequest): string =>
    requirePeriod(db, r.entityId!, optStr((r.body as { periodId?: unknown } | null | undefined)?.periodId, 'periodId')).periodId;
  const periodTarget = (r: FastifyRequest): string => `period:${periodInBody(r)}`;
  /** For the lists that show every month unless one is asked for. */
  const optionalPeriod = (entityId: string, periodId: unknown): string | undefined =>
    (periodId === undefined ? undefined : requirePeriod(db, entityId, periodId).periodId);
  const triage = deps.triageRunner ?? makeTriageRunner({ db, cfg, client: deps.copilotClient, memory });

  function buildRecordFromLive(
    entityId: string, live: { category: string; amount: string | null; ai: { eventType: string | null } | null },
    action: string, reasonCode: string, outcome: 'ACCEPTED' | 'REJECTED', note: string | null,
  ): MemoryRecord {
    return {
      entityId, eventType: live.ai?.eventType ?? null, category: live.category,
      amountBand: amountBand(live.amount), outcome, action, reasonCode, note,
    };
  }
  function fireAndForgetRemember(entityId: string, record: MemoryRecord): void {
    void memory.remember({ entityId, record })
      .then(() => app.log.info({ proposal: record }, 'triage memory write-back ok'))
      .catch((err: Error) => app.log.warn(`triage memory write-back failed: ${err.message}`));
  }

  // Unified error envelope.
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ApiError) return reply.code(err.statusCode).send(toEnvelope(err.code, err.message, err.field));
    if (err instanceof StateError) return reply.code(409).send(toEnvelope('ILLEGAL_TRANSITION', err.message));
    if (err instanceof SnapshotError) return reply.code(409).send(toEnvelope(err.code, err.message));
    if (err instanceof PolicyPersistenceError) {
      return reply.code(503).send(toEnvelope(err.code, err.message));
    }
    // Corrupt lot_valuation rows detected by the fail-closed fold (Task 6) — a server-side
    // data integrity fault, never a client error.
    if (err instanceof RevaluationDataError) {
      return reply.code(500).send(toEnvelope(err.code, err.message));
    }
    if (err instanceof AnchorError) {
      const map: Record<string, number> = {
        ENTITY_REF_MISMATCH: 409, STALE_CAP: 409, BAD_HASH_LEN: 400, PERIOD_TOO_LONG: 400, SEQ_OUT_OF_RANGE: 400,
      };
      return reply.code(map[err.code] ?? 409).send(toEnvelope(err.code, err.message));
    }
    if ((err as { validation?: unknown }).validation) return reply.code(400).send(toEnvelope('VALIDATION', err.message));
    // Fastify's own client errors (malformed or empty JSON, unsupported content type, body too large, bad url): a 4xx the
    // caller caused, never a server fault.
    const clientStatus = (err as { statusCode?: unknown }).statusCode;
    if (typeof clientStatus === 'number' && clientStatus >= 400 && clientStatus < 500) {
      return reply.code(clientStatus).send(toEnvelope('BAD_REQUEST', err.message));
    }
    reply.log.error({ err }, 'unhandled error');
    return reply.code(500).send(toEnvelope('INTERNAL', 'Internal error'));
  });

  registerAuthRoutes(app, { db, auth: deps.auth, cookieSecure: deps.cookieSecure });
  const chainDeps = {
    db, cfg, chain: deps.chain ?? deps.anchorAdapter, sponsor: deps.sponsor ?? unavailableSponsor,
    mutex: deps.mutex, now: () => new Date(deps.auth.now()),
  };
  registerTenancyRoutes(app, { db, auth: deps.auth, chain: chainDeps });
  registerPeriodRoutes(app, { db, auth: deps.auth });
  registerReopenRoutes(app, { db, auth: deps.auth });
  registerAddressRoutes(app, { db, auth: deps.auth });
  registerChainRoutes(app, chainDeps);

  // GET /policy/active — persisted policy (spec §5). ?entity is required (400 from the access
  // resolver), same as the write endpoints and /policy/history.
  app.get<{ Querystring: { entity?: string } }>('/policy/active', { config: { access: entityAccess(fromQuery('entity')) } }, async (req) => {
    const entityId = req.entityId!;
    const { version: policyVersion, doc } = getActivePolicy(db, entityId);
    const { version: coaVersion, ruleVersion, rules } = getActiveCoaMapping(db, entityId);
    return {
      policySet: toResolvedPolicySet(doc, true),          // legacy DTO shape (periodOpen was always true here)
      coaMapping: { rules, defaultAccount: null, version: coaVersion, ruleVersion },
      periodId: activePeriodId(db, entityId, deps.auth.now()),
      policyDoc: doc, policyVersion, coaVersion,            // additive: full §9.1 doc + table versions
    };
  });

  // PATCH /policy/policy-set — versioned edit of the §9.1 policy fields (spec §4 V1/V2 +
  // §3.4/D19 append-only change_log). Currency fields are USD-locked in MVP (CURRENCY_LOCKED);
  // the 6 version dims are not in the changes schema, so .strict() rejects them outright.
  const PatchPolicyBody = z.object({
    entity: z.string().min(1), actor: z.unknown().optional(), // ignored: the actor is the session account
    reason: z.string().trim().min(1),
    changes: z.object({
      accountingStandard: z.enum(['IFRS', 'US_GAAP']).optional(),
      costBasisMethod: z.enum(['FIFO', 'WAC']).optional(),
      stablecoinTreatment: z.enum(['FINANCIAL_ASSET_IFRS9', 'INTANGIBLE_ASSET', 'CASH_EQUIVALENT']).optional(),
      cryptoClassificationDefault: z.string().min(1).optional(),
      stakingIncomePolicy: z.enum(['OPERATING_REVENUE', 'OTHER_INCOME']).optional(),
      feeExpensePolicy: z.enum(['EXPENSE_IMMEDIATE', 'CAPITALIZE_TO_ASSET']).optional(),
      revaluationPolicy: z.enum(['cost', 'revaluation']).optional(),
      asu202308Applies: z.record(z.string(), z.boolean()).optional(),
      roundingThresholdMinor: z.string().regex(/^\d+$/).optional(),
      functionalCurrency: z.string().optional(),   // listed to give CURRENCY_LOCKED its own error
      reportingCurrency: z.string().optional(),
    }).strict(),
  }).strict();

  app.patch('/policy/policy-set', { config: { access: entityAccess(fromBody('entity')), signed: { action: 'policy.patch', target: () => 'policy-set' } } }, async (req) => {
    const p = PatchPolicyBody.safeParse(req.body);
    if (!p.success) throw new ApiError(400, 'VALIDATION', p.error.message);
    const { entity, reason, changes } = p.data;
    const actor = req.auth!.email;
    requireEntity(db, entity);
    if (changes.functionalCurrency !== undefined || changes.reportingCurrency !== undefined) {
      throw new ApiError(400, 'CURRENCY_LOCKED', 'functional/reporting currency is USD-locked in MVP (spec §1.3)');
    }
    if (changes.costBasisMethod !== undefined && changes.costBasisMethod !== 'FIFO') {
      throw new ApiError(400, 'NOT_EXECUTABLE_MVP', 'costBasisMethod WAC is storable in the schema for P1 but not executable in MVP; the engine pins FIFO (spec §9.1/§7.1)');
    }
    return deps.mutex.run('policy-write', async () => {
      let newVersion = 0;
      let merged!: PolicyDoc;
      // Everything that can refuse the change is read in the transaction that writes it.
      const txn = db.transaction(() => {
        const { doc: before } = getActivePolicy(db, entity);
        // External review (should-fix, basis-lock; generalized after round-1 dual-review):
        // accountingStandard / asu202308Applies pick the `expectedBasis` foldValuationStates
        // folds existing lot_valuation rows against (Task 6/9). foldValuationStates throws
        // RevaluationDataError on ANY basis mismatch — not just a GAAP_FV one — so reverting a
        // coin's basis away from whatever it was last revalued under would make the next
        // run-rules event touching it 500 (mislabeled VALUATION_CORRUPT; the entity actually
        // needs a restatement flow, which doesn't exist yet). Reject at the write boundary,
        // same shape as the WAC guard above.
        // This first check allows the FORWARD adoption direction — a coin with no live valuation
        // yet, or moving GAAP_COST -> GAAP_FV — since that's the one-directional,
        // already-orchestrated transition (orchestrate.ts transitionMode) with its own tests.
        // Only reverting an already-GAAP-elected coin (GAAP_FV, or GAAP_COST straight back to
        // IFRS_COST) counts as a lock trip. Merge first so the check reads the PROPOSED doc's
        // basis per coin (equal-value resends compute the same basis as before, so they never
        // trip this).
        merged = { ...before, ...changes };
        // F2 (dual-review minor): asu202308Applies is a per-coin map — a top-level shallow merge
        // would let a PATCH targeting one coin silently WIPE every other coin's flag (the
        // basis-lock below catches the wipe only for already-revalued coins). Merge per key
        // instead; booleans keep full expressiveness — un-electing a coin is an explicit `false`,
        // never an omission.
        if (changes.asu202308Applies !== undefined) {
          merged.asu202308Applies = { ...before.asu202308Applies, ...changes.asu202308Applies };
        }
        if (changes.accountingStandard !== undefined || changes.asu202308Applies !== undefined) {
          for (const [coinType, liveBasis] of activeGaapCoinBasis(db, entity)) {
            const newBasis = basisOf(merged, coinType);
            const reverted = liveBasis === 'GAAP_FV' ? newBasis !== 'GAAP_FV' : newBasis === 'IFRS_COST';
            if (reverted) {
              throw new ApiError(409, 'POLICY_BASIS_LOCKED',
                `coin ${coinType} is already revalued under GAAP basis '${liveBasis}' — reverting to '${newBasis}' requires a restatement flow (not yet available)`);
            }
          }
          // Design 1c §8.1: in either direction, what earlier months valued on another basis stays on the books, and
          // the next revaluation could not read it. The active month's own latest run is replaced by the next one.
          const held = foldAllRemainingLots(db, entity);
          const replaced = held.length > 0 ? latestRun(db, entity, activePeriodId(db, entity, deps.auth.now())) : null;
          for (const { coinType, basis } of carriedCoinBasis(db, entity, held, replaced?.id ?? null)) {
            const newBasis = basisOf(merged, coinType);
            if (newBasis !== basis) {
              throw new ApiError(409, 'POLICY_BASIS_LOCKED',
                `coin ${coinType} is still carried at a '${basis}' valuation from an earlier month — changing to '${newBasis}' requires a restatement flow (not yet available)`);
            }
          }
        }
        if (canonical(merged) === canonical(before)) {
          throw new ApiError(409, 'NO_CHANGE', 'no effective change to the active policy set');
        }
        merged.policySetVersion = bumpVersion(before.policySetVersion);   // V2 invariant
        commitActionSignature(db, req);
        newVersion = insertPolicyVersion(db, entity, merged, actor);
        appendChange(db, {
          entityId: entity, actor, objectType: 'policy_set',
          objectRef: `policy_sets:${entity}:v${newVersion}`,
          before: JSON.stringify(before), after: JSON.stringify(merged), reason,
        });
      });
      txn();
      return { policyVersion: newVersion, policyDoc: merged };
    });
  });

  // PUT /policy/coa-mapping — whole-file replace of the event/leg -> account mapping (spec
  // §4 V1). This is the invariant that closes the idempotency-collision hole: a mapping
  // change alone (without a §9.1 policy-field change) still bumps ruleVersion, and ruleVersion
  // is a lineage ingredient of the JE idempotency key (rules-engine idempotency.ts), so a
  // re-evaluated event under the new mapping gets a DIFFERENT key instead of colliding with
  // (and corruption-guard-tripping against) the JE it posted under the old mapping.
  const PutCoaBody = z.object({
    entity: z.string().min(1), actor: z.unknown().optional(), // ignored: the actor is the session account
    reason: z.string().trim().min(1),
    rules: z.array(z.object({ eventType: z.string().min(1), leg: z.string().min(1), account: z.string().min(1) }).strict()).min(1),
  }).strict();

  app.put('/policy/coa-mapping', { config: { access: entityAccess(fromBody('entity')), signed: { action: 'coa.put', target: () => 'coa-mapping' } } }, async (req) => {
    const p = PutCoaBody.safeParse(req.body);
    if (!p.success) throw new ApiError(400, 'VALIDATION', p.error.message);
    const { entity, reason, rules } = p.data;
    const actor = req.auth!.email;
    requireEntity(db, entity);
    const seen = new Set<string>();
    for (const r of rules) {
      const k = `${r.eventType}::${r.leg}`;
      if (seen.has(k)) throw new ApiError(400, 'DUPLICATE_RULE', `duplicate (eventType, leg): ${r.eventType}/${r.leg}`);
      seen.add(k);
    }
    // reserved_p1 accounts (e.g. RevaluationSurplus) are seeded but not yet executable —
    // only 'active' accounts may be mapping targets (spec §10.3).
    const active = new Set((db.prepare("SELECT name FROM accounts WHERE entity_id = ? AND status = 'active'").all(entity) as Array<{ name: string }>).map((a) => a.name));
    for (const r of rules) {
      if (!active.has(r.account)) throw new ApiError(400, 'UNKNOWN_ACCOUNT', `account not in active CoA seed: ${r.account}`);
    }
    return deps.mutex.run('policy-write', async () => {
      const curCoa = getActiveCoaMapping(db, entity);
      // Rules is an ARRAY where order is meaningful (a reordered mapping is a different
      // mapping) — deliberately NOT the canonical() helper above, which sorts object keys
      // but must never reorder arrays; this comparison intentionally diverges from it.
      if (JSON.stringify(rules) === JSON.stringify(curCoa.rules)) {
        throw new ApiError(409, 'NO_CHANGE', 'submitted rules equal the active mapping');
      }
      const { doc: beforeDoc } = getActivePolicy(db, entity);
      const newRuleVersion = bumpVersion(beforeDoc.ruleVersion);          // V1 invariant
      const newDoc: PolicyDoc = { ...beforeDoc, ruleVersion: newRuleVersion };
      let coaVersion = 0, policyVersion = 0;
      const txn = db.transaction(() => {
        commitActionSignature(db, req);
        coaVersion = insertCoaMappingVersion(db, entity, rules, newRuleVersion, actor);
        policyVersion = insertPolicyVersion(db, entity, newDoc, actor);
        appendChange(db, {
          entityId: entity, actor, objectType: 'mapping_rule',
          objectRef: `coa_mapping_sets:${entity}:v${coaVersion}`,
          before: JSON.stringify(curCoa.rules), after: JSON.stringify(rules), reason,
        });
        appendChange(db, {
          entityId: entity, actor, objectType: 'policy_set',
          objectRef: `policy_sets:${entity}:v${policyVersion}`,
          before: JSON.stringify(beforeDoc), after: JSON.stringify(newDoc),
          reason: `ruleVersion bump (V1 invariant) — ${reason}`,
        });
      });
      txn();
      return { coaVersion, ruleVersion: newRuleVersion, policyVersion, rules };
    });
  });

  // GET /policy/history — append-only change_log (Task 4) + policy/coa version lists.
  // entity is REQUIRED (400 from the access resolver), same as GET /policy/active and the write endpoints.
  app.get<{ Querystring: { entity?: string } }>('/policy/history', { config: { access: entityAccess(fromQuery('entity')) } }, async (req) => {
    if (!req.query.entity) throw new ApiError(400, 'VALIDATION', 'entity query param is required');
    requireEntity(db, req.query.entity);
    const e = req.query.entity;
    return {
      changes: listChanges(db, e),
      policyVersions: db.prepare('SELECT version, created_at AS createdAt, created_by AS createdBy FROM policy_sets WHERE entity_id = ? ORDER BY version DESC').all(e),
      coaVersions: db.prepare('SELECT version, rule_version AS ruleVersion, created_at AS createdAt, created_by AS createdBy FROM coa_mapping_sets WHERE entity_id = ? ORDER BY version DESC').all(e),
    };
  });

  // GET /onboarding/:id — entity meta + derived sources + ownership attestation state
  app.get<{ Params: { id: string } }>('/onboarding/:id', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    const entity = requireEntity(db, req.params.id);
    const sources = deriveSources(db, req.params.id);
    // entity_address rows are already canonical (or a verbatim seed string that must be shown as stored)
    const listed = new Set(sources.map((s) => s.wallet));
    const sourcesOut = sources.map((s) => {
      const att = latestAttestation(db, req.params.id, s.wallet);
      return {
        wallet: s.wallet, eventCount: s.eventCount, isDemoOwned: s.isDemoOwned,
        ownership: att ? { verified: true, verifiedAt: att.verifiedAt } : { verified: false },
      };
    });
    const unlistedMap = listAttestations(db, req.params.id)
      .filter((a) => !listed.has(a.wallet))
      .reduce<Record<string, { wallet: string; verifiedAt: number }>>((acc, a) => {
        if (!acc[a.wallet] || a.verifiedAt > acc[a.wallet]!.verifiedAt) acc[a.wallet] = { wallet: a.wallet, verifiedAt: a.verifiedAt };
        return acc;
      }, {});
    return {
      entity: { id: entity.id, displayName: entity.displayName, meta: DEMO_ENTITY_META[entity.id] ?? null },
      sources: sourcesOut,
      unlistedVerified: Object.values(unlistedMap),
    };
  });

  // POST /onboarding/challenge — issue single-use nonce
  app.post<{ Params: { id: string }; Body: { wallet?: string } }>('/entities/:id/onboarding/challenge', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    if (!req.body?.wallet) throw new ApiError(400, 'VALIDATION', 'wallet required');
    return issueChallenge(db, req.params.id, req.body.wallet, Date.now());
  });

  // POST /onboarding/verify — server-side signature verification → attestation
  app.post<{ Params: { id: string }; Body: { wallet?: string; nonce?: string; signature?: string; connectedAccount?: string } }>(
    '/entities/:id/onboarding/verify', { config: { access: entityAccess(fromParam('id')) } },
    async (req) => {
      const { wallet, nonce, signature, connectedAccount } = req.body ?? {};
      if (!wallet || !nonce || !signature) throw new ApiError(400, 'VALIDATION', 'wallet, nonce, signature required');
      const normalizedWallet = normalizeSuiAddress(wallet);
      if (connectedAccount !== undefined && normalizeSuiAddress(connectedAccount) !== normalizedWallet) {
        throw new ApiError(400, 'VALIDATION', 'connectedAccount must match wallet');
      }
      const att = await verifyOwnership(
        db,
        { entityId: req.params.id, wallet: normalizedWallet, nonce, signature, connectedAccount: normalizedWallet, initiatedBy: req.auth!.email },
        Date.now(),
      );
      return { verdict: 'VERIFIED', attestation: { wallet: att.wallet, verifiedAt: att.verifiedAt, verifier: att.verifier, templateVersion: att.templateVersion } };
    },
  );

  // Asset registry (Task 5). Chain reads go through stateService.getCoinInfo, never
  // getCoinMetadata — see makeGrpcCoinInfoFetcher for why.
  app.get<{ Params: { id: string } }>('/entities/:id/assets', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    return { assets: listAssets(db, req.params.id) };
  });

  app.post<{ Params: { id: string }; Body: { coinType?: string; decimals?: number; symbol?: string; reason?: string } }>(
    '/entities/:id/assets', { config: { access: entityAccess(fromParam('id')) } }, async (req, reply) => {
      requireEntity(db, req.params.id);
      const b = req.body ?? {};
      if (!b.coinType) throw new ApiError(400, 'VALIDATION', 'coinType is required');
      if (!deps.grpc) throw new ApiError(503, 'CHAIN_CLIENT_UNAVAILABLE', 'no gRPC client configured for chain reads');
      const coinInfoFetcher = makeGrpcCoinInfoFetcher(deps.grpc, COIN_INFO_TIMEOUT_MS);
      try {
        const { status, row } = await registerAsset(db, coinInfoFetcher, {
          entityId: req.params.id, coinType: b.coinType,
          decimals: b.decimals, symbol: b.symbol, reason: b.reason,
          actor: req.auth!.email, now: new Date().toISOString(),
        });
        reply.code(status);
        return row;
      } catch (e) {
        if (e instanceof RegisterError) throw new ApiError(e.status, e.code, e.message);
        throw e;
      }
    });

  app.delete<{ Params: { id: string; coinType: string } }>('/entities/:id/assets/:coinType', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    try {
      correctAsset(db, req.params.id, decodeURIComponent(req.params.coinType), req.auth!.email, new Date().toISOString());
      return { corrected: true };
    } catch (e) {
      if (e instanceof RegisterError) throw new ApiError(e.status, e.code, e.message);
      throw e;
    }
  });

  // Manual price entry (Task 4; as-of gate relaxed per spec v2.3). MVP main path for
  // period-end revaluation, fail-closed: unregistered coinType, malformed price, or an
  // as-of date outside any known period's date range are all rejected at the write
  // boundary, never silently coerced. as_of no longer needs to land exactly on a period
  // cut-off date — this unbricks event-day pricing (e.g. a mid-period payment) that Task 9's
  // fail-closed PRICE_MISSING gate would otherwise reject with no way to supply a price.
  const priceBodySchema = z.object({
    coinType: z.string().min(1),
    asOf: z.string().min(1),
    price: z.string().min(1),
  });

  app.post<{ Params: { id: string }; Body: unknown }>('/entities/:id/prices', { config: { access: entityAccess(fromParam('id')) } }, async (req, reply) => {
    requireEntity(db, req.params.id);
    const parsed = priceBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'VALIDATION', parsed.error.issues.map((i) => i.message).join('; '));
    const { coinType: rawCoinType, asOf, price } = parsed.data;

    let coinType: string;
    try {
      coinType = canonicalCoinType(rawCoinType);
    } catch (e) {
      if (e instanceof CoinTypeError) throw new ApiError(400, e.code, e.message);
      throw e;
    }
    if (getAssetDecimals(db, req.params.id, coinType) === null) {
      throw new ApiError(400, 'ASSET_NOT_REGISTERED', `coinType ${coinType} is not registered for entity ${req.params.id}`);
    }
    const period = periodHoldingDate(db, req.params.id, asOf);
    if (!period) {
      throw new ApiError(400, 'VALIDATION', `asOf ${asOf} is not within any known period`);
    }

    const priceMinor = parsePriceToMinor(price);
    const row = db.transaction(() => {
      if (getPeriodLock(db, req.params.id, period.periodId).status === 'LOCKED') {
        throw new ApiError(409, 'PERIOD_LOCKED', `period ${period.periodId} is locked; reopen it before changing its prices`);
      }
      return insertPricePoint(db, {
        entityId: req.params.id, coinType, asOf,
        priceMinor: priceMinor.toString(), quoteCurrency: 'USD', principalMarket: 'manual',
        source: 'manual', level: 'LEVEL_2',
      });
    })();
    reply.code(201);
    return row;
  });

  app.get<{ Params: { id: string }; Querystring: { coinType?: string } }>('/entities/:id/prices', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    // A malformed filter value can't match any stored (already-canonicalized) coinType —
    // fall back to the raw string rather than 400ing a read-only query param; it simply
    // yields an empty result set, which is the correct answer to "history for a coin that
    // was never validly written."
    let coinTypeFilter: string | undefined;
    if (req.query.coinType) {
      try { coinTypeFilter = canonicalCoinType(req.query.coinType); } catch { coinTypeFilter = req.query.coinType; }
    }
    const history = listPriceHistory(db, req.params.id, coinTypeFilter);
    const currentIds = new Set<string>();
    for (const asOf of new Set(history.map((r) => r.asOf))) {
      for (const r of latestPricesAt(db, req.params.id, asOf)) currentIds.add(r.id);
    }
    return { prices: history.map((r) => ({ ...r, superseded: !currentIds.has(r.id) })) };
  });

  // Period-end revaluation (Task 6, spec §6). Preview is READ-ONLY (its sandbox transaction
  // always rolls back) and never 400s on missing prices — it reports them. Run is the write
  // path: all-or-nothing PRICE_MISSING, dual-fingerprint replay gate, reversal rerun.
  app.get<{ Params: { id: string }; Querystring: { periodId?: string } }>(
    '/entities/:id/revaluation/preview', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
      requireEntity(db, req.params.id);
      const { periodId } = requirePeriod(db, req.params.id, req.query.periodId);
      return previewRun(db, req.params.id, periodId);
    });

  app.post<{ Params: { id: string }; Body: { periodId?: string } }>(
    '/entities/:id/revaluation/run', { config: { access: entityAccess(fromParam('id')) } }, async (req, reply) => {
      requireEntity(db, req.params.id);
      const { periodId } = requirePeriod(db, req.params.id, req.body?.periodId);
      // Refuses a month that is locked (409 PERIOD_LOCKED) or not the active one (409 PERIOD_NOT_ACTIVE), like run-rules.
      const result = executeRun(db, req.params.id, periodId, deps.auth.now());
      reply.code(201);
      return result;
    });

  // 1. GET /entities
  // Pending invitations for this account's email are accepted first, so a company the caller was just invited to is in this response.
  app.get('/entities', { config: { access: accountAccess } }, async (req) => ({
    entities: db.transaction(() => {
      acceptInvitationsForEmail(db, req.auth!.accountId, req.auth!.email, deps.auth.now());
      return listEntitiesForAccount(db, req.auth!.accountId);
    })().map(entityDTO),
  }));

  // Classify one event and persist the suggestion. AI failure never throws
  // (classifyEvent degrades to NEEDS_REVIEW); setAiSuggestion can still throw
  // StateError if a concurrent request already transitioned the event.
  async function classifyAndStore(ev: EventRow): Promise<{ degraded: boolean }> {
    const res = await classifyEvent(
      { rawJson: ev.rawJson },
      { client: deps.classifyClient, model: cfg.aiModelClassify, threshold: cfg.aiConfidenceThreshold },
    );
    setAiSuggestion(db, ev.id, {
      aiEventType: res.suggestion.eventType,
      aiPurpose: res.suggestion.economicPurpose,
      aiCounterparty: res.suggestion.counterparty,
      aiConfidence: res.suggestion.confidence,
      aiReasoning: res.suggestion.reasoning,
      nextStatus: res.routing,
    });
    return { degraded: res.degraded };
  }

  // 2. POST /entities/:id/ingest — classification runs automatically on ingest;
  // the per-event classify endpoint remains for re-display but is a no-op once classified.
  app.post<{ Params: { id: string } }>('/entities/:id/ingest', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    let classified = 0, degraded = 0;
    for (const ev of listByStatus(db, req.params.id, 'INGESTED')) {
      // Model-vs-code rule: a raw OPENING_LOT is self-describing (historical cost + qty
      // come straight from the payload) — there is nothing for the LLM to judge. Approve
      // it deterministically WITHOUT touching the AI module. The state machine has no
      // INGESTED→APPROVED edge, so we take the same two hops the review path uses
      // (→NEEDS_REVIEW then →APPROVED via setDecision), stamping a deterministic marker
      // that records the LLM was bypassed.
      if (rawEventTypeOf(ev.rawJson) === 'OPENING_LOT') {
        try {
          const purpose = (JSON.parse(ev.rawJson) as { economicPurpose?: unknown }).economicPurpose;
          const finalPurpose = typeof purpose === 'string' && purpose.length > 0 ? purpose : 'OPENING_LOT';
          setAiSuggestion(db, ev.id, {
            aiEventType: 'OPENING_LOT', aiPurpose: finalPurpose, aiCounterparty: null,
            aiConfidence: 1, aiReasoning: 'deterministic OPENING_LOT ingest — LLM bypassed (model-vs-code rule)',
            nextStatus: 'NEEDS_REVIEW',
          });
          setDecision(db, ev.id, { finalEventType: 'OPENING_LOT', finalPurpose });
          classified++;
        } catch (err) {
          if (err instanceof StateError) continue; // concurrent transition — someone else handled it
          throw err;
        }
        continue;
      }
      try {
        const r = await classifyAndStore(ev);
        classified++;
        if (r.degraded) degraded++;
      } catch (err) {
        // Concurrent ingest already transitioned this event between our list
        // and this write — the other request classified it; skip, don't 500.
        if (err instanceof StateError) continue;
        throw err;
      }
    }
    const events = listEvents(db, req.params.id);
    return { ingested: events.length, events: events.map(eventDTO), classified, degraded };
  });

  // 3. GET /entities/:id/events
  app.get<{ Params: { id: string }; Querystring: { periodId?: string } }>('/entities/:id/events', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const periodId = optionalPeriod(req.params.id, req.query.periodId);
    const events = periodId === undefined ? listEvents(db, req.params.id) : listEventsByPeriod(db, req.params.id, periodId);
    return { events: events.map(eventDTO) };
  });

  // 3a. POST /entities/:id/events — ingest gate: refuses+logs events dated into a LOCKED period.
  app.post<{ Params: { id: string }; Body: { event: unknown } }>('/entities/:id/events', { config: { access: entityAccess(fromParam('id')) } }, async (req, reply) => {
    requireEntity(db, req.params.id);
    if (req.body?.event === undefined) {
      return reply.code(400).send({ error: { code: 'INVALID_EVENT_TIME', message: 'event body is required' } });
    }
    try {
      const rawJson = JSON.stringify(req.body.event);
      const { eventId, periodId, duplicate } = ingestEvent(db, req.params.id, rawJson, deps.auth.now());
      // The same event sent again: answered with the one already stored, 200 rather than 201 — nothing was created.
      if (duplicate) return reply.code(200).send({ eventId, periodId, duplicate: true });
      return reply.code(201).send({ eventId, periodId });
    } catch (err) {
      if (err instanceof PeriodLockedError) {
        return reply.code(409).send({
          error: {
            code: 'PERIOD_LOCKED_FOR_DATE', message: err.message,
            details: { periodId: err.periodId, eventTime: err.eventTime },
          },
        });
      }
      if (err instanceof AssetGateError) {
        // Defect A gate rejection: client sent an event referencing an unregistered asset
        // or a decimal scale that disagrees with the registry. This is a client error, not
        // a server fault — a 500 here would cause upstream retries that can never succeed.
        return reply.code(422).send({ error: { code: err.reason, message: err.message } });
      }
      if (err instanceof Error && err.message.startsWith('INVALID_EVENT_TIME')) {
        return reply.code(400).send({ error: { code: 'INVALID_EVENT_TIME', message: err.message } });
      }
      throw err;
    }
  });

  // 4. POST /events/:id/classify — idempotent: already-classified events (auto pass
  // on ingest) return their current state instead of an ILLEGAL_TRANSITION 409.
  app.post<{ Params: { id: string } }>('/events/:id/classify', { config: { access: entityAccess(fromEventParam('id')) } }, async (req) => {
    const ev = requireEvent(db, req.params.id);
    if (ev.status !== 'INGESTED') {
      return { event: eventDTO(ev), degraded: false };
    }
    const { degraded } = await classifyAndStore(ev);
    return { event: eventDTO(getEvent(db, ev.id)!), degraded };
  });

  // 5. GET /entities/:id/review-queue
  app.get<{ Params: { id: string }; Querystring: { periodId?: string } }>('/entities/:id/review-queue', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const periodId = optionalPeriod(req.params.id, req.query.periodId);
    const waiting = listByStatus(db, req.params.id, 'NEEDS_REVIEW')
      .filter((ev) => (periodId === undefined || ev.periodId === periodId) && stillNeedsReview(db, ev.id));
    return { events: waiting.map(eventDTO) };
  });

  // 6. POST /reviews/:eventId/copilot
  app.post<{ Params: { eventId: string } }>('/reviews/:eventId/copilot', { config: { access: entityAccess(fromEventParam('eventId')) } }, async (req) => {
    const ev = requireEvent(db, req.params.eventId);
    const advice = await reviewCopilot(
      { rawJson: ev.rawJson }, {},
      { client: deps.copilotClient, model: cfg.aiModelCopilot },
    );
    return { advice };
  });

  // 7. POST /reviews/:eventId/decide
  app.post<{ Params: { eventId: string }; Body: { finalEventType?: string; finalPurpose?: string } }>('/reviews/:eventId/decide', { config: { access: entityAccess(fromEventParam('eventId')), signed: { action: 'review.decide', target: (r) => `event:${(r.params as { eventId: string }).eventId}` } } }, async (req) => {
    const ev = requireEvent(db, req.params.eventId);
    const b = req.body ?? {};
    optStr(b.finalEventType, 'finalEventType'); optStr(b.finalPurpose, 'finalPurpose');
    if (!b.finalEventType || !b.finalPurpose) {
      throw new ApiError(400, 'VALIDATION', 'finalEventType and finalPurpose are required');
    }
    // Review C1: a human decision is an accounting judgment that changes what a reopen
    // would post — reject it while the period is locked. C2: derive the lock scope from
    // the event's OWN attributed period (never a caller-supplied periodId).
    if (!ev.periodId) {
      throw new ApiError(409, 'PERIOD_UNKNOWN', 'event has no attributed period');
    }
    if (getPeriodLock(db, ev.entityId, ev.periodId).status === 'LOCKED') {
      throw new ApiError(409, 'PERIOD_LOCKED', `period ${ev.periodId} is locked; reopen it before deciding classifications`);
    }
    // finalEventType feeds the rules engine (buildRuleInput); reject unknown types at
    // the boundary instead of letting the event strand as APPROVED-but-unpostable.
    if (!eventTypeSchema.safeParse(b.finalEventType).success) {
      throw new ApiError(400, 'VALIDATION', `unknown finalEventType ${b.finalEventType}; must be one of ${eventTypeSchema.options.join(', ')}`);
    }
    // Spec §4.3 (v2.2 follow-up): NETWORK_FEE_REBATE is NOT a classification judgment — it is
    // normalization's SIGN marker for a negative-net gas event (quantityMinor's schema forces a
    // positive integer, so direction travels in economicPurpose; gasRules branches on it into
    // contra-expense + income + new-lot accounting). A human decision cannot flip the sign of
    // what happened on chain: dropping the marker would book a net INFLOW as a fee spend
    // (FIFO-consuming lots that were never spent), and minting it would fabricate rebate income
    // and a lot from a genuine outflow. Symmetric, event-type-agnostic guard: a decide may
    // never add or remove the marker relative to the normalized payload.
    const rawPurpose = (JSON.parse(ev.rawJson) as { economicPurpose?: unknown }).economicPurpose;
    if ((rawPurpose === 'NETWORK_FEE_REBATE') !== (b.finalPurpose === 'NETWORK_FEE_REBATE')) {
      throw new ApiError(400, 'REBATE_MARKER_IMMUTABLE',
        rawPurpose === 'NETWORK_FEE_REBATE'
          ? 'this event is a negative-net gas rebate (sign encoded by economicPurpose); finalPurpose must keep NETWORK_FEE_REBATE'
          : 'NETWORK_FEE_REBATE encodes a normalization-derived negative net amount and cannot be assigned by a human decision');
    }
    db.transaction(() => {
      if (b.finalEventType === 'OPENING_LOT' && ev.periodId !== getPeriodSettings(db, ev.entityId).firstPeriod) {
        throw openingLotNotInFirstPeriod(db, ev.entityId, ev.periodId!);
      }
      setDecision(db, ev.id, { finalEventType: b.finalEventType!, finalPurpose: b.finalPurpose! });
      commitActionSignature(db, req);
    })();
    return { event: eventDTO(getEvent(db, ev.id)!) };
  });

  // 8. POST /entities/:id/run-rules
  app.post<{ Params: { id: string }; Body: { periodId?: string } }>('/entities/:id/run-rules', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const { periodId } = requirePeriod(db, req.params.id, req.body?.periodId);
    // Review C1: a locked period MUST reject new postings — otherwise the on-chain
    // anchor and the books diverge after close. Route guard + engine gate (periodOpen).
    // Design 1c §4: so must a month that is not the active one. Refused here, the request posts nothing at all; the
    // check is repeated in each event's transaction, where it is what guards the write.
    assertActivePeriod(db, req.params.id, periodId, deps.auth.now());
    const periodOpen = true;
    // C2 fix: scope candidates to THIS run's period. listByStatus is entity-wide,
    // so without this filter an event attributed to a different (possibly locked)
    // period would be evaluated against this request's periodOpen and posted under
    // its own periodId — bypassing that period's lock. See routes.ts run-rules review.
    // Sort candidates chronologically by eventTime so originators (OPENING_LOT, receipts)
    // post before the consumers that draw down their lots (spec §2). id breaks ties for a
    // deterministic order.
    const candidates = [
      ...listByStatus(db, req.params.id, 'APPROVED'),
      ...listByStatus(db, req.params.id, 'AUTO'),
    ]
      .filter((ev) => ev.periodId === periodId)
      .sort((a, b) => eventTimeOf(a).localeCompare(eventTimeOf(b)) || a.id.localeCompare(b.id));
    // Asked for the whole batch first, so that a refusal leaves nothing posted; repeated in each event's transaction.
    for (const ev of candidates) assertValuationsCurrent(db, ev, periodId);
    // Load the active policy/CoA ONCE per request (Task 3 read-path switchover) — never
    // per-event, and never from the legacy demo policy constants.
    const activePolicy = getActivePolicy(db, req.params.id);
    const activeCoa = getActiveCoaMapping(db, req.params.id);
    const enginePolicy = toResolvedPolicySet(activePolicy.doc, periodOpen);
    const engineCoa = buildCoaMappingFromRules(activeCoa.rules);
    // §4.4.1 (D9): negative-net GAS_FEE events cap their GasFeeExpense contra at what is
    // left of the cumulative balance, in event-time order (candidates are sorted
    // chronologically above). Maintain that running total across the loop.
    //
    // Task 8 review (Critical): the accumulator MUST also start from already-POSTED
    // GasFeeExpense lines, not '0' — otherwise staggered posting (batch 1
    // posts a positive-gas event, batch 2 later posts a negative-net event over the SAME
    // event set) drops the batch-1 contribution and produces a different contra/income
    // split than a single-batch post would (D9 determinism violation). Seed from posted
    // journal_entries here, then merge-advance it against the in-pass accumulation below
    // using the SAME (eventTime, id) ordering key candidates are sorted by, so a posted
    // event and an in-pass event with the same eventTime break ties identically regardless
    // of which batch each landed in.
    //
    // Design 1c §13: a rebate offsets the gas of its whole fiscal year, so the posted lines of
    // the year's earlier months count too, locked or not. They are only read. A rebate may arrive after
    // later-dated ones were posted; what those offset is no longer there for it. So the cap is the
    // smallest running total from the event's place onward, not the total at that place.
    const { from: yearStart } = fiscalYearOf(periodId, getPeriodSettings(db, req.params.id).fiscalYearStartMonth);
    const gasExpenseAcct = engineCoa.resolve({ eventType: 'GAS_FEE', leg: 'NETWORK_FEE', coinType: '' });
    const postedGasContrib: Array<{ eventTime: string; eventId: string; delta: bigint }> = [];
    if (gasExpenseAcct) {
      for (const row of listJournal(db, req.params.id)) {
        if (!row.periodId || row.periodId < yearStart || row.periodId > periodId) continue;
        const je = JSON.parse(row.jeJson) as { lines: Array<{ account: string; side: string; amountMinor: string }> };
        let delta = 0n;
        for (const line of je.lines) {
          if (line.account !== gasExpenseAcct) continue;
          delta += line.side === 'DEBIT' ? BigInt(line.amountMinor) : -BigInt(line.amountMinor);
        }
        if (delta === 0n) continue;
        const srcEvent = getEvent(db, row.eventId);
        if (!srcEvent) throw new ApiError(500, 'INTERNAL', `journal entry ${row.id} references missing event ${row.eventId}`);
        postedGasContrib.push({ eventTime: eventTimeOf(srcEvent), eventId: row.eventId, delta });
      }
      postedGasContrib.sort((a, b) => a.eventTime.localeCompare(b.eventTime) || a.eventId.localeCompare(b.eventId));
    }
    let gasExpenseToDateMinor = '0';
    let postedGasPtr = 0;
    let posted = 0, skipped = 0;
    // D14: memoize prices by as-of date WITHIN this single run-rules pass. Safe because the
    // whole loop is already scoped to one entityId (req.params.id) — never mix across
    // entities/days. Avoids re-querying price_points once per event when many candidates
    // share the same event date.
    const priceCache = new Map<string, PricePoint[]>();
    for (const ev of candidates) {
      // Merge in any already-posted GasFeeExpense contribution that sorts strictly before
      // this candidate under the (eventTime, id) key — same tiebreak as the candidates sort.
      // Task 8 minor: the comparator must BE the sort's comparator (localeCompare), not raw
      // `<` — the two disagree on mixed-case ids, and a merge key that diverges from the sort
      // key mis-seeds the accumulator for same-timestamp events.
      const evTime = eventTimeOf(ev);
      for (let next = postedGasContrib[postedGasPtr];
        next && (next.eventTime.localeCompare(evTime) < 0
          || (next.eventTime.localeCompare(evTime) === 0 && next.eventId.localeCompare(ev.id) < 0));
        next = postedGasContrib[postedGasPtr]) {
        gasExpenseToDateMinor = (BigInt(gasExpenseToDateMinor) + next.delta).toString();
        postedGasPtr++;
      }
      let running = BigInt(gasExpenseToDateMinor);
      let offsettable = running;
      for (const later of postedGasContrib.slice(postedGasPtr)) {
        running += later.delta;
        if (running < offsettable) offsettable = running;
      }
      const asOf = eventDateOf(db, ev);
      let prices = priceCache.get(asOf);
      if (!prices) { prices = pricesForEvent(db, ev); priceCache.set(asOf, prices); }
      // §4.5 (Task 10): keep the PRE-consumption lots around — buildRuleInput/evaluate only
      // returns lotMovements (deltas), not each consumed lot's original valuationDeltaMinor.
      // The DISPOSAL_RELEASE write below re-derives the attributed delta from these.
      const preLots = lotsForEvent(db, ev, activePolicy.doc);
      const output = evaluate(buildRuleInput(ev, {
        periodId, periodOpen, eventDate: asOf, lots: preLots, policySet: enginePolicy, coaMapping: engineCoa,
        gasExpenseToDateMinor: offsettable.toString(), prices,
      }));
      // JE-less POSTABLE outputs still carry lot movements that must persist — the old
      // `journalEntries.length === 0 → skip` guard is gone. Non-zero OPENING_LOT now posts
      // a real JE (Dr ACQUISITION / Cr OPENING_EQUITY, Task 1+2); the JE-less branch now
      // applies only to zero-basis opening lots and same-wallet INTERNAL_TRANSFER legs.
      if (output.decision !== 'POSTABLE') { skipped++; continue; }
      const acquireStamp = `${eventTimeOf(ev)}|${ev.id}`;
      // JE + movements are one atomic unit (spec §2): an injected movement failure must
      // roll the JE back too — no partial post. Counters mutate only after commit.
      let postedHere = 0, skippedHere = 0, refused = false;
      const persist = db.transaction(() => {
        postedHere = 0; skippedHere = 0;
        // A lock that lands between two events stops the rest: the request ends with the refusal, the earlier events stay posted.
        assertActivePeriod(db, req.params.id, periodId, deps.auth.now());
        assertValuationsCurrent(db, ev, periodId);
        // The entry was computed on lots read before this transaction. When they have changed since (a revaluation came in
        // between), nothing of it may be written: below, on the cost bases the release follows the rows of now, on fair
        // value preLots. The next run posts the event; until then it only waits, and the exception queue has no refusal for it.
        const stale = JSON.stringify(lotsForEvent(db, ev, activePolicy.doc)) !== JSON.stringify(preLots);
        // The other two are skipped like any event that cannot post; the exception queue reports them as RULES_FAILED with the reason.
        refused = stale || isMisplacedOpeningLot(db, ev) || valuedLotRefusal(db, ev, output.lotMovements) !== null;
        if (refused) return;
        let anchorJeId: string | null = null;
        for (const je of output.journalEntries) {
          const jeId = `je-${ev.id}-${je.idempotencyKey}`;
          const res = insertJournalEntry(db, {
            id: jeId,
            entityId: req.params.id,
            eventId: ev.id,
            jeJson: JSON.stringify(je),
            idempotencyKey: je.idempotencyKey,
            leafHash: leafHash(je),
            periodId: ev.periodId, // inherit from source event (spec §5.2.4)
            policySetVersion: activePolicy.doc.policySetVersion,
            // §9.2: JE header records the version of the rules that actually built the
            // CoA it posted against — not the policy doc's own copy of that version.
            ruleVersion: activeCoa.ruleVersion,
          });
          if (res === 'inserted') { postedHere++; if (anchorJeId === null) anchorJeId = jeId; } else skippedHere++;
        }
        // Movement idempotency root: the first JE's key (a JE-less opening lot roots on the
        // event id). Guarantees replay collides on idempotency_key → INSERT OR IGNORE no-op.
        const anchorKey = output.journalEntries[0]?.idempotencyKey ?? ev.id;
        // A move out of several lots brings several in, listed first in first out. They would tie on the event's stamp and
        // fall back to the order of their ids, so from the second one on the stamp also says which it is.
        let arrived = 0;
        const arrivalSeq = (nth: number): string => (nth === 0 ? acquireStamp : `${acquireStamp}#${String(nth).padStart(6, '0')}`);
        for (const m of output.lotMovements) {
          const isAcquire = !m.deltaQtyMinor.startsWith('-');
          insertLotMovement(db, {
            id: `lm-${anchorKey}-${m.lotId}`,
            entityId: ev.entityId, eventId: ev.id, jeId: anchorJeId,
            lotId: m.lotId,
            // Consume rows stamp the ACQUIRE lot's own lot_seq (spec §2). acquireLotSeq
            // fails loud if the referenced lot has no persisted acquire row — the Task-3
            // provisional fallback is gone now that buildRuleInput folds real lots.
            lotSeq: isAcquire ? arrivalSeq(arrived++) : acquireLotSeq(db, ev.entityId, m.lotId),
            periodId: ev.periodId!, coinType: m.coinType, wallet: m.wallet,
            deltaQtyMinor: m.deltaQtyMinor, deltaCostMinor: m.deltaCostMinor,
            costBasisMethod: 'FIFO', policySetVersion: activePolicy.doc.policySetVersion,
            idempotencyKey: `${anchorKey}|${m.lotId}`,
          });
        }
        // §4.5 (CPA B1, Task 10): for each lot CONSUMED by this event (negative movement) that
        // carried a revalued GAAP_FV delta, release the attributed portion of that delta so a
        // future revaluation's `prior = cost + cumulativeDeltaMinor` baseline shrinks in lockstep
        // with the lot's already-shrunk remaining cost (lot_movement is unchanged, D3). Skipped
        // for lots with no valuationDeltaMinor (never revalued). The cost tracks release the
        // write-down instead (design 1c §8.1).
        // A move between own wallets disposes of nothing: what the source lot releases arrives in the receiving lot, in
        // rows of the opposite sign (TRANSFER_IN, design 1c-B2 §5.3), so the two together are valued as before.
        const moved = (ev.finalEventType ?? rawEventTypeOf(ev.rawJson)) === 'INTERNAL_TRANSFER';
        for (const m of output.lotMovements) {
          if (!m.deltaQtyMinor.startsWith('-')) continue; // acquisition leg, not a disposal
          const preLot = preLots.find((l) => l.lotId === m.lotId);
          if (!preLot) continue;
          const to = moved ? receivingLot(db, ev.entityId, m.lotId, output.lotMovements) : null;
          const takeQty = (-BigInt(m.deltaQtyMinor)).toString();
          if (basisOf(activePolicy.doc, m.coinType) !== 'GAAP_FV') {
            const shares = releaseImpairment(db, {
              entityId: ev.entityId, lotId: m.lotId, periodId: ev.periodId!, eventId: ev.id, takeQtyMinor: takeQty,
              fromQtyMinor: preLot.remainingQtyMinor, jeId: anchorJeId, policySetVersion: activePolicy.doc.policySetVersion,
            });
            if (to) {
              arriveImpairment(db, {
                entityId: ev.entityId, lotId: to.lotId, fromLotId: m.lotId, periodId: ev.periodId!, eventId: ev.id,
                qtyAfterMinor: to.qtyAfterMinor, ...shares, jeId: anchorJeId, policySetVersion: activePolicy.doc.policySetVersion,
              });
            }
            continue;
          }
          if (preLot.valuationDeltaMinor === undefined) continue;
          const takenDelta = takenShare(preLot.valuationDeltaMinor, takeQty, preLot.remainingQtyMinor);
          // Same trunc-division, same inputs as the engine's revaluedCarrying takenPnlDelta —
          // the release row's pnl share must equal the JE's UNREALIZED_*_RECLASS amount exactly,
          // so pnlBuckets' sum stays identical to the per-lot unrealized GL balance.
          const takenPnl = takenShare(preLot.valuationPnlDeltaMinor ?? '0', takeQty, preLot.remainingQtyMinor);
          // Skip only when NOTHING was released. delta and pnl can differ in reachability: an
          // opening delta and a P&L delta that offset each other fold to a zero total (takenDelta
          // '0') while the engine still reclassifies the nonzero P&L share — dropping the row
          // would silently desync the bucket from the GL.
          if (takenDelta === '0' && takenPnl === '0') continue;
          const latestVal = latestValuationForLot(db, ev.entityId, m.lotId);
          if (!latestVal) {
            throw new Error(`run-rules: lot ${m.lotId} carries valuationDeltaMinor but has no lot_valuation row — fold/store desync`);
          }
          // Deviation from the brief's literal "seq 沿用該 lot 最新 seq" (documented per
          // dev-rules.md's spec-deviation protocol): schema.sql's idx_lot_valuation_opening
          // is a PARTIAL UNIQUE index — at most ONE seq=0 row per (entity, lot, basis), ever
          // (D6 permanence). A lot whose only valuation row so far is the seq-0 ASU transition
          // (real scenario: dispose right after the first GAAP_FV run, before any period
          // reval creates a seq>=1 row for it) would otherwise try to insert a SECOND seq=0
          // row here and hit that constraint. Every OTHER reason type stamps lot_valuation.seq
          // from the run's OWN seq column (see executeRun's `d.seq === 0 ? 0 : run.seq`) — mint
          // DISPOSAL_RELEASE the same way instead of trusting the lot's latest row's seq.
          const runSeq = (db.prepare('SELECT seq FROM revaluation_run WHERE id = ?').get(latestVal.runId) as { seq: number } | undefined)?.seq;
          if (runSeq === undefined) {
            throw new Error(`run-rules: lot_valuation row ${latestVal.id} references orphan run_id ${latestVal.runId}`);
          }
          const release: Parameters<typeof insertValuation>[1] = {
            entityId: ev.entityId, lotId: m.lotId, periodId: ev.periodId!,
            runId: latestVal.runId, seq: runSeq, basis: latestVal.basis,
            qtyMinor: takeQty,
            // Not a full FV snapshot (no new price observed) — prior/current bracket only the
            // delta portion being released, so delta === current - prior stays true for anyone
            // folding this row generically.
            priorCarryingMinor: takenDelta, currentValueMinor: '0', deltaMinor: (-BigInt(takenDelta)).toString(),
            pnlDeltaMinor: (-BigInt(takenPnl)).toString(),
            pricePointId: null, jeId: anchorJeId, reason: 'DISPOSAL_RELEASE',
            policySetVersion: activePolicy.doc.policySetVersion, supersededBy: null,
          };
          insertValuation(db, release, ev.id); // idSuffix: two separate disposal events draining the SAME lot under the
          // SAME still-current run/seq (no intervening revaluation) must not collide on id.
          if (to) {
            insertValuation(db, {
              ...release, lotId: to.lotId, reason: 'TRANSFER_IN', qtyMinor: to.qtyAfterMinor,
              priorCarryingMinor: '0', currentValueMinor: takenDelta, deltaMinor: takenDelta, pnlDeltaMinor: takenPnl,
            }, ev.id);
          }
        }
        // The amounts these explained have changed with the movements above (design 1c §8), so they are decided again.
        undecideReconDispositions(db, ev.entityId, periodId, output.lotMovements,
          { by: req.auth!.email, at: deps.auth.now(), note: `event ${ev.id} posted` });
        // markPosted joins the SAME transaction (spec §6 #2): a crash between commit and the
        // status flip would leave the event AUTO with movements committed → next run folds the
        // drained pool, FIFO picks a different lot → new idempotency key → double consume. Atomic
        // flip closes that window (better-sqlite3 transactions are synchronous).
        markPosted(db, ev.id);
      });
      persist();
      if (refused) { skipped++; continue; }
      // Advance the accumulator with THIS event's own effect on the GasFeeExpense account
      // (DEBIT recognizes fee expense; CREDIT is the §4.4.1 contra reducing it back) before
      // moving to the next event — the "as-of, not-including" ordering the spec requires.
      if (gasExpenseAcct) {
        let delta = 0n;
        for (const je of output.journalEntries) {
          for (const line of je.lines) {
            if (line.account !== gasExpenseAcct) continue;
            delta += line.side === 'DEBIT' ? BigInt(line.amountMinor) : -BigInt(line.amountMinor);
          }
        }
        if (delta !== 0n) gasExpenseToDateMinor = (BigInt(gasExpenseToDateMinor) + delta).toString();
      }
      posted += postedHere; skipped += skippedHere;
    }
    return { posted, skipped, journal: journalDTO(db, req.params.id) };
  });

  // 9. GET /entities/:id/journal
  app.get<{ Params: { id: string }; Querystring: { periodId?: string } }>('/entities/:id/journal', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    return { journal: journalDTO(db, req.params.id, optionalPeriod(req.params.id, req.query.periodId)) };
  });

  // 9a. GET /entities/:id/lots — lots remaining at the end of the month asked for, with provenance, movement history,
  // and fail-loud drift objects (persisted fold vs recompute-on-read). READ-ONLY.
  app.get<{ Params: { id: string }; Querystring: { periodId?: string } }>('/entities/:id/lots', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const { periodId } = requirePeriod(db, req.params.id, req.query.periodId);
    return buildLotsDTO(db, req.params.id, periodId);
  });

  // Exception Queue (Phase 1 A-1)
  app.get<{ Params: { id: string }; Querystring: { periodId?: string } }>('/entities/:id/exceptions', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const { periodId } = requirePeriod(db, req.params.id, req.query.periodId);
    const list = exceptionDTO(db, req.params.id, periodId, cfg.exceptionLowConfidence);
    const blocking = list.filter((e) => BLOCKING_CATEGORIES.includes(e.category) && blocksClose(e.disposition)).length;
    const byCategory: Record<string, number> = {};
    for (const e of list) byCategory[e.category] = (byCategory[e.category] ?? 0) + 1;
    return { exceptions: list, summary: { open: list.filter((e) => isOpen(e.disposition)).length, blocking, byCategory } };
  });

  app.get<{ Params: { id: string }; Querystring: { periodId?: string } }>('/entities/:id/close-readiness', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const { periodId } = requirePeriod(db, req.params.id, req.query.periodId);
    // Must use the same predicate as the snapshot gate below (routes.ts, POST /snapshot). A
    // readiness endpoint that reports closeable:true where the gate 409s is worse than no
    // endpoint at all.
    const exBlockers = exceptionDTO(db, req.params.id, periodId, cfg.exceptionLowConfidence)
      .filter((e) => BLOCKING_CATEGORIES.includes(e.category) && blocksClose(e.disposition));
    const reconBlockers = openMaterialReconBlockers(db, req.params.id, periodId);
    const registryBlockers = unregisteredAssetBlockers(db, req.params.id, periodId);
    return {
      exceptions: { blocking: exBlockers.length, blockers: exBlockers },
      recon: { blocking: reconBlockers.length, blockers: reconBlockers.map((b) => encodeReconBreakId(b.wallet, b.coinType)) },
      registry: { blocking: registryBlockers.length, blockers: registryBlockers.map((b) => b.coinType) },
      closeable: exBlockers.length === 0 && reconBlockers.length === 0 && registryBlockers.length === 0,
    };
  });

  // Trial Balance / Roll-Forward read endpoints (Task 6): read-only reports + audit meta +
  // LOCKED-period drift fail-loud (spec ruling 4), over the months `from` to `to`; one month is both. PolicyPersistenceError (503, global handler) and
  // data-corruption throws (500) keep their real contract.
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>('/entities/:id/trial-balance', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const { from, to } = requireRange(db, req.params.id, req.query.from, req.query.to);
    const tb = buildTrialBalance(db, req.params.id, from, to);
    const meta = buildReportMeta(db, req.params.id, to);
    const drift = rangeDrift(db, req.params.id, from, to);
    return { rows: tb.rows, tieOut: tb.tieOut, meta, drift, hasOpen: hasOpenMonth(db, req.params.id, from, to) };
  });

  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>('/entities/:id/roll-forward', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const { from, to } = requireRange(db, req.params.id, req.query.from, req.query.to);
    const rf = buildRollForward(db, req.params.id, from, to);
    const meta = buildReportMeta(db, req.params.id, to);
    // Fix 2: same LOCKED-period drift object the TB endpoint returns (null when OPEN). Surfaces
    // here too so the roll-forward view can flag a post-lock ledger edit that broke the
    // completeness (per-coin GL tie) or je dimension of the frozen snapshot.
    const drift = rangeDrift(db, req.params.id, from, to);
    return { ...rf, meta, drift, hasOpen: hasOpenMonth(db, req.params.id, from, to) };
  });

  // Period Close Cockpit (Phase 2 B1)
  app.get<{ Params: { id: string }; Querystring: { periodId?: string } }>('/entities/:id/close-cockpit', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const { periodId } = requirePeriod(db, req.params.id, req.query.periodId);
    return buildCockpit(db, req.params.id, periodId, cfg.exceptionLowConfidence);
  });

  app.post<{ Params: { id: string }; Body: { periodId?: string } }>('/entities/:id/period/lock', { config: { access: entityAccess(fromParam('id')), signed: { action: 'period.lock', target: periodTarget } } }, async (req) => {
    requireEntity(db, req.params.id);
    // The signed target is built from the same value: a periodId that is not a string must not reach the handler.
    const periodId = periodInBody(req);
    const now = deps.auth.now();
    try {
      const row = db.transaction(() => {
        // Recompute server-side — NEVER trust client-sent lights.
        const view = buildCockpit(db, req.params.id, periodId, cfg.exceptionLowConfidence);
        // Before the lights are judged, so that a month whose turn has not come says so instead of listing its red lights.
        const locked = lockPeriod(db, {
          entityId: req.params.id, periodId,
          lightsSnapshot: JSON.stringify(view.lights), lockedBy: req.auth!.email, now,
        });
        if (!view.closeable) {
          const reds = view.lights.filter((l) => l.status !== 'mock' && l.status !== 'green').map((l) => l.key);
          throw new ApiError(409, 'LIGHTS_NOT_GREEN', `blocking lights not green: ${reds.join(', ')}`); // undoes the lock
        }
        markEntityProposalsStale(db, req.params.id, periodId, req.auth!.email, now);
        commitActionSignature(db, req);
        return locked;
      })();
      return { lock: row };
    } catch (err) {
      if ((err as Error).message.startsWith('ILLEGAL_TRANSITION')) throw new ApiError(409, 'ILLEGAL_TRANSITION', (err as Error).message);
      throw err;
    }
  });

  app.post<{ Params: { exceptionId: string }; Body: { state?: string; reasonCode?: string; reasonNote?: string; periodId?: string } }>('/exceptions/:exceptionId/disposition', { config: { access: entityAccess(fromExceptionParam('exceptionId')), signed: { action: 'exception.dispose', target: (r) => `exception:${(r.params as { exceptionId: string }).exceptionId}` } } }, async (req) => {
    const decoded = decodeURIComponent(req.params.exceptionId);
    const sep = decoded.indexOf(':');
    if (sep < 0) throw new ApiError(400, 'VALIDATION', 'exceptionId must be category:eventId');
    const category = decoded.slice(0, sep);
    const eventId = decoded.slice(sep + 1);
    const b = req.body ?? {};
    const reasonNote = optStr(b.reasonNote, 'reasonNote') ?? null;
    const givenPeriodId = optStr(b.periodId, 'periodId');
    if (!b.state || !b.reasonCode) throw new ApiError(400, 'VALIDATION', 'state and reasonCode are required');
    if (!REASON_CODES.includes(b.reasonCode as never)) throw new ApiError(400, 'VALIDATION', `unknown reasonCode ${b.reasonCode}`);
    if (b.reasonCode === 'OTHER' && !reasonNote) throw new ApiError(400, 'VALIDATION', 'reasonNote required when reasonCode is OTHER');

    // Re-validate against live exceptions — reject forged / stale ids.
    const ev = getEvent(db, eventId);
    if (!ev) throw exceptionNotFound(eventId);
    const { periodId } = requirePeriod(db, ev.entityId, givenPeriodId);
    const to = b.state;

    try {
      const row = db.transaction(() => {
        const live = collectExceptions(db, ev.entityId, periodId, cfg.exceptionLowConfidence)
          .find((e) => e.category === category && e.eventId === eventId);
        if (!live) throw new ApiError(404, 'EXCEPTION_NOT_FOUND', `no current exception ${decoded}`);
        assertDecidable(db, ev.entityId, periodId, deps.auth.now());
        refuseResolvedInReview(category, to);
        const applied = applyDisposition(db, {
          entityId: ev.entityId, category, eventId,
          to: to as DispositionState, reasonCode: b.reasonCode as never,
          reasonNote, decidedBy: req.auth!.email, now: Date.now(),
          source: 'HUMAN',
        });
        commitActionSignature(db, req);
        return applied;
      })();
      return { disposition: row };
    } catch (err) {
      if ((err as Error).message.startsWith('ILLEGAL_TRANSITION')) {
        throw new ApiError(409, 'ILLEGAL_TRANSITION', (err as Error).message);
      }
      throw err;
    }
  });

  // Triage agent (exception-triage proposals — agent proposes, human accepts)
  app.post<{ Params: { id: string }; Body: { periodId?: string } }>('/entities/:id/triage/run', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const given = optStr(req.body?.periodId, 'periodId');
    // F1a: a round is only ever about the active month. A later one could not have its proposals accepted yet. A locked
    // month is let through: the round itself says so (roundSkipped) and proposes nothing.
    const activeId = activePeriodId(db, req.params.id, deps.auth.now());
    const periodId = given === undefined ? activeId : requirePeriod(db, req.params.id, given).periodId;
    if (periodId > activeId) {
      throw new ApiError(409, 'PERIOD_NOT_ACTIVE', `lock ${activeId} first: ${periodId} is triaged only after it`);
    }
    try {
      return { run: await triage.runOnce(req.params.id, periodId) };
    } catch (err) {
      if ((err as Error).message === 'TRIAGE_BUSY') throw new ApiError(409, 'TRIAGE_BUSY', 'a triage run is already in progress');
      throw err;
    }
  });

  app.get<{ Params: { id: string }; Querystring: { status?: string } }>('/entities/:id/triage/proposals', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    // Lazy stale sweep (I2): a locked and anchored month can never accept — expire its open proposals, and only its own.
    for (const periodId of new Set(listProposals(db, req.params.id, 'proposed').map((p) => p.periodId))) {
      if (isReadOnlyMonth(db, req.params.id, periodId)) markEntityProposalsStale(db, req.params.id, periodId, req.auth!.email, Date.now());
    }
    const q = req.query.status ?? 'proposed';
    if (q !== 'all' && !['proposed', 'accepted', 'rejected', 'stale'].includes(q)) {
      throw new ApiError(400, 'VALIDATION', `unknown status ${q}`);
    }
    const rows = q === 'all' ? listProposals(db, req.params.id) : listProposals(db, req.params.id, q as ProposalStatus);
    // §3.1a: recall provenance is audit-only this round, never surfaced in the list DTO.
    // Kept in the DB row and in getProposal (used internally) — stripped only here.
    return { proposals: rows.map(({ recallContext: _recallContext, ...rest }): Omit<ProposalRow, 'recallContext'> => rest) };
  });

  app.post<{ Params: { id: string } }>('/triage/proposals/:id/accept', { config: { access: entityAccess(fromProposalParam('id')), signed: { action: 'triage.accept', target: (r) => `proposal:${(r.params as { id: string }).id}` } } }, async (req) => {
    // F5: Number('0x10') === 16, Number(' 12 ') === 12, etc. — only accept plain decimal ids.
    const p = /^\d+$/.test(req.params.id) ? getProposal(db, Number(req.params.id)) : null;
    if (!p) throw proposalNotFound(req.params.id);
    if (p.status !== 'proposed') throw new ApiError(409, 'PROPOSAL_NOT_OPEN', `proposal is ${p.status}`);
    // One transaction: the checks, accept CAS + disposition + signature evidence. If the exception is gone or the
    // disposition is refused, the proposal is marked stale (and no signature is recorded); any other refusal leaves it
    // open, and if the evidence cannot be recorded (nonce consumed concurrently) everything rolls back.
    let refused: Error | null = null;
    const done = db.transaction(() => {
      // B1: same guard as the manual disposition path. A lock alone does not refuse: the lock already expired the month's
      // proposals, and one that landed after it is about something that still has to be decided before the month is anchored.
      assertDecidable(db, p.entityId, p.periodId, deps.auth.now());
      // I3: re-validate against the live projection, same as the manual route.
      const live = collectExceptions(db, p.entityId, p.periodId, cfg.exceptionLowConfidence)
        .find((e) => e.exceptionId === p.exceptionId);
      if (!live) {
        decideProposal(db, p.id, 'stale', req.auth!.email, 'exception no longer current', Date.now());
        refused = new ApiError(409, 'PROPOSAL_STALE', 'exception no longer current — proposal expired');
        return null;
      }
      // CPA F7: live RULES_FAILED means evaluate() still fails (collectExceptions runs it);
      // marking it resolved would hide a rule that still cannot post. Fix the mapping first.
      if (p.action === 'resolved' && live.category === 'RULES_FAILED') {
        throw new ApiError(409, 'STILL_FAILING', 'rule still fails for this event — fix the mapping, the exception will clear itself');
      }
      refuseResolvedInReview(live.category, p.action);
      if (!decideProposal(db, p.id, 'accepted', req.auth!.email, null, Date.now())) {
        throw new ApiError(409, 'PROPOSAL_NOT_OPEN', 'proposal was decided concurrently');
      }
      let applied: ReturnType<typeof applyDisposition>;
      try {
        applied = applyDisposition(db, {
          entityId: p.entityId, category: live.category, eventId: p.eventId,
          to: p.action, reasonCode: p.reasonCode, reasonNote: p.reasonNote,
          decidedBy: req.auth!.email, now: Date.now(),
          source: 'AGENT_PROPOSAL', proposalId: p.id,
        });
      } catch (err) {
        // Any applyDisposition failure — not just ILLEGAL_TRANSITION — must not leave the
        // proposal 'accepted' with no disposition row (that would misrepresent the audit
        // trail as an applied AI-assisted decision). revertAcceptedToStale is a no-op if
        // the row isn't 'accepted'.
        revertAcceptedToStale(db, p.id, Date.now());
        refused = err as Error;
        return null;
      }
      commitActionSignature(db, req);
      return { live, disposition: applied };
    })();
    if (refused !== null || done === null) {
      const err = refused as Error | null;
      if (err !== null && err.message.startsWith('ILLEGAL_TRANSITION')) {
        throw new ApiError(409, 'PROPOSAL_STALE', err.message);
      }
      throw err ?? new Error('triage accept produced no disposition');
    }
    const accepted = getProposal(db, p.id)!;
    fireAndForgetRemember(p.entityId, buildRecordFromLive(p.entityId, done.live, accepted.action, accepted.reasonCode, 'ACCEPTED', null));
    return { disposition: done.disposition, proposal: accepted };
  });

  app.post<{ Params: { id: string }; Body: { note?: string } }>('/triage/proposals/:id/reject', { config: { access: entityAccess(fromProposalParam('id')), signed: { action: 'triage.reject', target: (r) => `proposal:${(r.params as { id: string }).id}` } } }, async (req) => {
    // F5: reject non-decimal ids (e.g. '0x10') before Number() coercion.
    const p = /^\d+$/.test(req.params.id) ? getProposal(db, Number(req.params.id)) : null;
    if (!p) throw proposalNotFound(req.params.id);
    const note = req.body?.note ?? null;
    // F3: a non-string note (e.g. {"note": 123}) has no .length check that can save it —
    // number.length is undefined, undefined>500 is false, so it would reach better-sqlite3's
    // bind and throw a raw 500. Reject the type at the boundary instead.
    if (note !== null && typeof note !== 'string') throw new ApiError(400, 'VALIDATION', 'note must be a string');
    if (note !== null && note.length > 500) throw new ApiError(400, 'VALIDATION', 'note exceeds 500 chars');
    db.transaction(() => {
      assertNotReadOnly(db, p.entityId, p.periodId);
      if (!decideProposal(db, p.id, 'rejected', req.auth!.email, note, Date.now())) {
        throw new ApiError(409, 'PROPOSAL_NOT_OPEN', `proposal is ${getProposal(db, p.id)!.status}`);
      }
      commitActionSignature(db, req);
    })();
    // write-back: reconstruct the live exception for features; fail-open if it's already gone.
    try {
      const live = collectExceptions(db, p.entityId, p.periodId, cfg.exceptionLowConfidence)
        .find((e) => e.exceptionId === p.exceptionId);
      if (live) fireAndForgetRemember(p.entityId, buildRecordFromLive(p.entityId, live, p.action, p.reasonCode, 'REJECTED', note));
    } catch (err) {
      app.log.warn(`triage memory reject write-back skipped: ${(err as Error).message}`);
    }
    return { proposal: getProposal(db, p.id) };
  });

  // 10. POST /entities/:id/snapshot
  app.post<{ Params: { id: string }; Body: { periodId?: string } }>('/entities/:id/snapshot', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const { periodId } = requirePeriod(db, req.params.id, req.body?.periodId);
    // Wrap in mutex (architect I3) so the LOCKED-gate read is consistent with the insert.
    return deps.mutex.run(req.params.id, async () => {
      // PERIOD_NOT_LOCKED must be the FIRST guard (before exceptions/recon gates):
      // an OPEN fresh entity has un-dismissed recon breaks; if the recon gate ran first,
      // the OPEN-period check would get 409 RECON_BREAKS_BLOCKING instead of PERIOD_NOT_LOCKED.
      const lock = getPeriodLock(db, req.params.id, periodId);
      if (lock.status !== 'LOCKED') {
        throw new ApiError(409, 'PERIOD_NOT_LOCKED', 'lock the period before anchoring');
      }
      // Close gate (spec §4): undecided blocking exceptions hard-block the freeze. `deferred`
      // counts as undecided — freezing over it would anchor a break nobody ever signed off.
      const blockers = exceptionDTO(db, req.params.id, periodId, cfg.exceptionLowConfidence)
        .filter((e) => BLOCKING_CATEGORIES.includes(e.category) && blocksClose(e.disposition));
      if (blockers.length > 0) {
        throw new ApiError(409, 'EXCEPTIONS_BLOCKING', `${blockers.length} undecided exception(s) block close: ${blockers.map((b) => b.exceptionId).join(', ')}`);
      }
      const reconBlockers = openMaterialReconBlockers(db, req.params.id, periodId);
      if (reconBlockers.length > 0) {
        throw new ApiError(409, 'RECON_BREAKS_BLOCKING',
          `${reconBlockers.length} undecided material break(s) block close: ${reconBlockers.map((b) => encodeReconBreakId(b.wallet, b.coinType)).join(', ')}`);
      }
      // Registry gate (call site 3): orthogonal to the recon gate above. A break can be dismissed
      // (clearing the recon gate) yet still carry an unknown scale — freezing over it would anchor
      // an amount we cannot interpret. Placed AFTER the recon check so a decided break still trips
      // here on its registry status alone.
      const registryBlockers = unregisteredAssetBlockers(db, req.params.id, periodId);
      if (registryBlockers.length > 0) {
        throw new ApiError(409, 'UNREGISTERED_ASSETS_BLOCKING',
          `${registryBlockers.length} asset(s) have no registered decimals: ${registryBlockers.map((b) => b.coinType).join(', ')}`);
      }
      const jes: JournalEntry[] = listJournal(db, req.params.id, periodId).map((r) => JSON.parse(r.jeJson) as JournalEntry);
      const outputs = jes.map((je) => ({
        decision: 'POSTABLE' as const,
        assessment: { eventType: 'DIGITAL_ASSET_RECEIPT' as const, accountingClass: '', measurementModel: '' },
        measurements: [], lotMovements: [], journalEntries: [je], disclosureFacts: [], exceptions: [],
        explanation: { ruleIds: [], policyVersions: ['demo-ps-1', 'demo-rule-1'], priceRefs: [], fxRefs: [] },
      }));
      // buildMerkle throws a plain Error on an empty JE set (not a SnapshotError), which
      // would surface as a raw 500 instead of the existing EMPTY_SNAPSHOT contract that
      // buildSnapshot enforces further down. Preserve that fail-loud-but-mapped behavior
      // by checking before computing the candidate root.
      if (jes.length === 0) {
        throw new SnapshotError('EMPTY_SNAPSHOT', 'no POSTABLE journal entries to snapshot');
      }
      // Candidate root (no freeze) to decide idempotent vs restate. buildMerkle uses the
      // same JE_LEAF_BCS_V1 codec buildSnapshot folds in — merkleRoot is the content invariant
      // (manifestHash folds in createdAtLogical and is NOT a content invariant).
      const { manifest: candidate } = buildMerkle(jes);
      const prev = getLatestSnapshot(db, req.params.id, periodId);
      if (prev && prev.merkleRoot === candidate.merkleRoot) {
        // Fail loud: an already ANCHORED row must NOT be returned as a freshly-freezable
        // snapshot — the UI would offer Anchor and prepare would then 409. A PENDING_REVIEW row
        // (1b: its anchor proposal awaits approval) is the same content, returned as it stands.
        if (prev.status !== 'FROZEN' && prev.status !== 'PENDING_REVIEW') {
          throw new ApiError(409, 'ALREADY_ANCHORED', `snapshot ${prev.id} is ${prev.status}; the period is already anchored`);
        }
        return {
          snapshot: {
            id: prev.id, periodId, manifestHash: prev.manifestHash, merkleRoot: prev.merkleRoot,
            leafCount: prev.leafCount, supersedesSeq: prev.supersedesSeq ?? 0, seq: prev.seq, status: prev.status,
          },
        };
      }

      const restate = prev != null; // prev exists AND root differs (same-root handled above)
      // On restate, snapshot the reopen provenance onto the new version (reopen is a
      // single-row overwrite in period_lock, so only the frozen copy answers "why v2").
      // Reuse the `lock` row already read for the LOCKED gate above — it carries every
      // provenance field and cannot have changed within this mutex-held request.
      let provenance;
      if (restate) {
        provenance = {
          reasonCode: lock.reasonCode, reason: lock.restatementReason,
          affectedAmountEstimate: lock.affectedAmountEstimate,
          requestedBy: lock.requestedBy, approvedBy: lock.approvedBy,
          separation: lock.reopenSeparation, requestId: lock.reopenRequestId,
        };
      }
      const repo = new SqliteSnapshotRepo(db, provenance);
      const { auditSnapshot } = buildSnapshot(
        outputs,
        { entityId: req.params.id, periodId, createdAtLogical: Date.now() },
        repo,
        restate ? { restate: true } : undefined,
      );
      return {
        snapshot: {
          id: `snap-${req.params.id}-${periodId}-${auditSnapshot.seq}`, periodId,
          manifestHash: auditSnapshot.manifestHash, merkleRoot: auditSnapshot.merkleRoot,
          leafCount: auditSnapshot.leafCount, supersedesSeq: auditSnapshot.supersedesSeq ?? 0,
          seq: auditSnapshot.seq, status: 'FROZEN',
        },
      };
    });
  });

  // Reconciliation Workspace (Phase 1 A-3)
  app.get<{ Params: { id: string }; Querystring: { periodId?: string } }>('/entities/:id/reconciliation', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const { periodId } = requirePeriod(db, req.params.id, req.query.periodId);
    return reconDTO(db, req.params.id, periodId, cfg.reconLiveWallet);
  });

  app.post<{ Params: { id: string; breakId: string }; Body: { state?: string; reasonCode?: string; reasonNote?: string; periodId?: string } }>('/entities/:id/recon-breaks/:breakId/disposition', { config: { access: entityAccess(fromParam('id')), signed: { action: 'recon.dispose', target: (r) => `recon:${(r.params as { breakId: string }).breakId}` } } }, async (req) => {
    const decoded = decodeURIComponent(req.params.breakId);
    let wallet: string, coinType: string;
    try {
      ({ wallet, coinType } = decodeReconBreakId(decoded));
    } catch (err) {
      if (err instanceof ReconBreakIdError) throw new ApiError(400, 'VALIDATION', err.message);
      throw err;
    }
    const b = req.body ?? {};
    if (!b.state || !b.reasonCode) throw new ApiError(400, 'VALIDATION', 'state and reasonCode are required');
    const VALID_STATES: string[] = ['open', 'resolved', 'dismissed', 'deferred'];
    if (!VALID_STATES.includes(b.state)) throw new ApiError(400, 'VALIDATION', `unknown state ${b.state}; must be one of ${VALID_STATES.join(', ')}`);
    if (!RECON_REASON_CODES.includes(b.reasonCode as ReconReasonCode)) throw new ApiError(400, 'VALIDATION', `unknown reasonCode ${b.reasonCode}`);
    const reasonNote = optStr(b.reasonNote, 'reasonNote') ?? null;
    if (b.reasonCode === 'OTHER' && !reasonNote) throw new ApiError(400, 'VALIDATION', 'reasonNote required when reasonCode is OTHER');
    const entityId = req.params.id;
    const { periodId } = requirePeriod(db, entityId, optStr(b.periodId, 'periodId'));
    try {
      const row = db.transaction(() => {
        if (!collectBreaks(db, entityId, periodId).find((x) => x.wallet === wallet && x.coinType === coinType)) {
          throw new ApiError(404, 'RECON_BREAK_NOT_FOUND', `no current break ${decoded}`);
        }
        assertDecidable(db, entityId, periodId, deps.auth.now());
        const applied = applyReconDisposition(db, {
          entityId, periodId, wallet, coinType,
          to: b.state as DispositionState, reasonCode: b.reasonCode as ReconReasonCode,
          reasonNote, decidedBy: req.auth!.email, now: Date.now(),
        });
        commitActionSignature(db, req);
        return applied;
      })();
      return { disposition: row };
    } catch (err) {
      if ((err as Error).message.startsWith('ILLEGAL_TRANSITION')) throw new ApiError(409, 'ILLEGAL_TRANSITION', (err as Error).message);
      throw err;
    }
  });

  // 13. GET /entities/:id/anchors
  app.get<{ Params: { id: string }; Querystring: { idempotencyKey?: string } }>('/entities/:id/anchors', { config: { access: entityAccess(fromParam('id')) } }, async (req) => {
    requireEntity(db, req.params.id);
    const anchors = listAnchors(db, req.params.id).map((r) => {
      const snap = getSnapshot(db, r.snapshotId);
      const latestSeq = snap ? getLatestSnapshotSeq(db, req.params.id, snap.periodId) : 0;
      return {
        ...toAnchorDTO(r, cfg.anchorOriginalPackageId),
        merkleRoot: snap?.merkleRoot ?? null,
        periodId: snap?.periodId ?? '',
        leafCount: snap?.leafCount ?? 0,
        superseded: snap != null && snap.seq < latestSeq,
      };
      // Seqs restart on the 1b chain: legacy rows (old chain) come first, so the last row is the latest anchor.
    }).sort((a, b) => Number(b.legacy) - Number(a.legacy));
    let proof = null;
    const key = req.query.idempotencyKey;
    if (key) {
      const all = listJournal(db, req.params.id);
      const target = all.find((r) => r.idempotencyKey === key);
      if (target && target.periodId) {
        const jes = listJournal(db, req.params.id, target.periodId).map((r) => JSON.parse(r.jeJson) as JournalEntry);
        const p = inclusionProof(jes, key);
        const { manifest } = buildMerkle(jes);
        proof = { idempotencyKey: key, leafIndex: p.leafIndex, siblings: p.siblings, merkleRoot: manifest.merkleRoot };
      }
    }
    return { anchors, inclusionProof: proof };
  });
}
