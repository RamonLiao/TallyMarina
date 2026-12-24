import { shortAddress } from '../../signing/labels';

export const UNKNOWN_MEMBER = 'Unknown member';
export { shortAddress };

const pad = (n: number) => String(n).padStart(2, '0');

/** Local `YYYY-MM-DD HH:mm ±HH:MM`: the offset is shown so nobody has to guess the zone. */
export function formatLocal(d: Date): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} ${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** Coarse and forward-looking only: `in 3 days`. A time already past has no relative part (it is never "ago"). */
export function relativeFuture(ms: number): string | null {
  if (ms <= 0) return null;
  const plural = (n: number, w: string) => `in ${n} ${w}${n === 1 ? '' : 's'}`;
  const days = Math.floor(ms / 86_400_000);
  if (days >= 1) return plural(days, 'day');
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 1) return plural(hours, 'hour');
  const minutes = Math.floor(ms / 60_000);
  if (minutes >= 1) return plural(minutes, 'minute');
  return 'in less than a minute';
}

/** The time in mono inside <time>, then the coarse relative part, recomputed on every render. */
export function When({ iso }: { iso: string }) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return <>{iso}</>;
  const rel = relativeFuture(t - Date.now());
  return <><time dateTime={iso} className="st-when">{formatLocal(new Date(t))}</time>{rel ? ` (${rel})` : ''}</>;
}
