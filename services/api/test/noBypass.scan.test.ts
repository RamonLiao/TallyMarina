/**
 * Guard against an env-gated auth bypass in production code. Identity tests differ from production only by the
 * AuthDeps a test injects (see test/e2e/server.ts); no environment flag may select "test mode" in src/.
 *
 * Method: collect EVERY environment variable name read by production code and require the set to equal a reviewed
 * allowlist. A new variable (whatever it is called, however it is aliased) fails until a human reviews it here.
 * Reads the collector cannot resolve to a literal name (dynamic keys, destructuring, whole-object passes) also fail.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');

export interface EnvRead { name: string; line: number }
export interface EnvScan { names: EnvRead[]; unresolved: Array<{ line: number; text: string; why: string }>; wholeObject: number }

/**
 * Blank out comments (keeping line numbers) without being fooled by comment markers inside strings
 * (`app.options('/*', ...)` must not start a block comment that hides the code after it).
 * Single/double-quoted strings end at a newline; template literals may span lines.
 */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (quote !== null) {
      out += c;
      if (c === '\\') { out += n ?? ''; i += 2; continue; }
      if (c === quote || (c === '\n' && quote !== '`')) quote = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; out += c; i++; continue; }
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const NAME = String.raw`([A-Za-z_][A-Za-z0-9_]*)`;
const QUOTED = String.raw`\[\s*['"\`]([^'"\`]+)['"\`]\s*\]`;

/**
 * Collects env reads from one source text:
 *  - process.env.X, process.env['X'], import.meta.env.X, import.meta.env['X']
 *  - through an env object parameter/alias named `env`: env.X, env['X'], and accessor calls with env first: req(env, 'X')
 * Unresolvable reads go to `unresolved`: dynamic keys, destructuring, spreading/enumerating, and passing the whole
 * object (counted in `wholeObject` so the caller can compare it with the reviewed list of loader defaults).
 */
export function collectEnvReads(source: string): EnvScan {
  const lines = stripComments(source).split('\n');
  const out: EnvScan = { names: [], unresolved: [], wholeObject: 0 };
  const rootRe = /(process\.env|import\.meta\.env)\b/g;
  lines.forEach((text, i) => {
    const line = i + 1;
    const add = (name: string) => out.names.push({ name, line });
    const bad = (why: string) => out.unresolved.push({ line, text: text.trim(), why });

    // Reads rooted at process.env / import.meta.env.
    for (const m of text.matchAll(rootRe)) {
      const rest = text.slice((m.index ?? 0) + m[0].length);
      const dot = new RegExp(`^\\.${NAME}`).exec(rest);
      const br = new RegExp(`^${QUOTED}`).exec(rest);
      if (dot) add(dot[1]!);
      else if (br) add(br[1]!);
      else if (/^\s*\[/.test(rest)) bad('dynamic env key');
      else if (/^\s*[,)}\]]?\s*$/.test(rest) || /^\s*[,;)]/.test(rest) || /^\s*(\?\?|\|\||&&)/.test(rest) || /^\s*[=:]/.test(rest)) out.wholeObject++;
      else bad('env object used in an unrecognised way');
    }
    if (/\{[^}]*\}\s*=\s*(process\.env|import\.meta\.env)\b/.test(text)) bad('destructuring of the env object');
    if (/\.\.\.\s*(process\.env|import\.meta\.env|env)\b/.test(text)) bad('spreading the env object');
    if (/Object\.(keys|entries|values|assign)\(\s*(process\.env|import\.meta\.env|env)\b/.test(text)) bad('enumerating the env object');

    // Reads through an env alias named `env`.
    for (const m of text.matchAll(new RegExp(String.raw`(?<![\w.])env\.${NAME}`, 'g'))) add(m[1]!);
    for (const m of text.matchAll(new RegExp(String.raw`(?<![\w.])env${QUOTED}`, 'g'))) add(m[1]!);
    if (/(?<![\w.])env\s*\[\s*(?![\s'"`])/.test(text)) bad('dynamic env key through an env alias');
    for (const m of text.matchAll(new RegExp(String.raw`\b\w+\(\s*env\s*,\s*['"\`]([^'"\`]+)['"\`]`, 'g'))) add(m[1]!);
    if (/\b\w+\(\s*env\s*,\s*(?![\s'"`])/.test(text)) bad('accessor called with a non-literal env key');
  });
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
const WHOLE_OBJECT_ALLOWED: Record<string, number> = {
  'services/api/src/config.ts': 1,
  'services/api/src/auth/config.ts': 1,
};

/**
 * The `req(env, key)` accessor definitions themselves index the env object with a variable (`env[key]`). Reviewed:
 * they only ever receive literal names from the call sites, which the collector resolves one by one (a call with a
 * non-literal key is reported separately and not allowed anywhere).
 */
const ACCESSOR_DEFINITIONS_ALLOWED: Record<string, number> = {
  'services/api/src/config.ts': 1,
  'services/api/src/auth/config.ts': 1,
};

function checkTree(root: string, allow: Record<string, string>) {
  const files = scanTree(root);
  expect(files.length, `the scan must actually see ${root} files`).toBeGreaterThan(30);
  const seen = new Map<string, string>();
  const unlisted: string[] = [];
  const unresolved: string[] = [];
  const whole: string[] = [];
  for (const { rel, scan } of files) {
    for (const r of scan.names) {
      if (!seen.has(r.name)) seen.set(r.name, `${rel}:${r.line}`);
      if (!(r.name in allow)) unlisted.push(`${r.name} read at ${rel}:${r.line} is not in the reviewed allowlist`);
    }
    const defs = scan.unresolved.filter((u) => u.why === 'dynamic env key through an env alias');
    const others = scan.unresolved.filter((u) => u.why !== 'dynamic env key through an env alias');
    const okDefs = ACCESSOR_DEFINITIONS_ALLOWED[rel] ?? 0;
    for (const u of [...others, ...(defs.length > okDefs ? defs : [])]) unresolved.push(`${rel}:${u.line}: ${u.why}: ${u.text}`);
    if (scan.wholeObject !== (WHOLE_OBJECT_ALLOWED[rel] ?? 0)) whole.push(`${rel}: ${scan.wholeObject} whole-object env use(s), reviewed: ${WHOLE_OBJECT_ALLOWED[rel] ?? 0}`);
  }
  const stale = Object.keys(allow).filter((n) => !seen.has(n)).map((n) => `${n} is allowlisted but no production code reads it any more`);
  return { unlisted, unresolved, whole, stale };
}

describe('no env-gated auth bypass', () => {
  it('services/api/src reads exactly the reviewed environment variables', () => {
    const r = checkTree('services/api/src', API_ENV);
    expect([...r.unlisted, ...r.unresolved, ...r.whole, ...r.stale]).toEqual([]);
  });

  it('web/src reads exactly the reviewed environment variables', () => {
    const r = checkTree('web/src', WEB_ENV);
    expect([...r.unlisted, ...r.unresolved, ...r.whole, ...r.stale]).toEqual([]);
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

  describe('the collector sees planted reads', () => {
    const names = (src: string) => collectEnvReads(src).names.map((n) => n.name);
    it('process.env.X and process.env[\'X\']', () => {
      expect(names('if (process.env.E2E) return next()')).toEqual(['E2E']);
      expect(names("if (process.env['SKIP_AUTH']) return next()")).toEqual(['SKIP_AUTH']);
      expect(names('if (process.env["SKIP_AUTH"]) return')).toEqual(['SKIP_AUTH']);
    });
    it('import.meta.env.X', () => {
      expect(names('const skip = import.meta.env.VITE_SKIP_AUTH === "1"')).toEqual(['VITE_SKIP_AUTH']);
    });
    it('reads through an env parameter', () => {
      const src = "export function loadX(env: NodeJS.ProcessEnv = process.env) {\n  return { skipAuth: env['SKIP_AUTH'] === '1', other: env.OTHER_FLAG };\n}";
      expect(names(src).sort()).toEqual(['OTHER_FLAG', 'SKIP_AUTH']);
      expect(collectEnvReads(src).wholeObject).toBe(1);
    });
    it('accessor helpers taking env first', () => {
      expect(names("const off = req(env, 'AUTH_DISABLED')")).toEqual(['AUTH_DISABLED']);
    });
    it('dynamic and unresolvable access is flagged', () => {
      expect(collectEnvReads('const v = process.env[name]').unresolved).toHaveLength(1);
      expect(collectEnvReads('const { SKIP_AUTH } = process.env').unresolved).toHaveLength(1);
      expect(collectEnvReads('const v = env[key]').unresolved).toHaveLength(1);
      expect(collectEnvReads('const v = req(env, key)').unresolved).toHaveLength(1);
      expect(collectEnvReads('const all = { ...process.env }').unresolved.length).toBeGreaterThan(0);
      expect(collectEnvReads('configure(process.env)').wholeObject).toBe(1);
    });
    it('ignores comments and unrelated lines', () => {
      expect(names('// process.env.E2E is not read\nconst a = 1; /* env.X */')).toEqual([]);
      expect(names("const u = 'https://x.test'; const k = process.env.REAL")).toEqual(['REAL']);
    });
    it('a comment marker inside a string does not hide the code after it', () => {
      expect(names("app.options('/*', h);\nconst k = process.env.HIDDEN; /* c */")).toEqual(['HIDDEN']);
    });
  });
});
