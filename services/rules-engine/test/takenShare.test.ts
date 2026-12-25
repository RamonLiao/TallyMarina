import { describe, it, expect } from 'vitest';
import { takenShare } from '../src/index.js';

/** Sells `units` one at a time and lists what each took. WHY: the rounding decides which unit carries the last cent. */
function oneByOne(amount: number, units: number): number[] {
  const taken: number[] = [];
  for (let left = units; left > 0; left--) {
    const t = Number(takenShare(String(amount), '1', String(left)));
    taken.push(t);
    amount -= t;
  }
  expect(amount).toBe(0);
  return taken;
}

describe('takenShare: rounded toward zero, the remainder stays with the units kept', () => {
  it('100 over 3 units leaves as 33, 33, 34', () => expect(oneByOne(100, 3)).toEqual([33, 33, 34]));
  it('a loss mirrors it: -33, -33, -34', () => expect(oneByOne(-100, 3)).toEqual([-33, -33, -34]));
  it('two of three units at once take 66', () => expect(takenShare('100', '2', '3')).toBe('66'));
  it('all of them take all of it', () => expect(takenShare('100', '3', '3')).toBe('100'));
});
