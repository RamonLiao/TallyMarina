import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';

const SRC = join(__dirname, '..');
const ALLOWED = 'api/client.ts';
// A call to the global fetch (not refetch(), onRefetch(), obj.fetch() ...), optionally via globalThis/window/self.
const RAW_FETCH = /(?<![\w$.])(?:(?:globalThis|window|self)\s*\.\s*)?fetch\s*\(/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

it('only api/client.ts calls fetch() — every other call site goes through the session-aware client', () => {
  // WHY: a raw fetch skips credentials:'include', the session-lost handler and the signed-approval
  // protocol; a new one would silently 401 on every approval route.
  const offenders = walk(SRC)
    .filter((f) => relative(SRC, f) !== ALLOWED)
    .filter((f) => RAW_FETCH.test(readFileSync(f, 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')))
    .map((f) => relative(SRC, f));
  expect(offenders).toEqual([]);
});

it('the detector itself catches the shapes we care about and ignores refetch()', () => {
  expect(RAW_FETCH.test("await fetch('/x')")).toBe(true);
  expect(RAW_FETCH.test("globalThis.fetch(url)")).toBe(true);
  expect(RAW_FETCH.test("window.fetch (url)")).toBe(true);
  expect(RAW_FETCH.test('await refetch();')).toBe(false);
  expect(RAW_FETCH.test('onCockpitRefetch();')).toBe(false);
});
