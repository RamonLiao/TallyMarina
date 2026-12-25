// DATA ZONE — ASU 2023-08 roll-forward evidence view. Mascot-free (§8.4). Two identities are
// evidence, not decoration: ① per-coin GL tie (this coin's lot-side closing FV == its DigitalAssets
// GL closing — a real cross-store control, dual-review external round) and ② TB tie (Σ per-coin
// closing FV == Σ DigitalAssets GL). The six roll-forward columns are the ASU presentation, not the
// control. Both identities render as explicit PASS/FAIL rows — never colour-only (spec §15 rule:
// status must carry a non-colour cue too).
import { Table, type Column } from '../../components/ui/Table';
import { CoinText } from '../../components/ui/CoinText';
import type { RollForwardResponseDTO, RollForwardRowDTO } from '../../api/types';
import { fmtMinor } from '../../lib/fmtMinor';
import { Button } from '../../components/ui/Button';

const FIAT_DECIMALS = 2;

function Amount({ minor }: { minor: string }) {
  return (
    <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', display: 'block' }}>
      {fmtMinor(minor, FIAT_DECIMALS)}
    </span>
  );
}

function IdentityBadge({ ok, label }: { ok: boolean; label: string }) {
  return (
    <div className={`reports-banner ${ok ? 'reports-banner--pass' : 'reports-banner--fail'}`} role={ok ? 'status' : 'alert'}>
      <strong>{ok ? '✓ PASS' : '✗ FAIL'}</strong> — {label}
    </div>
  );
}

/** What the screen needs when a range cannot be added up: its name, and the one month it offers instead. */
export interface MixedRange { label: string; month: string; onShowMonth: () => void }

export function RollForwardTable({ data, range }: { data: RollForwardResponseDTO; range?: MixedRange }) {
  // Before the branch below, which would print the code. One month is never mixed, so a range is always given.
  if (data.notApplicable && data.reason === 'MIXED_STANDARDS' && range) {
    return (
      <div className="reports-mixed" role="status">
        <p className="reports-mixed__title"><span aria-hidden="true">ℹ </span>No combined figures for {range.label}</p>
        <p>The accounting treatment changed within this range. View a single month instead.</p>
        <Button type="button" variant="ghost" size="sm" onClick={range.onShowMonth}>Show {range.month} only</Button>
      </div>
    );
  }
  if (data.notApplicable) {
    return (
      <div className="reports-banner reports-banner--na" role="status">
        <strong>ℹ N/A</strong> — roll-forward does not apply under {data.reason ?? 'this accounting standard'}.
      </div>
    );
  }

  const columns: Column<RollForwardRowDTO>[] = [
    { key: 'coinType', header: 'Coin', render: (r) => <CoinText coinType={r.coinType} /> },
    { key: 'opening', header: 'Opening FV', type: 'mono', render: (r) => <Amount minor={r.openingFvMinor} /> },
    { key: 'additions', header: 'Additions', type: 'mono', render: (r) => <Amount minor={r.additionsMinor} /> },
    { key: 'disposals', header: 'Disposals', type: 'mono', render: (r) => <Amount minor={r.disposalsMinor} /> },
    { key: 'gains', header: 'Gains', type: 'mono', render: (r) => <Amount minor={r.gainsMinor} /> },
    { key: 'losses', header: 'Losses', type: 'mono', render: (r) => <Amount minor={r.lossesMinor} /> },
    { key: 'closing', header: 'Closing FV', type: 'mono', render: (r) => <Amount minor={r.closingFvMinor} /> },
    {
      key: 'identity',
      header: 'Identity ① (per-coin GL tie)',
      render: (r) => (
        <span>{r.identityOk ? '✓ PASS' : '✗ FAIL'}</span>
      ),
    },
  ];

  return (
    <div className="reports-rollforward">
      <Table columns={columns} rows={data.rows} getKey={(r) => r.coinType} label="Roll-forward" />
      {data.tbTie && (
        <IdentityBadge
          ok={data.tbTie.ok}
          label={`Identity ② — TB tie: Σ closing FV (${fmtMinor(data.tbTie.closingFvTotalMinor, FIAT_DECIMALS)}) vs DigitalAssets GL (${fmtMinor(data.tbTie.digitalAssetsClosingMinor, FIAT_DECIMALS)})`}
        />
      )}
    </div>
  );
}
