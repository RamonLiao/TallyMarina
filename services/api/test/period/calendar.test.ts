import { describe, it, expect } from 'vitest';
import {
  isTimeZone, isMonthId, monthBounds, localDate, nextMonth, prevMonth, fiscalYearOf, rollups,
} from '../../src/period/calendar.js';

const months = (from: string, n: number): string[] => {
  const out = [from];
  while (out.length < n) out.push(nextMonth(out[out.length - 1]!));
  return out;
};
const iso = (ms: number) => new Date(ms).toISOString();

describe('monthBounds', () => {
  it('is local midnight to local midnight, dates inclusive and end instant exclusive', () => {
    expect(monthBounds('2026-06', 'Asia/Taipei')).toEqual({
      startDate: '2026-06-01', endDate: '2026-06-30',
      startAt: '2026-05-31T16:00:00.000Z', endAt: '2026-06-30T16:00:00.000Z',
    });
  });

  it('follows a clock change inside the month', () => {
    const b = monthBounds('2026-03', 'America/New_York');
    expect([b.startAt, b.endAt]).toEqual(['2026-03-01T05:00:00.000Z', '2026-04-01T04:00:00.000Z']);
  });

  it('ends a leap February on the 29th', () => {
    expect(monthBounds('2028-02', 'America/New_York').endDate).toBe('2028-02-29');
  });

  // Santiago/Havana/Asuncion move their clocks at midnight, so a local 00:00 can be missing or happen twice.
  it.each([['America/Havana'], ['America/Santiago'], ['America/Asuncion'], ['Asia/Beirut'], ['America/Sao_Paulo']])(
    'starts every month at the first instant of its first local day in %s',
    (tz) => {
      for (const id of months('2000-01', 360)) {
        const at = Date.parse(monthBounds(id, tz).startAt);
        expect([id, localDate(at, tz)]).toEqual([id, `${id}-01`]);
        expect([id, localDate(at - 1, tz) < `${id}-01`]).toEqual([id, true]);
      }
    },
  );

  it.each([['Asia/Taipei'], ['America/New_York'], ['UTC'], ['Asia/Kolkata']])('leaves no gap or overlap over 36 months in %s', (tz) => {
    const all = months('2026-01', 36).map((id) => monthBounds(id, tz));
    for (let i = 0; i < all.length; i++) {
      const b = all[i]!;
      const at = Date.parse(b.startAt);
      expect(localDate(at, tz)).toBe(b.startDate);
      const prev = all[i - 1];
      if (!prev) continue;
      expect(prev.endAt).toBe(b.startAt);
      expect(localDate(iso(at - 1), tz)).toBe(prev.endDate);
    }
    const last = all[all.length - 1]!;
    expect(localDate(Date.parse(last.endAt) - 1, tz)).toBe(last.endDate);
    expect(localDate(last.endAt, tz)).toBe('2029-01-01');
  });

  it('refuses an id that is not a month', () => {
    expect(() => monthBounds('2026-Q2', 'UTC')).toThrow(/INVALID_MONTH_ID/);
  });
});

describe('localDate', () => {
  it('reads an offset in the string as that instant', () => {
    expect(localDate('2026-07-01T00:30:00+08:00', 'UTC')).toBe('2026-06-30');
  });

  // Without an offset JavaScript would read the string in the server's own zone.
  it.each([['2026-06-30T16:00:00'], ['2026-06-30'], ['not a date'], ['']])('refuses %j, which names no instant', (s) => {
    expect(() => localDate(s, 'UTC')).toThrow(/INVALID_INSTANT/);
  });

  // Date.parse rolls these over into the next month, which would book them in a month nobody wrote down.
  it.each([
    ['2026-02-30T00:00:00Z'], ['2026-04-31T12:00:00+08:00'], ['2027-02-29T00:00:00Z'], ['2026-06-31T00:00:00+0800'],
  ])('refuses %j, a day that does not exist', (s) => {
    expect(() => localDate(s, 'UTC')).toThrow(/INVALID_INSTANT/);
  });
  it('accepts a leap day that does', () => {
    expect(localDate('2028-02-29T12:00:00Z', 'UTC')).toBe('2028-02-29');
  });
});

describe('nextMonth / prevMonth', () => {
  it('cross the year boundary', () => {
    expect(nextMonth('2026-12')).toBe('2027-01');
    expect(prevMonth('2027-01')).toBe('2026-12');
    expect(nextMonth('2026-08')).toBe('2026-09');
    expect(prevMonth('2026-10')).toBe('2026-09');
  });
});

describe('isMonthId / isTimeZone', () => {
  it.each([['2026-13'], ['2026-00'], ['2026-Q2'], ['2026-6'], [''], [['2026-06']], [null]])('rejects month id %j', (v) => {
    expect(isMonthId(v)).toBe(false);
  });
  it('accepts a month id', () => {
    expect(isMonthId('2026-06')).toBe(true);
  });
  it.each([['Mars/Base'], ['+08:00'], [''], [null], [8]])('rejects time zone %j', (v) => {
    expect(isTimeZone(v)).toBe(false);
  });
  it.each([['Asia/Taipei'], ['UTC'], ['America/New_York']])('accepts time zone %s', (v) => {
    expect(isTimeZone(v)).toBe(true);
  });
});

describe('fiscal years and rollups', () => {
  it('finds the fiscal year a month belongs to', () => {
    expect(fiscalYearOf('2026-02', 4)).toEqual({ from: '2025-04', to: '2026-03' });
    expect(fiscalYearOf('2026-04', 4)).toEqual({ from: '2026-04', to: '2027-03' });
    expect(fiscalYearOf('2026-12', 1)).toEqual({ from: '2026-01', to: '2026-12' });
  });

  it('labels calendar quarters and years plainly', () => {
    expect(rollups(months('2026-04', 3), 1)).toEqual([
      { kind: 'QUARTER', label: 'Q2 2026', from: '2026-04', to: '2026-06' },
      { kind: 'YEAR', label: '2026', from: '2026-04', to: '2026-06' },
    ]);
  });

  it('spells out the months when the fiscal year does not start in January', () => {
    expect(rollups(months('2026-04', 12), 4).map((r) => r.label)).toEqual([
      'Q1 · Apr–Jun 2026', 'Q2 · Jul–Sep 2026', 'Q3 · Oct–Dec 2026', 'Q4 · Jan–Mar 2027', 'Apr 2026 – Mar 2027',
    ]);
  });

  it('names both years of a quarter that crosses New Year', () => {
    expect(rollups(['2026-12'], 3)[0]!.label).toBe('Q4 · Dec 2026–Feb 2027');
  });

  // from/to must name months the company has, so they can be handed straight back to an endpoint.
  it('limits each range to the months given', () => {
    expect(rollups(['2026-06', '2026-07'], 1)).toEqual([
      { kind: 'QUARTER', label: 'Q2 2026', from: '2026-06', to: '2026-06' },
      { kind: 'QUARTER', label: 'Q3 2026', from: '2026-07', to: '2026-07' },
      { kind: 'YEAR', label: '2026', from: '2026-06', to: '2026-07' },
    ]);
  });
});
