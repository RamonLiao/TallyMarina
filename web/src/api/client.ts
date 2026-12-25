/// <reference types="vite/client" />
import type { ApiError } from './types';

export const API_BASE: string =
  (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? 'http://localhost:8787';

export class ApiClientError extends Error {
  code: string;
  status: number;
  /** The request field the server says it refused, when it names one. */
  field: string | undefined;
  constructor(code: string, message: string, status: number, field?: string) {
    super(message);
    this.name = 'ApiClientError';
    this.code = code;
    this.status = status;
    this.field = field;
  }
}

function isEnvelope(x: unknown): x is ApiError {
  return (
    typeof x === 'object' && x !== null && 'error' in x &&
    typeof (x as ApiError).error?.code === 'string'
  );
}

let onUnauthenticated: (() => void) | null = null;

/** Registered by AuthProvider: called when any response says the session is gone. */
export function setUnauthenticatedHandler(fn: (() => void) | null): void {
  onUnauthenticated = fn;
}

export async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  return (await fetchJsonWithStatus<T>(path, init)).body;
}

/** Same as fetchJson, but also returns the HTTP status (for callers that tell 200 from 201). */
export async function fetchJsonWithStatus<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    // After the spread so a caller cannot drop the session cookie.
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });

  let body: unknown = null;
  const text = await res.text();
  if (text) {
    try { body = JSON.parse(text); } catch { body = null; }
  }

  if (!res.ok) {
    if (res.status === 401 && isEnvelope(body) && body.error.code === 'UNAUTHENTICATED') {
      onUnauthenticated?.();
    }
    if (isEnvelope(body)) {
      const { field } = body.error;
      throw new ApiClientError(body.error.code, body.error.message, res.status, typeof field === 'string' ? field : undefined);
    }
    throw new ApiClientError('HTTP_ERROR', `HTTP ${res.status}`, res.status);
  }
  return { status: res.status, body: body as T };
}

// @wallet-standard/errors WALLET_STANDARD_ERROR__USER__REQUEST_REJECTED
const WALLET_STANDARD_USER_REJECTED = 4001000;

/** dApp Kit does not export its error classes, so match the class name and, for minified bundles, its fixed messages. */
function isNoWalletError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const ctor = e.constructor?.name;
  if (ctor === 'WalletNotConnectedError' || ctor === 'WalletAccountNotFoundError') return true;
  return /^No wallet is connected\.$/.test(e.message) ||
    /^No account with address \S+ (?:is connected to|is authorized for) /.test(e.message);
}

export function isUserRejection(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const ctx = (e as { context?: { __code?: unknown } }).context;
  if (e.name === 'WalletStandardError' && ctx?.__code === WALLET_STANDARD_USER_REJECTED) return true;
  return /reject|denied|cancel/i.test(e.message);
}

/** Precedence: no wallet -> NO_SIGNER; user rejection -> SIGNING_CANCELLED; anything else -> SIGNING_FAILED (cause kept). */
function classifySignerFailure(cause: unknown): ApiClientError {
  if (isNoWalletError(cause)) {
    return new ApiClientError('NO_SIGNER', 'Sign in again with Google to approve this action.', 0);
  }
  if (isUserRejection(cause)) {
    return new ApiClientError('SIGNING_CANCELLED', 'Signing was cancelled.', 0);
  }
  const err = new ApiClientError('SIGNING_FAILED', 'Signing failed. Sign in again with Google and retry.', 0);
  err.cause = cause;
  return err;
}

export type ActionSigner = (statement: string) => Promise<{ signature: string; address: string }>;

let actionSigner: ActionSigner | null = null;

/** Registered by ActionSignerBridge while a wallet account is connected; null otherwise. */
export function setActionSigner(fn: ActionSigner | null): void {
  actionSigner = fn;
}

/**
 * Two-phase signed approval: prepare (server answers with a statement, executes nothing) -> sign the
 * statement -> resend the SAME request with the signature headers. The body string is taken once from
 * `init.body` and reused verbatim for both requests. No retry and no silent re-sign: any failure is thrown.
 */
export async function signedFetchJson<T>(path: string, init: RequestInit): Promise<T> {
  if (init.body !== undefined && init.body !== null && typeof init.body !== 'string') {
    throw new ApiClientError('BODY_NOT_STRING', 'Signed requests need a pre-serialised string body', 0);
  }
  const prepared = await fetchJson<{ nonce?: unknown; statement?: unknown }>(path, {
    ...init,
    headers: { ...(init.headers ?? {}), 'x-action-prepare': '1' },
  });
  if (typeof prepared?.nonce !== 'string' || typeof prepared?.statement !== 'string') {
    throw new ApiClientError('PREPARE_INVALID', 'The server returned an invalid approval challenge', 0);
  }
  const signer = actionSigner;
  if (!signer) throw new ApiClientError('NO_SIGNER', 'Sign in again with Google to approve this action.', 0);
  let signed: { signature: string; address: string };
  try {
    signed = await signer(prepared.statement);
    // A wallet answering with anything but two non-empty strings must not reach the headers as "undefined".
    if (typeof signed?.signature !== 'string' || signed.signature === '' || typeof signed.address !== 'string' || signed.address === '') {
      throw new TypeError('The signer returned no usable signature');
    }
  } catch (cause) {
    throw classifySignerFailure(cause);
  }
  return fetchJson<T>(path, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      'x-action-nonce': prepared.nonce,
      'x-action-signature': signed.signature,
      'x-action-address': signed.address,
    },
  });
}

const APPROVAL_MESSAGES: Record<string, string> = {
  NO_SIGNER: 'Sign in again with Google to approve this action.',
  CREDENTIAL_NOT_BOUND: 'This wallet is not linked to your account as a signing credential.',
  ACTION_CHALLENGE_MISMATCH: 'This approval request changed or expired. Try again.',
  ACTION_NONCE_USED: 'This approval was already submitted.',
  INVALID_SIGNATURE: 'The signature could not be verified. Sign in again with Google and retry.',
  SIGNATURE_VERIFY_UNAVAILABLE: 'Signature verification is temporarily unavailable. Try again shortly.',
  SIGNING_CANCELLED: 'Signing was cancelled.',
  SIGNING_FAILED: 'Signing failed. Sign in again with Google and retry.',
  REOPEN_NEEDS_OTHER_MEMBER: 'Another member has to approve this request.',
  REOPEN_REQUEST_CLOSED: 'This request was already decided.',
  REOPEN_REQUEST_EXISTS: 'A reopen request for this period is already open.',
};

/** The one place approval failures are turned into UI copy. */
export function describeApprovalError(e: unknown): string {
  if (e instanceof ApiClientError && Object.hasOwn(APPROVAL_MESSAGES, e.code)) return APPROVAL_MESSAGES[e.code]!;
  return (e instanceof Error && e.message) || 'The approval failed. Try again.';
}
