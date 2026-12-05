/**
 * Guard against an env-gated auth bypass in production code. Identity tests differ from production only by the
 * AuthDeps a test injects (see test/e2e/server.ts); no environment flag may select "test mode" in src/.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');

const READS_ENV = /process\.env|import\.meta\.env/;
const BYPASS_WORD = /skip|bypass|disable|mock|fake|insecure/i;
const AUTH_WORD = /auth|login|signature|session/i;

/** Lines that read the environment AND name both a bypass-ish word and an auth-ish word. */
export function findEnvBypassLines(source: string): Array<{ line: number; text: string }> {
  const hits: Array<{ line: number; text: string }> = [];
  source.split('\n').forEach((text, i) => {
    if (READS_ENV.test(text) && BYPASS_WORD.test(text) && AUTH_WORD.test(text)) hits.push({ line: i + 1, text: text.trim() });
  });
  return hits;
}

const isTestFile = (p: string) => /\.(test|spec)\.[tj]sx?$/.test(p) || /[\\/](test|__tests__)[\\/]/.test(p);

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.[cm]?[tj]sx?$/.test(name)) yield p;
  }
}

describe('no env-gated auth bypass', () => {
  it('production source has no env-gated auth bypass', () => {
    const roots = [join(repoRoot, 'services', 'api', 'src'), join(repoRoot, 'web', 'src')];
    const files = roots.flatMap((r) => [...walk(r)]).filter((f) => !isTestFile(f));
    expect(files.length, 'the scan must actually see source files').toBeGreaterThan(50);
    const flagged = files.flatMap((f) => findEnvBypassLines(readFileSync(f, 'utf8')).map((h) => `${relative(repoRoot, f)}:${h.line}: ${h.text}`));
    expect(flagged).toEqual([]);
  });

  it('production start/build scripts never reference the e2e entry point', () => {
    const manifests = ['package.json', 'services/api/package.json', 'web/package.json'];
    const offenders: string[] = [];
    for (const m of manifests) {
      const scripts = (JSON.parse(readFileSync(join(repoRoot, m), 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
      for (const [name, cmd] of Object.entries(scripts)) {
        if (cmd.includes('test/e2e')) offenders.push(`${m} script "${name}": ${cmd}`);
      }
    }
    expect(offenders).toEqual([]);
    const api = (JSON.parse(readFileSync(join(repoRoot, 'services/api/package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    for (const k of ['start', 'dev', 'build'] as const) if (k in api) expect(api[k]).not.toContain('e2e');
  });

  it('the scan fails on a planted bypass', () => {
    expect(findEnvBypassLines('if (process.env.SKIP_AUTH) return next()')).toHaveLength(1);
    expect(findEnvBypassLines('if (import.meta.env.VITE_MOCK_LOGIN === "1") return')).toHaveLength(1);
    // Legitimate lines stay clean: env read without a bypass word, or a bypass word without env.
    expect(findEnvBypassLines('const key = process.env.GOOGLE_CLIENT_ID')).toEqual([]);
    expect(findEnvBypassLines('// skip auth checks in tests')).toEqual([]);
  });
});
