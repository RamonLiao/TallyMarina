// web/src/workspaces/reports/ReportsWorkspace.tsx — Task 8: TB + roll-forward evidence views
// (spec §5). DATA ZONE — no mascot (§8.4). Read-only: consumes GET /entities/:id/trial-balance
// and /roll-forward (Task 6), never posts.
import { useState } from 'react';
import { useTrialBalance, useRollForward } from '../../api/hooks';
import { TrialBalanceTable, TieOutBanner } from './TrialBalanceTable';
import { RollForwardTable } from './RollForwardTable';
import { RangePicker, holds, type RangeKind } from './RangePicker';
import { LoadFailed } from '../../components/chrome/LoadFailed';
import { focusTitle } from '../../components/chrome/WorkspaceHeader';
import { monthLabel } from '../../lib/periodLabel';
import type { PeriodDTO, PeriodRollupDTO } from '../../api/types';
import './reports.css';

const NO_PERIODS: PeriodDTO[] = [];
const NO_ROLLUPS: PeriodRollupDTO[] = [];

export function ReportsWorkspace({ entityId, periodId, period, periods = NO_PERIODS, rollups = NO_ROLLUPS, onPickMonth }: {
  entityId: string;
  periodId: string;
  period?: PeriodDTO | null;
  periods?: PeriodDTO[];
  rollups?: PeriodRollupDTO[];
  /** Changes the month the whole app shows. */
  onPickMonth?: (periodId: string) => void;
}) {
  // The workspace is remounted when the month changes, so this starts over at Month.
  const [kind, setKind] = useState<RangeKind>('MONTH');
  const [picked, setPicked] = useState('');
  const options = rollups.filter((r) => r.kind === kind).reverse();
  // Until one is picked: the quarter or year that holds the chosen month.
  const rollup = options.find((r) => r.from === picked) ?? options.find((r) => holds(periods, r, periodId));
  const from = kind === 'MONTH' ? periodId : rollup?.from ?? '';
  const to = kind === 'MONTH' ? periodId : rollup?.to ?? '';

  const { data: tb, isLoading: tbLoading, refetch: refetchTb } = useTrialBalance(entityId, from, to);
  const { data: rf, isLoading: rfLoading, refetch: refetchRf } = useRollForward(entityId, from, to);
  const loading = tbLoading || rfLoading;

  function showMonthOnly(range: PeriodRollupDTO) {
    if (!holds(periods, range, periodId)) onPickMonth?.(range.to);
    setKind('MONTH');
    focusTitle(); // the button that was pressed is gone
  }

  return (
    <div className="reports-workspace">
      <RangePicker kind={kind} onKind={(k) => { setKind(k); setPicked(''); }}
        monthText={period ? monthLabel(period) : null} options={options} selected={rollup} onSelect={setPicked}
        hasOpen={!loading && tb?.hasOpen === true} />
      {loading ? (
        <p>Loading reports…</p>
      ) : !tb || !rf ? (
        <LoadFailed what="the reports" onRetry={() => { void refetchTb(); void refetchRf(); }} />
      ) : (
        <>
          {/* The server's meta describes the last month only, so a range does not show it. */}
          {kind === 'MONTH' && (
            <div className="reports-meta" role="note">
              <span>Standard: <strong>{tb.meta.accountingStandard}</strong></span>
              <span>Policy set: <strong>{tb.meta.policySetVersion}</strong></span>
            </div>
          )}

          {tb.drift && (kind === 'MONTH' ? (
            <div className="reports-banner reports-banner--drift" role="alert">
              <strong>⚠ Drift</strong> — recomputed reports disagree with the frozen LOCKED-period
              snapshot:{' '}
              {tb.drift.dimensions.map((d) => (
                `${d.light} (frozen ${d.frozenStatus}, recomputed green: ${String(d.recomputedGreen)})`
              )).join('; ')}.
            </div>
          ) : (
            // A range's answer does not say which month changed.
            <div className="reports-banner reports-banner--drift" role="alert">
              <span aria-hidden="true">⚠ </span>One or more locked months in this range changed after they were locked.
            </div>
          ))}

          {tb.rows.length === 0 ? (
            <div className="reports-empty">
              <p>No data for this period.</p>
            </div>
          ) : (
            <>
              <section>
                <h3>Trial Balance</h3>
                <TieOutBanner tieOut={tb.tieOut} />
                <TrialBalanceTable rows={tb.rows} />
              </section>
              <section>
                <h3>Roll-Forward (ASU 2023-08)</h3>
                <RollForwardTable data={rf} range={kind !== 'MONTH' && rollup
                  ? { label: rollup.label, month: holds(periods, rollup, periodId) ? periodId : rollup.to, onShowMonth: () => showMonthOnly(rollup) }
                  : undefined} />
              </section>
            </>
          )}
        </>
      )}
    </div>
  );
}
