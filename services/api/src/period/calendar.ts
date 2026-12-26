// The only calendar arithmetic for accounting periods (design 1c §5). Pure: no database, no clock.
// A period id is a month, 'YYYY-MM', in the company's timezone.

export interface Rollup { kind: 'QUARTER' | 'YEAR'; label: string; from: string; to: string }

const MONTH_ID = /^(\d{4})-(0[1-9]|1[0-2])$/;
// A time with no offset would be read in the server's own zone, so it is refused.
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
const DAY = 86_400_000;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timezone: string): Intl.DateTimeFormat {
  let f = formatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(timezone, f);
  }
  return f;
}

/** The wall clock in `timezone` at `ms` (to the second), written as if it were UTC. */
function wallClock(ms: number, timezone: string): number {
  const p: Record<string, number> = {};
  for (const part of formatter(timezone).formatToParts(ms)) p[part.type] = Number(part.value);
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
}

/** An IANA name the runtime knows. A bare offset such as '+08:00' is not one. */
export function isTimeZone(v: unknown): v is string {
  if (typeof v !== 'string' || !/^[A-Za-z]/.test(v)) return false;
  try { formatter(v); return true; } catch { return false; }
}

/** The one spelling the runtime gives a timezone it knows: 'asia/taipei' is Asia/Taipei. */
export function canonicalTimeZone(timezone: string): string {
  return formatter(timezone).resolvedOptions().timeZone;
}

export function isMonthId(v: unknown): v is string {
  return typeof v === 'string' && MONTH_ID.test(v);
}

function parts(id: string): { y: number; m: number } {
  const match = MONTH_ID.exec(id);
  if (!match) throw new Error(`INVALID_MONTH_ID: ${id}`);
  return { y: Number(match[1]), m: Number(match[2]) };
}

/** The month `n` months after `id`. */
function addMonths(id: string, n: number): string {
  const { y, m } = parts(id);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}
export const nextMonth = (id: string): string => addMonths(id, 1);
export const prevMonth = (id: string): string => addMonths(id, -1);

/**
 * The first instant of a local day. Clocks may move at midnight: a midnight that happens twice takes the first,
 * one that is skipped takes the moment the clock jumps.
 */
function startOfDay(wallMidnight: number, timezone: string): number {
  const candidates = [-DAY, DAY].map((d) => wallMidnight - (wallClock(wallMidnight + d, timezone) - (wallMidnight + d)));
  const exact = candidates.filter((c) => wallClock(c, timezone) === wallMidnight);
  return exact.length > 0 ? Math.min(...exact) : Math.max(...candidates);
}

/** Dates are local and inclusive; instants are ISO UTC with the end excluded. */
export function monthBounds(id: string, timezone: string): { startDate: string; endDate: string; startAt: string; endAt: string } {
  const { y, m } = parts(id);
  const at = (month: number) => new Date(startOfDay(Date.UTC(y, month, 1), timezone)).toISOString();
  return {
    startDate: `${id}-01`,
    endDate: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10),
    startAt: at(m - 1),
    endAt: at(m),
  };
}

/** 'YYYY-MM-DD' naming a day that exists. Date rolls 02-30 over into March, so the day must read back as written. */
export function isDate(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const ms = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === v;
}

/** Epoch ms of an ISO time that carries an offset and names a day that exists; anything else throws. */
export function parseInstant(iso: string): number {
  const ms = INSTANT.test(iso) && isDate(iso.slice(0, 10)) ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ms)) throw new Error(`INVALID_INSTANT: ${iso}`);
  return ms;
}

/** 'YYYY-MM-DD' in `timezone` at the instant (epoch ms, or an ISO string that carries an offset). */
export function localDate(instant: string | number, timezone: string): string {
  const ms = typeof instant === 'number' ? instant : parseInstant(instant);
  if (!Number.isFinite(ms)) throw new Error(`INVALID_INSTANT: ${instant}`);
  return new Date(wallClock(ms, timezone)).toISOString().slice(0, 10);
}

/** First and last month of the fiscal year holding `id`, when fiscal years start in month `startMonth`. */
export function fiscalYearOf(id: string, startMonth: number): { from: string; to: string } {
  const { m } = parts(id);
  const from = addMonths(id, -((m - startMonth + 12) % 12));
  return { from, to: addMonths(from, 11) };
}

const monthName = (id: string) => MONTH_NAMES[parts(id).m - 1]!;
const monthAndYear = (id: string) => `${monthName(id)} ${parts(id).y}`;
/** 'Apr–Jun 2026', or 'Dec 2026–Feb 2027' across a year end. */
const span = (from: string, to: string, dash: string) =>
  `${parts(from).y === parts(to).y ? monthName(from) : monthAndYear(from)}${dash}${monthAndYear(to)}`;

/**
 * The fiscal quarters, then the fiscal years, that hold any of `ids`. `from`/`to` are the first and last of
 * those ids in the range, so both always name months the company has; the label names the whole range.
 */
export function rollups(ids: string[], startMonth: number): Rollup[] {
  const quarters = new Map<string, Rollup>();
  const years = new Map<string, Rollup>();
  const add = (into: Map<string, Rollup>, key: string, id: string, make: () => Pick<Rollup, 'kind' | 'label'>) => {
    const r = into.get(key);
    if (r) r.to = id;
    else into.set(key, { ...make(), from: id, to: id });
  };
  for (const id of [...ids].sort()) {
    const year = fiscalYearOf(id, startMonth);
    const n = Math.floor(((parts(id).m - startMonth + 12) % 12) / 3);
    const first = addMonths(year.from, n * 3);
    add(quarters, first, id, () => ({
      kind: 'QUARTER',
      label: startMonth === 1
        ? `Q${n + 1} ${parts(id).y}`
        : `Q${n + 1} · ${span(first, addMonths(first, 2), '–')}`,
    }));
    add(years, year.from, id, () => ({
      kind: 'YEAR',
      label: startMonth === 1 ? `${parts(id).y}` : `${monthAndYear(year.from)} – ${monthAndYear(year.to)}`,
    }));
  }
  return [...quarters.values(), ...years.values()];
}
