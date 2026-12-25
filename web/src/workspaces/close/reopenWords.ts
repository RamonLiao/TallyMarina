import type { ReopenReasonCode } from '../../api/types';

/** Reason codes as read on screen; the value sent stays the code. */
export const REASON_WORDS: Record<ReopenReasonCode, string> = {
  ERROR_CORRECTION: 'Error correction',
  ESTIMATE_CHANGE: 'Estimate change',
  LATE_ARRIVING_TXN: 'Late-arriving transaction',
  RECLASSIFICATION: 'Reclassification',
  OTHER: 'Other',
};
