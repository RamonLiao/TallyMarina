// On-chain signer list: reading the chain view and acting on it. An action is prepare (the server builds and
// sponsors the transaction) -> the user's wallet signs those exact bytes -> execute. The client never builds
// transaction content and never retries an execute with a different digest or signature.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from './endpoints';
import { ApiClientError, isUserRejection } from './client';
import { qk } from './hooks';
import type { ChainTxResultDTO, ChainViewDTO, ClientIntent } from './types';
import { SigningUnavailableError, useSigningCredential } from '../signing/SigningCredentialContext';
import { notifyChainActionDone } from '../data/cockpitSignal';

const REFRESH_MS = 60_000;

/** The company's chain view; refetched every minute while the page is visible (no ticking timer: relative times follow it). */
export function useChainView(entityId: string) {
  return useQuery<ChainViewDTO>({
    queryKey: qk.chain(entityId),
    queryFn: () => api.getChainView(entityId),
    enabled: !!entityId,
    retry: false,
    refetchInterval: () => (typeof document === 'undefined' || document.visibilityState === 'visible' ? REFRESH_MS : false),
  });
}

// ---- Error copy ----

const GENERIC = 'Something went wrong. Try again.';
const NO_SIGNER_TEXT = 'The credential used for signing cannot sign right now. Restore it and try again.';
const MESSAGES: Record<string, string> = {
  NOT_A_SIGNER: "The credential used for signing is not on this company's signer list.",
  CREDENTIAL_NOT_OWNED: 'That signing credential is no longer linked to your account. Choose another under Signing credentials.',
  SPONSOR_UNAVAILABLE: 'On-chain actions are unavailable right now. Nothing changed. Try again in a few minutes.',
  RATE_LIMITED: 'Too many on-chain actions in the last hour. Try again later.',
  CHAIN_NOT_PROVISIONED: 'This company has not enabled on-chain anchoring yet.',
  ANCHOR_SUPERSEDED: 'A newer snapshot of this period has been frozen. Submit that one instead.',
  UNKNOWN_CHAIN_TX: 'That submission is no longer known. Start the action again.',
  CHAIN_UNREACHABLE: 'Could not read the chain. If you just signed, check again in a moment.',
  // The snapshot is no longer in the state the action expects (e.g. still pending a proposal that has gone stale).
  ILLEGAL_TRANSITION: 'This changed while you were working on it. The latest state is shown.',
};
/** Codes whose server message is the explanation (it carries the reason): shown as it is, never parsed. */
const SERVER_TEXT = new Set(['INTENT_STATE_MISMATCH', 'CHAIN_TX_ABORTED']);

/** An action that failed, with a message that can be shown as it is; `code` keeps what happened for callers that react to it. */
export class ChainActionError extends Error {
  readonly code: string;
  constructor(code: string, message: string, cause?: unknown) {
    super(message);
    this.name = 'ChainActionError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

/** The codes the chain routes answer with, as UI copy. Anything unknown gets the generic line. */
export function describeChainError(e: unknown): string {
  if (e instanceof ChainActionError) return e.message;
  if (e instanceof ApiClientError) {
    if (SERVER_TEXT.has(e.code) && e.message) return e.message;
    if (Object.hasOwn(MESSAGES, e.code)) return MESSAGES[e.code]!;
  }
  return GENERIC;
}

function asChainError(e: unknown): ChainActionError {
  if (e instanceof ChainActionError) return e;
  return new ChainActionError(e instanceof ApiClientError ? e.code : 'UNKNOWN', describeChainError(e), e);
}

// ---- Acting ----

export type ChainPhase = 'idle' | 'signing' | 'submitting';

export function useChainAction(entityId: string): {
  run(intent: ClientIntent): Promise<ChainTxResultDTO>;
  pending: boolean;
  /** 'signing' covers the server's prepare and the wallet; 'submitting' is the wait for execute. */
  phase: ChainPhase;
  error: Error | null;
} {
  const qc = useQueryClient();
  const signing = useSigningCredential();
  const latest = useRef(signing);
  latest.current = signing;
  const inFlight = useRef(false); // set synchronously: a second run while one is open must never start a second prepare
  const [phase, setPhase] = useState<ChainPhase>('idle');
  const [error, setError] = useState<Error | null>(null);

  const run = useCallback(async (intent: ClientIntent): Promise<ChainTxResultDTO> => {
    if (inFlight.current) throw new ChainActionError('BUSY', 'Another on-chain action is still running. Wait for it to finish.');
    inFlight.current = true;
    setError(null);
    setPhase('signing');
    try {
      const { credential, status } = latest.current;
      if (!credential || status !== 'ready') throw new ChainActionError('NO_SIGNER', NO_SIGNER_TEXT);
      // This run is bound to this address (the one the confirm box named): it is the sender of the prepared bytes and
      // the only account asked to sign them, whatever the selection becomes meanwhile.
      const sender = credential.address;
      const prepared = await api.prepareChainTx(entityId, { sender, intent });
      let signature: string;
      try {
        ({ signature } = await latest.current.signSponsoredBytes(prepared.bytes, sender));
        if (typeof signature !== 'string' || signature === '') throw new TypeError('the wallet returned no signature');
      } catch (cause) {
        if (cause instanceof SigningUnavailableError) {
          throw new ChainActionError(cause.code, cause.code === 'NO_SIGNER' ? NO_SIGNER_TEXT : MESSAGES[cause.code]!, cause);
        }
        throw isUserRejection(cause)
          ? new ChainActionError('SIGNING_CANCELLED', 'Signing was cancelled. Nothing was submitted.', cause)
          : new ChainActionError('SIGNING_FAILED', GENERIC, cause);
      }
      setPhase('submitting');
      return await api.executeChainTx(entityId, { digest: prepared.digest, signature });
    } catch (e) {
      const err = asChainError(e);
      setError(err);
      if (err.code === 'CREDENTIAL_NOT_OWNED') void qc.invalidateQueries({ queryKey: qk.me() });
      throw err;
    } finally {
      // Whatever happened (done, still processing, refused, cancelled), what the screen shows must be re-read.
      await Promise.all([
        qc.invalidateQueries({ queryKey: qk.chain(entityId) }),
        qc.invalidateQueries({ queryKey: ['anchors', entityId] }),
        qc.invalidateQueries({ queryKey: qk.snapshots(entityId) }),
      ]);
      notifyChainActionDone(entityId); // the close cockpit reads its own data: tell it
      inFlight.current = false;
      setPhase('idle');
    }
  }, [entityId, qc]);

  return { run, pending: phase !== 'idle', phase, error };
}

// ---- A submission the chain has not confirmed yet (HTTP 202) ----

/** After a 202 the chain buttons stay held until a view shows a change, or this long. Submitting twice can create two proposals. */
export const SUBMITTED_HOLD_MS = 60_000;

export type SubmittedState = 'none' | 'waiting' | 'late';

export function useSubmittedHold(entityId: string): { state: SubmittedState; mark(): void; clear(): void } {
  const qc = useQueryClient();
  const { data } = useChainView(entityId);
  const [marked, setMarked] = useState<{ view: string } | null>(null);
  const [late, setLate] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const view = data === undefined ? '' : JSON.stringify(data);

  const clear = useCallback(() => { clearTimeout(timer.current); setMarked(null); setLate(false); }, []);
  const mark = useCallback(() => {
    clearTimeout(timer.current);
    // The cache, not render state: the action just refreshed it and the render that shows it may not have happened yet.
    const now = qc.getQueryData<ChainViewDTO>(qk.chain(entityId));
    setMarked({ view: now === undefined ? '' : JSON.stringify(now) });
    setLate(false);
    timer.current = setTimeout(() => setLate(true), SUBMITTED_HOLD_MS);
  }, [qc, entityId]);

  useEffect(() => { if (marked && view !== marked.view) clear(); }, [view, marked, clear]);
  useEffect(() => () => clearTimeout(timer.current), []);

  return { state: marked === null ? 'none' : late ? 'late' : 'waiting', mark, clear };
}
