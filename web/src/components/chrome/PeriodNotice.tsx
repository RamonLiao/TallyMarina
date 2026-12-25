// The line above a workspace that says why its controls are off.
import { useEntityCtx } from '../../app/EntityContext';
import { closeFirstReason, lockedReason } from '../../lib/periodLabel';
import { Button } from '../ui/Button';
import { focusTitle } from './WorkspaceHeader';

export function PeriodNotice({ locked: saidLocked = false, withGo = true }: {
  /** Another read (the cockpit) already says this month is locked, ahead of the month list. */
  locked?: boolean;
  /** False while the lock panel is offering the next month itself. */
  withGo?: boolean;
}) {
  const { period, activePeriodId, setPeriodId } = useEntityCtx();
  if (!period) return null;
  const locked = saidLocked || period.status === 'LOCKED';
  if (!locked && period.status !== 'FUTURE') return null;
  return (
    <div id="period-notice" role="note" className={`period-notice period-notice--${locked ? 'locked' : 'future'}`}>
      <span>{locked ? lockedReason(period.periodId) : closeFirstReason(activePeriodId)}</span>
      {withGo && activePeriodId !== period.periodId && (
        <Button type="button" variant="ghost" size="sm" onClick={() => { setPeriodId(activePeriodId); focusTitle(); }}>
          Go to {activePeriodId}
        </Button>
      )}
    </div>
  );
}
