/**
 * Tripwire for reviewed environment-variable use in production code.
 *
 * What it does: scans every non-test source file under `services/api/src` and `web/src`, classifies EVERY occurrence
 * of an env object (`process.env`, `import.meta.env`, and the alias name `env`) as exactly one of
 *   (a) a resolved read of a literal name (`.X`, `['X']`, `req(env, 'X')`)  -> must be on the name allowlist below;
 *   (b) a declaration of the alias (`env: NodeJS.ProcessEnv`, a default `env = process.env`, `(env) =>`) -> allowed;
 *   (c) anything else (passed on, assigned, returned, spread, destructured, enumerated...) -> must match a reviewed
 *       entry (file + exact normalised line) in FORWARDED_REVIEWED, in both directions.
 * Dynamic keys (`env[key]`) are also failures unless reviewed. So a new variable, however it is named, and a new
 * forwarding of the env object both fail until a human reviews them here.
 *
 * What it does NOT guarantee: it is text based (no parser), so it does not defend against deliberate obfuscation such
 * as `process["env"]`, `const p = process; p.env.X`, or an alias other than the literal name `env`. It does not cover
 * any package outside `services/api/src` and `web/src` (services/anchor-svc, services/ingestion, services/rules-engine,
 * services/snapshot-svc, web/scripts, services/api/scripts and every test directory). Treat it as a tripwire for
 * ordinary code, not as proof.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');

export interface EnvRead { name: string; line: number }
export interface EnvUse { line: number; snippet: string; why: string }
export interface EnvScan { names: EnvRead[]; forwarded: EnvUse[]; unresolved: EnvUse[] }

/**
 * One pass over the source producing two same-length views: `code` (comments removed, strings intact, to read literal
 * names) and `blank` (comments removed and string CONTENTS blanked, to find identifiers, so the word `env` inside a
 * string or comment is never a token). Comment markers inside strings are not comments (`app.options('/*', ...)`).
 * Quote-delimited strings end at a newline; template literals may span lines and their `${...}` parts are code.
 */
function scrub(src: string): { code: string; blank: string } {
  let code = '';
  let blank = '';
  const stack: Array<{ t: 'tpl' } | { t: 'expr'; depth: number }> = [];
  let quote: string | null = null;
  const emit = (c: string, b: string) => { code += c; blank += b; };
  const space = (s: string) => s.replace(/[^\n]/g, ' ');
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1] ?? '';
    const top = stack[stack.length - 1];
    if (quote !== null) {
      if (c === '\\') { emit(c + n, space(c + n)); i += 2; continue; }
      if (c === quote || c === '\n') { emit(c, c === '\n' ? '\n' : c); quote = null; i++; continue; }
      emit(c, ' '); i++; continue;
    }
    if (top?.t === 'tpl') {
      if (c === '\\') { emit(c + n, space(c + n)); i += 2; continue; }
      if (c === '`') { emit(c, c); stack.pop(); i++; continue; }
      if (c === '$' && n === '{') { emit('${', '${'); stack.push({ t: 'expr', depth: 1 }); i += 2; continue; }
      emit(c, c === '\n' ? '\n' : ' '); i++; continue;
    }
    if (top?.t === 'expr') {
      if (c === '{') top.depth++;
      else if (c === '}' && --top.depth === 0) { stack.pop(); emit(c, c); i++; continue; }
    }
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      const piece = space(src.slice(i, stop));
      emit(piece, piece); i = stop; continue;
    }
    if (c === '"' || c === "'") { quote = c; emit(c, c); i++; continue; }
    if (c === '`') { stack.push({ t: 'tpl' }); emit(c, c); i++; continue; }
    emit(c, c); i++;
  }
  return { code, blank };
}

/** Accessor helpers that take the env object first and a literal key second (defined in the two loader files). */
const ACCESSORS = ['req'];

const TOKEN = /(?:(?<![\w$.])|(?<=\.\.\.))env(?![\w$])|(?<![\w$])(?:process\.env|import\.meta\.env)(?![\w$])/g;

/**
 * Classifies every env-object token. How look-alikes are told apart: tokens are found in the `blank` view with word
 * boundaries, so `environment`, `envelope`, `envs` are different identifiers, `cfg.env` is a property of another
 * object (token not preceded by `.`; `process.env` / `import.meta.env` are matched as whole roots), and strings and
 * comments are blanked.
 */
export function collectEnvReads(source: string): EnvScan {
  const { code, blank } = scrub(source);
  const lineStarts = [0];
  for (let i = 0; i < blank.length; i++) if (blank[i] === '\n') lineStarts.push(i + 1);
  const lineOf = (pos: number) => { let lo = 0, hi = lineStarts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid]! <= pos) lo = mid; else hi = mid - 1; } return lo; };
  const snippetAt = (pos: number) => {
    const l = lineOf(pos);
    return code.slice(lineStarts[l], lineStarts[l + 1] ?? code.length).replace(/\s+/g, ' ').trim();
  };
  const out: EnvScan = { names: [], forwarded: [], unresolved: [] };

  for (const m of blank.matchAll(TOKEN)) {
    const p = m.index!;
    const end = p + m[0].length;
    const line = lineOf(p) + 1;
    const after = blank.slice(end, end + 200);
    const before = blank.slice(Math.max(0, p - 200), p);
    const snippet = snippetAt(p);
    const isBare = m[0] === 'env';
    const forward = () => out.forwarded.push({ line, snippet, why: 'env object used as a whole' });

    const dot = /^\s*\??\.\s*([A-Za-z_$][\w$]*)/.exec(after);
    if (dot) { out.names.push({ name: dot[1]!, line }); continue; }
    if (/^\s*\?\.\s*\[|^\s*\[/.test(after)) {
      const lit = /^\s*\??\.?\s*\[\s*(['"`])([^'"`]*)\1\s*\]/.exec(code.slice(end, end + 200));
      if (lit) out.names.push({ name: lit[2]!, line });
      else out.unresolved.push({ line, snippet, why: 'dynamic env key' });
      continue;
    }
    // (b) declarations
    if (isBare && /^\s*\??\s*:/.test(after)) continue; // `env: NodeJS.ProcessEnv`
    if (isBare && /^\s*=\s*(process\.env|import\.meta\.env)(?![\w$])/.test(after)) continue; // `env = process.env`
    if (isBare && /^\s*\)\s*=>|^\s*=>/.test(after) && /[(,]\s*$/.test(before + '(')) continue; // `(env) =>`
    if (!isBare && /(?<![\w$.])env\s*(\??\s*:[^=;(){}]*)?=\s*$/.test(before)) continue; // the default of a declaration
    // (a) accessor helper with a literal key
    if (isBare && new RegExp(`\\b(?:${ACCESSORS.join('|')})\\s*\\(\\s*$`).test(before)) {
      const lit = /^\s*,\s*(['"`])([^'"`]*)\1\s*\)/.exec(code.slice(end, end + 200));
      if (lit) { out.names.push({ name: lit[2]!, line }); continue; }
      if (/^\s*,/.test(after)) { out.unresolved.push({ line, snippet, why: 'accessor called with a non-literal env key' }); continue; }
    }
    // (c) everything else: passed on, assigned, returned, spread, destructured, enumerated...
    forward();
  }
  return out;
}

const isTestPath = (rel: string) =>
  /\.(test|spec)\.[tj]sx?$/.test(rel) || rel.split('/').some((p) => p === 'test' || p === '__tests__');

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.[cm]?[tj]sx?$/.test(name)) yield p;
  }
}

function scanTree(root: string): Array<{ rel: string; scan: EnvScan }> {
  return [...walk(join(repoRoot, root))]
    .map((f) => relative(repoRoot, f).split(sep).join('/'))
    .filter((rel) => !isTestPath(rel))
    .map((rel) => ({ rel, scan: collectEnvReads(readFileSync(join(repoRoot, rel), 'utf8')) }));
}

/**
 * Reviewed allowlists. Each entry: what it is and why it is not an auth / authorization / signature switch.
 * Adding a name here is a security review decision.
 */
const API_ENV: Record<string, string> = {
  // process-level
  VITEST: 'app.ts: turns the Fastify request logger off under vitest. Logging only.',
  // loadConfig (config.ts): deployment configuration
  PORT: 'listen port',
  DB_PATH: 'sqlite file path',
  SUI_NETWORK: 'chain network name',
  SUI_GRPC_URL: 'chain gRPC endpoint',
  ANCHOR_PACKAGE_ID: 'anchor Move package id',
  ANCHOR_ORIGINAL_PACKAGE_ID: 'anchor Move original package id',
  ENTITY_ID: 'demo company id seeded at start',
  ENTITY_CHAIN_ID: 'demo company on-chain object id',
  ENTITY_CAP_ID: 'demo company cap object id',
  SUI_PK: 'server key that signs anchor transactions (chain writes, not user auth)',
  GEMINI_API_KEY: 'AI provider key (config.ts, ai/geminiClient.ts)',
  AI_MODEL_CLASSIFY: 'AI model name',
  AI_MODEL_COPILOT: 'AI model name',
  AI_CONFIDENCE_THRESHOLD: 'AI auto-route threshold; routing only',
  EXCEPTION_LOW_CONFIDENCE: 'exception threshold; accounting triage only',
  EXPLORER_BASE: 'block explorer link base URL',
  RECON_LIVE_WALLET: 'wallet address the reconciliation reads live balances for; read-only',
  TRIAGE_INTERVAL_MS: 'triage scheduler interval',
  TRIAGE_MATERIALITY_THRESHOLD: 'triage materiality threshold',
  TRIAGE_MEMORY_MODE: 'triage memory off|local|memwal',
  TRIAGE_MEMORY_RECALL_LIMIT: 'triage memory tuning',
  TRIAGE_MEMORY_RECALL_TIMEOUT_MS: 'triage memory tuning',
  TRIAGE_MEMORY_RECALL_MAXDISTANCE: 'triage memory tuning',
  MEMWAL_NAMESPACE_PREFIX: 'triage memory namespace',
  MEMWAL_SERVER_URL: 'triage memory server',
  MEMWAL_PRIVATE_KEY: 'triage memory credential',
  MEMWAL_ACCOUNT_ID: 'triage memory account',
  // loadAuthConfig (auth/config.ts): identity configuration; each is REQUIRED/consumed, none can switch a check off
  GOOGLE_CLIENT_ID: 'expected audience of Google ID tokens',
  ENOKI_SECRET_KEY: 'Enoki key used to resolve a zkLogin address',
  WEB_ORIGINS: 'CORS / origin allow-list (an allow-list: empty is rejected at load)',
  DEMO_MEMBER_EMAILS: 'emails pre-invited to the demo company (an invitation, not a login bypass: they still sign in with Google)',
  // other
  ONBOARDING_DEMO_WALLET: 'onboarding/constants.ts: address that is seeded as an UNVERIFIED bookkeeping address and flagged isDemoOwned (a label). Verification still needs a signature from that wallet.',
  C2_MIGRATION_ACCEPT_ROOT_CHANGE: 'store/backfillPeriod.ts: operator-accepted merkle-root mismatch ids for the one-time period migration gate over ANCHORED snapshots. Data-integrity gate at migration, each acceptance persisted to migration_override_log; not authentication, authorization or signature checking.',
};

const WEB_ENV: Record<string, string> = {
  DEV: 'import.meta.env.DEV (Vite built-in): shows a demo-constant notice in the Export workspace',
  VITE_API_BASE_URL: 'API base URL',
  VITE_EXPLORER_BASE: 'block explorer link base URL',
  VITE_SUI_NETWORK: 'default chain network',
  VITE_ENOKI_API_KEY: 'Enoki public key; absent -> sign-in shows a configuration error (fails closed)',
  VITE_GOOGLE_CLIENT_ID: 'Google OAuth client id; absent -> sign-in shows a configuration error (fails closed)',
};

/** Files allowed to take the env object whole (loader defaults `env = process.env`); every other whole-object use fails. */

/**
 * Reviewed whole-object uses (class (c)): file + exact normalised line + where the object goes.
 * EMPTY today: no production code forwards, aliases, spreads or returns an env object. `server.ts` calls
 * `loadConfig()` / `loadAuthConfig()` with no argument, so the loaders use their own `env = process.env` default and
 * every read inside them is a literal-name read collected above. Adding an entry is a security review decision:
 * state what the receiving function does with the object and make sure its reads are collected.
 */
const FORWARDED_REVIEWED: Array<{ file: string; snippet: string; goesTo: string }> = [];

/**
 * Reviewed dynamic reads: the `req(env, key)` helper definitions index the env object with their own parameter.
 * They only ever receive literal names from call sites, which the collector resolves one by one; a call with a
 * non-literal key is reported separately and is not allowed anywhere.
 */
const DYNAMIC_REVIEWED: Array<{ file: string; snippet: string; goesTo: string }> = [
  { file: 'services/api/src/config.ts', snippet: 'const v = env[key];', goesTo: 'req() helper of loadConfig: returns the value for a literal key' },
  { file: 'services/api/src/auth/config.ts', snippet: 'const v = env[key];', goesTo: 'req() helper of loadAuthConfig: returns the value for a literal key' },
];

/** Problems for one file's scan against the reviewed lists (names of the allowlist are checked by the caller). */
export function problemsFor(rel: string, scan: EnvScan, allow: Record<string, string>): { problems: string[]; seenForwarded: string[]; seenDynamic: string[]; names: string[] } {
  const problems: string[] = [];
  const key = (u: EnvUse) => `${rel} :: ${u.snippet}`;
  for (const r of scan.names) if (!(r.name in allow)) problems.push(`${r.name} read at ${rel}:${r.line} is not in the reviewed allowlist`);
  for (const f of scan.forwarded) {
    if (!FORWARDED_REVIEWED.some((e) => e.file === rel && e.snippet === f.snippet)) problems.push(`${rel}:${f.line}: whole env object used (${f.why}), not on the reviewed list: ${f.snippet}`);
  }
  for (const u of scan.unresolved) {
    if (!(u.why === 'dynamic env key' && DYNAMIC_REVIEWED.some((e) => e.file === rel && e.snippet === u.snippet))) problems.push(`${rel}:${u.line}: ${u.why}, not on the reviewed list: ${u.snippet}`);
  }
  return { problems, seenForwarded: scan.forwarded.map(key), seenDynamic: scan.unresolved.filter((u) => u.why === 'dynamic env key').map(key), names: scan.names.map((n) => n.name) };
}

function checkTree(root: string, allow: Record<string, string>, reviewedPrefix: string) {
  const files = scanTree(root);
  expect(files.length, `the scan must actually see ${root} files`).toBeGreaterThan(30);
  const problems: string[] = [];
  const seen = new Set<string>();
  const seenForwarded: string[] = [];
  const seenDynamic: string[] = [];
  for (const { rel, scan } of files) {
    const r = problemsFor(rel, scan, allow);
    problems.push(...r.problems);
    r.names.forEach((n) => seen.add(n));
    seenForwarded.push(...r.seenForwarded);
    seenDynamic.push(...r.seenDynamic);
  }
  problems.push(...Object.keys(allow).filter((n) => !seen.has(n)).map((n) => `${n} is allowlisted but no production code reads it any more`));
  const stale = (list: typeof FORWARDED_REVIEWED, seenKeys: string[], what: string) => list
    .filter((e) => e.file.startsWith(reviewedPrefix) && !seenKeys.includes(`${e.file} :: ${e.snippet}`))
    .map((e) => `reviewed ${what} entry no longer exists: ${e.file} :: ${e.snippet}`);
  problems.push(...stale(FORWARDED_REVIEWED, seenForwarded, 'forwarded-env'), ...stale(DYNAMIC_REVIEWED, seenDynamic, 'dynamic-read'));
  return problems;
}

describe('no env-gated auth bypass', () => {
  it('services/api/src reads exactly the reviewed environment variables and forwards no env object unreviewed', () => {
    expect(checkTree('services/api/src', API_ENV, 'services/api/src/')).toEqual([]);
  });

  it('web/src reads exactly the reviewed environment variables and forwards no env object unreviewed', () => {
    expect(checkTree('web/src', WEB_ENV, 'web/src/')).toEqual([]);
  });

  it('production start/build/dev scripts never reference the e2e entry point', () => {
    const manifests = ['package.json', 'services/api/package.json', 'web/package.json'];
    const offenders: string[] = [];
    for (const m of manifests) {
      const scripts = (JSON.parse(readFileSync(join(repoRoot, m), 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
      for (const [name, cmd] of Object.entries(scripts)) if (cmd.includes('test/e2e')) offenders.push(`${m} script "${name}": ${cmd}`);
    }
    expect(offenders).toEqual([]);
  });

  describe('mutation: the real loader text plus a planted forwarding fails the scan', () => {
    const real = () => readFileSync(join(repoRoot, 'services/api/src/auth/config.ts'), 'utf8');
    const rel = 'services/api/src/auth/config.ts';
    it('the unmodified text is clean', () => {
      expect(problemsFor(rel, collectEnvReads(real()), API_ENV).problems).toEqual([]);
    });
    it('a planted `makeFlags(env)` is reported', () => {
      const r = problemsFor(rel, collectEnvReads(`${real()}\nconst flags = makeFlags(env);\n`), API_ENV);
      expect(r.problems.join('\n')).toContain('const flags = makeFlags(env);');
    });
    it('an alias read through another name is reported', () => {
      const r = problemsFor(rel, collectEnvReads(`${real()}\nconst cfg2 = env; void cfg2.SKIP_AUTH;\n`), API_ENV);
      expect(r.problems.join('\n')).toContain('const cfg2 = env;');
    });
  });

  it('removing one reviewed entry makes the scan fail (the lists are enforced in both directions)', () => {
    const entry = DYNAMIC_REVIEWED[0]!;
    DYNAMIC_REVIEWED.splice(0, 1);
    try {
      expect(checkTree('services/api/src', API_ENV, 'services/api/src/').join('\n')).toContain(`${entry.file}:`);
    } finally {
      DYNAMIC_REVIEWED.unshift(entry);
    }
    // and a listed entry that does not exist any more fails
    FORWARDED_REVIEWED.push({ file: 'services/api/src/config.ts', snippet: 'return env;', goesTo: 'nowhere (planted)' });
    try {
      expect(checkTree('services/api/src', API_ENV, 'services/api/src/').join('\n')).toContain('reviewed forwarded-env entry no longer exists');
    } finally {
      FORWARDED_REVIEWED.pop();
    }
  });

  describe('the collector classifies planted source', () => {
    const names = (src: string) => collectEnvReads(src).names.map((n) => n.name);
    const bad = (src: string) => { const s = collectEnvReads(src); return s.forwarded.length + s.unresolved.length; };
    it('reads of literal names are collected', () => {
      expect(names('if (process.env.E2E) return next()')).toEqual(['E2E']);
      expect(names("if (process.env['SKIP_AUTH']) return next()")).toEqual(['SKIP_AUTH']);
      expect(names('const skip = import.meta.env.VITE_SKIP_AUTH === "1"')).toEqual(['VITE_SKIP_AUTH']);
      expect(names("function f(env: NodeJS.ProcessEnv) { return env['SKIP_AUTH'] === '1' && env.OTHER; }").sort()).toEqual(['OTHER', 'SKIP_AUTH']);
      expect(names("const off = req(env, 'AUTH_DISABLED')")).toEqual(['AUTH_DISABLED']);
      expect(names('const t = `${process.env.IN_TEMPLATE}`')).toEqual(['IN_TEMPLATE']);
    });
    it.each([
      ['const flags = makeFlags(env);'],
      ['const cfg2 = env; void cfg2.SKIP_AUTH;'],
      ['return env;'],
      ['const { SKIP_AUTH } = env;'],
      ['helper({ ...env })'],
      ['parseMemory(env)'],
      ['Object.keys(env)'],
      ['const { SKIP_AUTH } = process.env;'],
      ['configure(process.env)'],
      ['const v = process.env[name]'],
      ['const v = env[key]'],
      ['const v = req(env, key)'],
      ['const flags = makeFlags(\n  env,\n);'],
    ])('flags %j', (src) => { expect(bad(src)).toBeGreaterThan(0); });
    it.each([
      ['function load(env: NodeJS.ProcessEnv = process.env) { return 1; }'],
      ['function load(env = process.env) { return 1; }'],
      ["const a = req(env, 'GOOGLE_CLIENT_ID');"],
      ["const b = env['DEMO_MEMBER_EMAILS'];"],
      ['const s = "env is a word"; // env here too\n/* env */ const t = `env`;'],
      ['const environment = 1; const envelope = environment; foo(envelope, environment);'],
      ['const x = cfg.env; call(cfg.env);'],
      ['const f = (env) => 1;'],
    ])('does not flag %j', (src) => { expect(bad(src)).toBe(0); });
    it('a comment marker inside a string does not hide the code after it', () => {
      expect(names("app.options('/*', h);\nconst k = process.env.HIDDEN; /* c */")).toEqual(['HIDDEN']);
    });
  });
});
