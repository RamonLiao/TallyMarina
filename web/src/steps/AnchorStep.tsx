import { useEffect, useState } from 'react';
import { useEntities, useSnapshot, usePrepareAnchor, useConfirmAnchor, useAnchors, useJournal } from '../api/hooks';
import { useEntityCtx } from '../app/EntityContext';
import { useWallet } from '../wallet/useWallet';
import { ExternalWalletPicker } from '../wallet/ExternalWalletPicker';
import { HashChain } from '../components/data/HashChain';
import { Celebration } from '../components/chrome/Celebration';
import { Mascot } from '../components/chrome/Mascot';
import type { AnchorDTO, AnchorStaleness } from '../api/types';

const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function AnchorStep({ anchorStaleness }: { anchorStaleness?: AnchorStaleness | null } = {}) {
  const { data: entities } = useEntities();
  const { entity, setEntity, periodId } = useEntityCtx();
  useEffect(() => { if (!entity && entities?.[0]) setEntity(entities[0]); }, [entity, entities, setEntity]);

  const wallet = useWallet();
  const snap = useSnapshot(entity?.id ?? '');
  const prepare = usePrepareAnchor(entity?.id ?? '');
  const confirm = useConfirmAnchor(entity?.id ?? '');
  const { data: journal } = useJournal(entity?.id);
  const firstIdempotencyKey = journal?.[0]?.idempotencyKey;
  const { data: anchorData } = useAnchors(entity?.id, firstIdempotencyKey);

  // Soft-force restatement copy (§W-F2): once anchorStaleness.stale, the Freeze CTA
  // names the concrete NEXT version (latestSnapshotSeq + 1) so the user knows exactly
  // which snapshot they're about to produce. This never blocks — it's a label only.
  const freezeLabel = anchorStaleness?.stale
    ? `Freeze restatement (v${anchorStaleness.latestSnapshotSeq + 1})`
    : 'Freeze snapshot';

  const [snapshotId, setSnapshotId] = useState<string | null>(null);
  const [signing, setSigning] = useState(false);
  const [confirmed, setConfirmed] = useState<AnchorDTO | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // A company created in the app has no on-chain anchor chain yet; anchoring needs both objects.
  const noChain = entity !== null && (entity.chainObjectId === null || entity.capObjectId === null);

  async function anchorNow() {
    if (!entity || noChain || !snapshotId || !wallet.address) return;
    setErr(null); setSigning(true);
    try {
      const prep = await prepare.mutateAsync({ snapshotId, walletAddress: wallet.address });
      const { digest } = await wallet.signAndExecute(prep.txKind); // wallet resolves gas+versions (§5)
      const anchor = await confirm.mutateAsync({ snapshotId, digest, expectedSeq: prep.expectedSeq });
      setConfirmed(anchor);
    } catch (e) {
      setErr((e as Error).message); // wallet rejection / chain mismatch — never writes ANCHORED
    } finally {
      setSigning(false);
    }
  }

  if (confirmed) {
    // Render `confirmed` immediately; once useAnchors refetches it also appears in
    // anchorData.anchors (same id) — merge by id (confirmed wins) to avoid a duplicate
    // React key while never showing a staler copy than what we just confirmed.
    const fetched = anchorData?.anchors ?? [];
    const anchors = fetched.some((a) => a.id === confirmed.id)
      ? fetched.map((a) => (a.id === confirmed.id ? confirmed : a))
      : [...fetched, confirmed];
    return (
      <div style={{ display: 'grid', gap: 'var(--s-6)' }}>
        <Celebration digest={confirmed.digest} explorerUrl={confirmed.explorerUrl} />
        <HashChain anchors={anchors} inclusionProof={anchorData?.inclusionProof ?? null} />
      </div>
    );
  }

  return (
    <div style={{ display: 'grid', gap: 'var(--s-6)' }}>
      <div className="card" style={{ padding: 'var(--s-6)' }}>
        <h2 style={{ marginTop: 0 }}>Snapshot & Anchor</h2>
        {noChain && (
          <p className="font-body" role="status" style={{ color: 'var(--warn)' }}>Anchoring is not available for this company yet.</p>
        )}

        {!snapshotId && (
          <button
            className="btn-primary"
            disabled={snap.isPending}
            onClick={() => snap.mutate(periodId, { onSuccess: (s) => setSnapshotId(s.id) })}
          >
            {snap.isPending ? 'Freezing…' : freezeLabel}
          </button>
        )}

        {snap.isSuccess && snapshotId && (
          <div style={{ display: 'grid', gap: 'var(--s-3)', marginTop: 'var(--s-3)' }}>
            <p className="mono" style={{ fontSize: 'var(--text-base)' }}>
              merkleRoot {snap.data.merkleRoot.slice(0, 14)}… · {snap.data.leafCount} leaves · FROZEN
            </p>
            {!noChain && !wallet.external && (
              <>
                <p className="font-body" style={{ color: 'var(--warn)', margin: 0 }}>
                  Anchoring is signed by the wallet that holds this company's anchor capability. Connect that wallet to anchor.
                </p>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--s-2)' }}>
                  <ExternalWalletPicker label="Connect external wallet" />
                </div>
                <p className="font-body st-note">Approvals are then signed with that wallet too — link it under Settings → Signing credentials.</p>
              </>
            )}
            {!noChain && wallet.external && wallet.address && (
              <p className="font-body" style={{ margin: 0 }}>
                Anchoring with {wallet.walletName ?? 'external wallet'} ({shortAddress(wallet.address)}).
              </p>
            )}
            <button className="btn-primary" disabled={noChain || !wallet.address || signing} onClick={anchorNow}>
              {signing ? 'Awaiting signature…' : 'Anchor on-chain'}
            </button>
            {signing && (
              <div className="austere" style={{ padding: 'var(--s-4)', display: 'flex', alignItems: 'center', gap: 'var(--s-3)' }}>
                <Mascot pose="thinking" size={32} />
                <span className="mono" style={{ color: 'var(--austere-mono)' }}>Awaiting wallet signature…</span>
              </div>
            )}
            {err && <p className="mono" style={{ color: 'var(--debit)', fontSize: 'var(--text-sm)' }}>{err}</p>}
          </div>
        )}
      </div>

      <HashChain anchors={anchorData?.anchors ?? []} inclusionProof={anchorData?.inclusionProof ?? null} />
    </div>
  );
}
