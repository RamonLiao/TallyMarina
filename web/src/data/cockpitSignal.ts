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
