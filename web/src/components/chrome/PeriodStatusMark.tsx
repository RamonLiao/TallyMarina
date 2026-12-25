// The 12px mark beside a month. Four shapes, so no status depends on colour; the words carry the meaning.
import type { MonthKind } from '../../lib/periodLabel';

export function PeriodStatusMark({ kind }: { kind: MonthKind }) {
  return (
    <svg
      aria-hidden="true"
      className={`period-mark period-mark--${kind}`}
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {kind === 'active' && <circle cx="12" cy="12" r="8" fill="currentColor" stroke="none" />}
      {kind === 'upcoming' && <circle cx="12" cy="12" r="7" strokeWidth="3" />}
      {kind === 'locked' && (
        <>
          <rect x="3" y="11" width="18" height="11" rx="2" />
          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
        </>
      )}
      {kind === 'anchored' && (
        <>
          <circle cx="12" cy="5" r="3" />
          <path d="M12 8v14" />
          <path d="M5 12H2a10 10 0 0 0 20 0h-3" />
        </>
      )}
    </svg>
  );
}
