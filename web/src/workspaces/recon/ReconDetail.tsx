// web/src/workspaces/recon/ReconDetail.tsx
import { useState } from 'react';
import type { ReconRowDTO } from '../../api/types';
import { fmtMinor } from './ReconTable';
import { AddressText } from '../../components/ui/AddressText';
import { CoinText } from '../../components/ui/CoinText';
import { computeBreak, RECON_REASON_CODES, encodeReconBreakId, type ReconReasonCode } from '../../lib/reconBreak';
import { useChainBalance } from '../../data/useChainBalance';
import { describeApprovalError } from '../../api/client';
import { disposeReconBreak } from '../../api/endpoints';
import { refreshOnMonthRefusal } from '../../data/cockpitSignal';

export function ReconDetail({
  entityId,
  periodId,
  closedReason,
  row,
  realWallet,
  anchored,
  onDisposed,
  clientMovements = {},
}: {
  entityId: string;
  periodId: string;
  /** Why nothing here can be decided yet (a month after the active one). */
  closedReason?: string;
  row: ReconRowDTO;
  realWallet: string | null;
  anchored: boolean;
  onDisposed: () => void;
  clientMovements?: Record<string, bigint>;
}) {
  const key = `${row.wallet}|${row.coinType}`;
  const clientMovement = clientMovements[key] ?? 0n;
  const clientComputed = BigInt(row.openingMinor) + clientMovement;
  const dtoMovement = BigInt(row.movementMinor);
  const hasDrift = clientMovement !== dtoMovement;

  const b = computeBreak(clientComputed.toString(), row.statementMinor, row.thresholdMinor);
  const clientBreak = clientComputed - BigInt(row.statementMinor);
  const chain = useChainBalance(row.coinType === '0x2::sui::SUI' ? realWallet : null, row.coinType);
  const [reasonCode, setReasonCode] = useState<ReconReasonCode>('error');
  const [reasonNote, setReasonNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  async function dispose(state: 'resolved' | 'dismissed' | 'deferred') {
    setBusy(true); setErr(undefined);
    try {
      await disposeReconBreak(entityId, encodeReconBreakId(row.wallet, row.coinType), {
        state, reasonCode, reasonNote: reasonNote || null, periodId,
      });
      onDisposed();
    } catch (e) { refreshOnMonthRefusal(e, entityId); setErr(describeApprovalError(e)); }
    finally { setBusy(false); }
  }

  // Unregistered assets have no scale: show raw minor units rather than call fmtMinor (which now
  // refuses a null scale). The red "Unregistered asset" block below explains the missing scale.
  const d = (m: string) => (row.decimals === null ? m : fmtMinor(m, row.decimals));
  const dBig = (v: bigint) => d(v.toString());
  // Without a statement there is no balance to differ from: the server's '0' is a placeholder.
  const noStatement = row.statement === 'NONE';
  return (
    <section className="recon-detail">
      {anchored && <div className="recon-anchored-ribbon">Period anchored — reconciliation read-only ⚓</div>}
      {hasDrift && (
        <div className="drift-warn drift-warn--banner" role="alert" aria-label="evidence drift">
          ⚠ evidence drift — browser recomputed {clientMovement.toString()} ≠ backend {row.movementMinor}
        </div>
      )}
      <h3><CoinText coinType={row.coinType} /> · <AddressText address={row.wallet} label="wallet" /></h3>
      <table className="recon-eq td--mono">
        <tbody>
          <tr><td>Opening balance (book)</td><td>{d(row.openingMinor)}<sup>B</sup></td></tr>
          <tr>
            <td>+ Movements (Σ {row.control.legs} legs)</td>
            <td>
              {dBig(clientMovement)}
              {hasDrift && (
                <span className="drift-warn" aria-label="evidence drift">
                  {' '}⚠ browser≠backend
                </span>
              )}
            </td>
          </tr>
          <tr className="recon-eq-rule"><td>= Computed ending (book)</td><td>{dBig(clientComputed)}<sup>B</sup></td></tr>
          <tr><td>Statement ending (mock)</td><td>{noStatement ? 'No statement' : <>{d(row.statementMinor)}<sup>M</sup></>}</td></tr>
          <tr className="recon-eq-rule"><td>Break (computed − statement)</td><td>{noStatement ? '—' : <>{dBig(clientBreak)} {row.material ? '⛔' : b.direction === 'balanced' ? '✓' : '⚠'}</>}</td></tr>
          {!noStatement && <tr><td colSpan={2} className="recon-eq-note">threshold ±{d(row.thresholdMinor)} · {row.material ? '|break| ≥ threshold → blocking' : 'within tolerance'}</td></tr>}
          <tr><td colSpan={2} className="recon-eq-note">control: Σdebit {d(row.control.debitMinor)} · Σcredit {d(row.control.creditMinor)} · leg count: {row.control.legs}</td></tr>
          <tr>
            <td>Chain ending (live)</td>
            <td>
              {chain.state === 'live'
                ? <span className="prov--live">{d(chain.balanceMinor ?? '0')}<sup>L</sup></span>
                : chain.state === 'unavailable'
                  ? <span className="prov--unavail">unavailable ↻</span>
                  : 'n/a'}
            </td>
          </tr>
        </tbody>
      </table>

      {!anchored && row.unregisteredAsset && (
        <div className="light--red recon-unregistered">
          <span className="mono">⛔ Unregistered asset</span>
          <p>This asset has no registered decimals, so its amounts have no known scale.
             It blocks close and cannot be dispositioned.</p>
          <a href="#/onboarding">Register asset →</a>
        </div>
      )}
      {!anchored && row.material && !row.unregisteredAsset && closedReason && <p className="month-reason">{closedReason}</p>}
      {!anchored && row.material && !row.unregisteredAsset && !closedReason && (
        <div className="recon-disp">
          <label>Classification:&nbsp;
            <select value={reasonCode} onChange={(e) => setReasonCode(e.target.value as ReconReasonCode)}>
              {RECON_REASON_CODES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          {reasonCode === 'OTHER' && (
            <input placeholder="note (required)" value={reasonNote} onChange={(e) => setReasonNote(e.target.value)} />
          )}
          <div className="recon-disp-actions">
            <button className="btn-primary" disabled={busy || (reasonCode === 'OTHER' && !reasonNote)} onClick={() => dispose('resolved')}>Resolve</button>
            <button disabled={busy} onClick={() => dispose('deferred')}>Defer</button>
            <button disabled={busy || (reasonCode === 'OTHER' && !reasonNote)} onClick={() => dispose('dismissed')}>Dismiss</button>
          </div>
          {err && <p className="recon-err" role="alert">{err}</p>}
        </div>
      )}
    </section>
  );
}
