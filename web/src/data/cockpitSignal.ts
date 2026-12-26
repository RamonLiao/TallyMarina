import { ApiClientError } from '../api/client';

// The close cockpit is read by its own hook (not the query cache). A chain action (submit, approve that anchors,
// withdraw, ...) changes what it shows, wherever the action was taken, so completion is announced here and the
// cockpit hook re-reads.
type Listener = (entityId: string) => void;
const listeners = new Set<Listener>();

export function onChainActionDone(l: Listener): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

export function notifyChainActionDone(entityId: string): void {
  for (const l of [...listeners]) l(entityId);
}

// What a write is told when the month on screen is no longer what the server holds (another tab locked it, the
// settings dropped it). The month list and the cockpit are then read again; the caller shows the server's message.
const MONTH_REFUSALS = new Set(['PERIOD_NOT_ACTIVE', 'PERIOD_LOCKED', 'PERIOD_NOT_FOUND']);

export function refreshOnMonthRefusal(e: unknown, entityId: string): void {
  if (e instanceof ApiClientError && MONTH_REFUSALS.has(e.code)) notifyChainActionDone(entityId);
}
