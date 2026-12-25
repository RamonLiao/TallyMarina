import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// WHY: periods went wrong because several places computed them, each its own way, and one filled in a default when
// nothing was given. The period table is the only source now (design 1c G1, G4); this keeps a second from growing back.

const ROOT = join(__dirname, '../../../..');
const FORBIDDEN = /20\d\d-Q[1-4]|\bDEFAULT_PERIOD\b|\b(?:periodOf|periodCutoff|periodOfDate|cutoffPeriod|periodBounds|deriveEventPeriod|backfillPeriodIds)\b/;

function filesUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((f) => join(dir, f))
    .filter((f) => statSync(f).isFile() && !/\.test\.tsx?$/.test(f));
}

function offenders(tree: string): string[] {
  return filesUnder(join(ROOT, tree)).flatMap((f) => readFileSync(f, 'utf8').split('\n')
    .flatMap((line, i) => (FORBIDDEN.test(line) ? [`${relative(ROOT, f)}:${i + 1}: ${line.trim()}`] : [])));
}

describe('no second source of periods', () => {
  it.each(['services/api/src', 'services/rules-engine/src'])('%s', (tree) => {
    expect(existsSync(join(ROOT, tree))).toBe(true);
    expect(filesUnder(join(ROOT, tree)).length).toBeGreaterThan(20); // the scan really reads the tree
    expect(offenders(tree)).toEqual([]);
  });

  it.todo('web/src (Task 7)');
});
