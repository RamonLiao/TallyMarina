/**
 * Reviewed environment-variable use in production code, checked on the TypeScript syntax tree.
 *
 * Purpose: nobody can quietly add an environment flag that switches off login, session, membership or signature
 * checks. Every environment-variable NAME production code reads, and every place an environment OBJECT is used as a
 * whole, must equal a reviewed list below (both directions: unlisted fails, listed-but-gone fails as stale).
 *
 * Scope: every non-test `.ts .tsx .js .jsx .mjs .cjs` file under `services/<every workspace>/src` and `web/src`
 * (test = a `test`/`tests`/`__tests__`/`e2e` directory or a `*.test.*`/`*.spec.*` file), plus the `define` option of
 * `web/vite.config.ts`, plus the scripts of every package.json (root and workspaces) for the e2e entry point.
 *
 * How (helpers/envScan.ts): all files are parsed and bound into one ts.Program; identifiers are resolved by SYMBOL with
 * the checker, across files. Roots: `process.env` (`.`/`?.`/`['env']`), through `globalThis.process` /
 * `global.process`, `require('process')`, imports of 'process' / 'node:process', and `import.meta.env` (any access
 * form). A `process` that resolves to a local declaration (shadowing) is not the global and is not a root. Aliases
 * (full symbol tracking, to a fixpoint): bindings initialised/assigned from an env object or from `process`/
 * `import.meta`, destructuring `env` out of them, parameter defaults, parameters of functions called anywhere in the
 * scanned trees with an env object at that position, anything declared `NodeJS.ProcessEnv` / `ProcessEnv` /
 * `ImportMetaEnv`, and calls of functions that return one. Names never matter: an unrelated `env` is not an alias,
 * an env object called `cfg` is. Each occurrence of an env object is exactly one of:
 *   named read    `x.NAME`, `x?.NAME`, `x['NAME']`, x[`NAME`], a destructured key   -> name allowlist (per tree)
 *   dynamic read  `x[expr]`                                                          -> DYNAMIC_REVIEWED (file + expression)
 *   declaration   the parameter / variable name itself                               -> not a use
 *   whole-object  anything else (argument, assigned, returned, spread, destructured, `?:`/`??`/`||` operand, `in`,
 *                 `typeof`, yield/await, array/object literal, Object.* ...)         -> WHOLE_REVIEWED (file + enclosing
 *                 statement text, counted per occurrence)
 * Exception: a call `f(envObj, 'NAME')` where `f` resolves (by symbol) to a function in the trees whose body only
 * indexes that parameter with another, never reassigned, parameter (the two `req(env, key)` helpers) is a named read
 * of the literal; a non-literal key is a dynamic read; `foo.req(env, 'X')` (a method) is a whole-object use.
 * `process` / `import.meta` themselves: static members other than `env` (`process.exit`, `import.meta.url`) are not
 * env; a dynamic member (`process[k]`) is a dynamic read; any other use (`const p = process`) is a whole-object use.
 *
 * Guarantee: every occurrence of a root, and of a tracked alias, is classified, and every flow of an env object out
 * of a root or tracked alias other than a named read or such an accessor call is reported where it leaves.
 *
 * NOT seen (no claim is made about these):
 *   - a holder reached in a way the syntax does not show: `globalThis['pro' + 'cess']`, `Reflect.get(globalThis,
 *     'process')`, `eval` / `new Function`, `require(variable)`, `createRequire`, `await import('node:process')`;
 *     (`process[k]` / `process['e' + 'nv']` IS reported, as a dynamic read of process);
 *   - reads downstream of a REVIEWED whole-object entry when the object travels inside a container (`fn({ env })`,
 *     `[env]`), through `.call/.apply/.bind`, callbacks or promises, or into an untyped property: the entry is the
 *     review point and must say where the object goes;
 *   - type tracking is by the written type name (a `type E = NodeJS.ProcessEnv` alias is not followed);
 *   - code outside the listed trees: dependencies in node_modules, `scripts/` folders, test code, `index.html`, and
 *     build-time injection other than `web/vite.config.ts`'s `define` (e.g. Vite plugins, `envPrefix`, other configs);
 *   - native addons and anything not written in JS/TS.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { createScanProgram, real, scanProgram, scanSources, type EnvScan } from './helpers/envScan.js';

const repoRoot = real(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));
const toRel = (abs: string) => relative(repoRoot, abs).split(sep).join('/');

const isTestPath = (rel: string) => /\.(test|spec)\.[^/]+$/.test(rel)
  || rel.split('/').some((p) => p === 'test' || p === 'tests' || p === '__tests__' || p === 'e2e');

const SERVICES = readdirSync(join(repoRoot, 'services'))
  .filter((d) => statSync(join(repoRoot, 'services', d, 'src'), { throwIfNoEntry: false })?.isDirectory())
  .sort();
const TREES = [...SERVICES.map((s) => `services/${s}/src`), 'web/src'];
const treeOf = (rel: string) => TREES.find((t) => rel.startsWith(`${t}/`));

/** A broken walk must not pass vacuously: each tree has a floor well under today's count. */
const MIN_FILES: Record<string, number> = {
  'services/anchor-svc/src': 6, // 12 today
  'services/api/src': 60, // 96
  'services/ingestion/src': 7, // 14
  'services/rules-engine/src': 15, // 33
  'services/snapshot-svc/src': 4, // 8
  'web/src': 60, // 122
};

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name)) yield p;
  }
}

let cached: EnvScan | undefined;
/** The real trees, parsed once into one program. */
function realScan(): EnvScan {
  if (!cached) {
    const files = new Map<string, string>();
    for (const tree of TREES) for (const abs of walk(join(repoRoot, tree))) if (!isTestPath(toRel(abs))) files.set(abs, readFileSync(abs, 'utf8'));
    cached = scanProgram(createScanProgram(files), [...files.keys()], toRel);
  }
  return cached;
}

/**
 * Reviewed allowlists, per tree. Each entry: what it is and why it is not an auth / authorization / signature switch.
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

/** cli/run-ingest.ts (the `ingest` CLI, not a server; this package has no user login, session or approval). */
const INGESTION_ENV: Record<string, string> = {
  SUI_GRPC_URL: 'gRPC endpoint of the checkpoint source (default: testnet fullnode)',
  SUI_NETWORK: 'network name given to the gRPC client (default testnet)',
  EXPECTED_CHAIN_IDENTIFIER: 'network guard: REQUIRED (absent -> throws); the source refuses to scan when the chain identifier differs. Can only make ingestion stop, never skip the guard.',
  DATABASE_URL: 'REQUIRED Postgres connection string of the indexer repository',
};

const ALLOW: Record<string, Record<string, string>> = {
  'services/anchor-svc/src': {},
  'services/api/src': API_ENV,
  'services/ingestion/src': INGESTION_ENV,
  'services/rules-engine/src': {},
  'services/snapshot-svc/src': {},
  'web/src': WEB_ENV,
};

interface Reviewed { file: string; text: string; count?: number; why: string }

/**
 * Reviewed dynamic reads (file + expression). The `req(env, key)` helpers index their env parameter with their key
 * parameter; every call site passes a literal, which the scan resolves to a named read (a non-literal key would be a
 * dynamic read at the call site, which is not listed and fails).
 */
const DYNAMIC_REVIEWED: Reviewed[] = [
  { file: 'services/api/src/config.ts', text: 'env[key]', why: 'req() helper of loadConfig: every caller passes a literal key' },
  { file: 'services/api/src/auth/config.ts', text: 'env[key]', why: 'req() helper of loadAuthConfig: every caller passes a literal key' },
];

/**
 * Reviewed whole-object uses (file + enclosing statement text, one entry per occurrence unless `count`). Each says
 * where the object goes. Adding one is a security review decision: make sure every read after it is collected.
 */
const WHOLE_REVIEWED: Reviewed[] = [
  { file: 'services/api/src/config.ts', text: 'env: NodeJS.ProcessEnv = process.env', why: 'default of loadConfig(env); inside, env is only read by literal name or req(env, literal), all collected; server.ts calls loadConfig() with no argument' },
  { file: 'services/api/src/auth/config.ts', text: 'env: NodeJS.ProcessEnv = process.env', why: 'default of loadAuthConfig(env); same as above; server.ts calls loadAuthConfig() with no argument' },
];

/** Keys of `define` in web/vite.config.ts (compile-time constants injected into the bundle). None today. */
const VITE_DEFINE_REVIEWED: Record<string, string> = {};

interface Lists { allowFor: (rel: string) => Record<string, string> | undefined; dynamic: Reviewed[]; whole: Reviewed[] }
const LISTS: Lists = { allowFor: (rel) => ALLOW[treeOf(rel) ?? ''], dynamic: DYNAMIC_REVIEWED, whole: WHOLE_REVIEWED };
type Kind = 'name' | 'dynamic' | 'whole' | 'stale';
interface Problem { kind: Kind; msg: string }

/**
 * Compares a scan with the reviewed lists. `files` limits the reviewed entries considered (single-file checks);
 * name staleness is checked only on a full scan (`files` absent) with `stale`.
 */
function compare(scan: EnvScan, lists: Lists, opts: { stale: boolean; files?: string[] }): Problem[] {
  const problems: Problem[] = [];
  const unlisted = new Map<string, string[]>();
  for (const r of scan.names) {
    const allow = lists.allowFor(r.file);
    if (!allow || !Object.hasOwn(allow, r.name)) unlisted.set(r.name, [...(unlisted.get(r.name) ?? []), `${r.file}:${r.line}`]);
  }
  for (const [n, at] of unlisted) problems.push({ kind: 'name', msg: `${n} is not on the reviewed allowlist; read at ${at.join(', ')}` });
  if (opts.stale && !opts.files) {
    for (const tree of TREES) {
      const seen = new Set(scan.names.filter((r) => treeOf(r.file) === tree).map((r) => r.name));
      for (const n of Object.keys(lists.allowFor(`${tree}/x`) ?? {})) if (!seen.has(n)) problems.push({ kind: 'stale', msg: `${n} is allowlisted for ${tree} but no production code reads it any more` });
    }
  }
  const inScope = (file: string) => !opts.files || opts.files.includes(file);
  for (const [kind, seen, reviewed] of [['dynamic', scan.dynamic, lists.dynamic], ['whole', scan.whole, lists.whole]] as const) {
    const observed = new Map<string, number[]>();
    for (const o of seen) observed.set(`${o.file} :: ${o.text}`, [...(observed.get(`${o.file} :: ${o.text}`) ?? []), o.line]);
    const expected = new Map<string, number>();
    for (const e of reviewed) if (inScope(e.file)) expected.set(`${e.file} :: ${e.text}`, (expected.get(`${e.file} :: ${e.text}`) ?? 0) + (e.count ?? 1));
    for (const [key, lines] of observed) {
      const want = expected.get(key) ?? 0;
      if (lines.length > want) problems.push({ kind, msg: `unreviewed ${kind === 'dynamic' ? 'dynamic env read' : 'whole env-object use'} (${lines.length} seen, ${want} reviewed) at lines ${lines.join(', ')}: ${key}` });
      else if (opts.stale && lines.length < want) problems.push({ kind: 'stale', msg: `reviewed ${kind} entry occurs ${lines.length} times, ${want} reviewed: ${key}` });
    }
    if (opts.stale) for (const [key, want] of expected) if (!observed.has(key)) problems.push({ kind: 'stale', msg: `reviewed ${kind} entry (x${want}) no longer exists: ${key}` });
  }
  return problems;
}
const msgs = (ps: Problem[]) => ps.map((p) => `[${p.kind}] ${p.msg}`);

/** Keys of every `define` option in a vite config text (a non-literal define is reported as such). */
function viteDefineKeys(text: string): string[] {
  const sf = ts.createSourceFile('vite.config.ts', text, ts.ScriptTarget.ES2022, true);
  const unquote = (s: string) => s.replace(/^['"`]|['"`]$/g, '');
  const keys: string[] = [];
  const visit = (n: ts.Node): void => {
    if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n) || ts.isMethodDeclaration(n)) && unquote(n.name.getText()) === 'define') {
      const init = ts.isPropertyAssignment(n) ? n.initializer : undefined;
      if (init && ts.isObjectLiteralExpression(init)) {
        for (const p of init.properties) keys.push(p.name ? unquote(p.name.getText()) : `<non-literal define member: ${p.getText()}>`);
      } else keys.push(`<non-literal define: ${n.getText()}>`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return keys;
}

describe('no env-gated auth bypass', () => {
  it('scans every services/*/src workspace and web/src, each with a sane number of files', () => {
    const workspaces = (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { workspaces: string[] }).workspaces;
    expect(workspaces.filter((w) => w.startsWith('services/')).map((w) => `${w}/src`).sort()).toEqual(TREES.filter((t) => t.startsWith('services/')));
    expect(Object.keys(MIN_FILES).sort(), 'every tree needs a file floor and an allowlist').toEqual([...TREES].sort());
    expect(Object.keys(ALLOW).sort()).toEqual([...TREES].sort());
    const files = realScan().files;
    for (const tree of TREES) expect(files.filter((f) => treeOf(f) === tree).length, `files seen in ${tree}`).toBeGreaterThanOrEqual(MIN_FILES[tree]!);
    expect(files.filter((f) => !treeOf(f) || isTestPath(f))).toEqual([]);
  });

  it.each(TREES)('%s reads exactly the reviewed environment variable names', (tree) => {
    const scan = realScan();
    const own = (r: { file: string }) => treeOf(r.file) === tree;
    const problems = compare({ ...scan, names: scan.names.filter(own), dynamic: [], whole: [] }, LISTS, { stale: false });
    const seen = new Set(scan.names.filter(own).map((r) => r.name));
    expect(msgs(problems)).toEqual([]);
    expect([...seen].sort(), `names read in ${tree} vs its allowlist`).toEqual(Object.keys(ALLOW[tree]!).sort());
  });

  it('dynamic reads and whole env-object uses equal the reviewed lists (both directions, per occurrence)', () => {
    expect(msgs(compare(realScan(), LISTS, { stale: true }))).toEqual([]);
  });

  it('removing a reviewed entry of each kind fails the real-tree scan; a non-existent entry fails as stale', () => {
    const scan = realScan();
    const noName = { ...API_ENV };
    delete noName.GOOGLE_CLIENT_ID;
    const cases: Array<[Lists, Kind, string]> = [
      [{ ...LISTS, allowFor: (rel) => (treeOf(rel) === 'services/api/src' ? noName : LISTS.allowFor(rel)) }, 'name', 'GOOGLE_CLIENT_ID is not on the reviewed allowlist; read at services/api/src/auth/config.ts:'],
      [{ ...LISTS, dynamic: DYNAMIC_REVIEWED.slice(1) }, 'dynamic', 'services/api/src/config.ts :: env[key]'],
      [{ ...LISTS, whole: WHOLE_REVIEWED.slice(1) }, 'whole', 'services/api/src/config.ts :: env: NodeJS.ProcessEnv = process.env'],
      [{ ...LISTS, allowFor: (rel) => ({ ...LISTS.allowFor(rel), NOT_READ_ANYWHERE: 'planted' }) }, 'stale', 'NOT_READ_ANYWHERE is allowlisted'],
      [{ ...LISTS, dynamic: [...DYNAMIC_REVIEWED, { file: 'services/api/src/config.ts', text: 'env[other]', why: 'planted' }] }, 'stale', 'env[other]'],
      [{ ...LISTS, whole: [...WHOLE_REVIEWED, { file: 'services/api/src/config.ts', text: 'return env;', why: 'planted' }] }, 'stale', 'return env;'],
      [{ ...LISTS, whole: [...WHOLE_REVIEWED, { ...WHOLE_REVIEWED[0]! }] }, 'stale', 'occurs 1 times, 2 reviewed'],
    ];
    for (const [lists, kind, text] of cases) {
      const hits = compare(scan, lists, { stale: true }).filter((p) => p.kind === kind && p.msg.includes(text));
      expect(hits.length, `${kind}: ${text}`).toBeGreaterThan(0);
    }
  });

  it('web/vite.config.ts injects no unreviewed `define` constant', () => {
    expect(viteDefineKeys(readFileSync(join(repoRoot, 'web/vite.config.ts'), 'utf8')).sort()).toEqual(Object.keys(VITE_DEFINE_REVIEWED).sort());
    // the reader is not blind: a planted define is found, and a computed one is reported as non-literal
    expect(viteDefineKeys("export default defineConfig({ define: { 'import.meta.env.VITE_SKIP_AUTH': '\"1\"', __X__: 1 } })")).toEqual(['import.meta.env.VITE_SKIP_AUTH', '__X__']);
    expect(viteDefineKeys('export default defineConfig({ define: makeDefines() })')[0]).toMatch(/^<non-literal define/);
  });

  it('production start/build/dev scripts in every package.json never reference the e2e entry point', () => {
    const root = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { workspaces: string[] };
    const manifests = ['package.json', ...root.workspaces.map((w) => `${w}/package.json`)];
    expect(manifests.length).toBeGreaterThanOrEqual(7);
    const offenders: string[] = [];
    for (const m of manifests) {
      const scripts = (JSON.parse(readFileSync(join(repoRoot, m), 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
      for (const [name, cmd] of Object.entries(scripts)) if (cmd.includes('test/e2e')) offenders.push(`${m} script "${name}": ${cmd}`);
    }
    expect(offenders).toEqual([]);
  });

  describe('mutation on a copy of the real services/api/src/auth/config.ts', () => {
    const rel = 'services/api/src/auth/config.ts';
    const text = readFileSync(join(repoRoot, rel), 'utf8');
    const anchor = '  return { googleClientId';
    const plant = (line: string) => {
      expect(text.includes(anchor), 'anchor line inside loadAuthConfig').toBe(true);
      return text.replace(anchor, `  ${line}\n${anchor}`);
    };
    const check = (src: string) => compare(scanSources({ [rel]: src }), LISTS, { stale: true, files: [rel] });
    it('the unmodified text is clean', () => { expect(msgs(check(text))).toEqual([]); });
    it.each([
      ['const flags = makeFlags(env);', 'whole', 'const flags = makeFlags(env);'],
      ['const cfg2 = env; void cfg2.SKIP_AUTH;', 'whole', 'const cfg2 = env;'],
      ['const cfg2 = env; void cfg2.SKIP_AUTH;', 'name', 'SKIP_AUTH'],
      ['helper(flag ? env : undefined);', 'whole', 'helper(flag ? env : undefined);'],
    ] as const)('planted %j is reported (%s)', (line, kind, needle) => {
      expect(check(plant(line)).filter((p) => p.kind === kind && p.msg.includes(needle)).length).toBeGreaterThan(0);
    });
  });

  describe('the collector on planted source', () => {
    const DECL = 'env: NodeJS.ProcessEnv = process.env';
    const REQ = 'function req(env: NodeJS.ProcessEnv, key: string): string { const v = env[key]; if (!v) throw new Error(key); return v; }';
    const PROBE_LISTS: Lists = {
      allowFor: () => ({ GOOGLE_CLIENT_ID: 'probe' }),
      dynamic: [{ file: 'probe.ts', text: 'env[key]', why: 'probe accessor' }],
      whole: [{ file: 'probe.ts', text: DECL, why: 'probe loader default' }],
    };
    const kinds = (src: string, file = 'probe.ts') => [...new Set(compare(scanSources({ [file]: src }), PROBE_LISTS, { stale: false }).map((p) => p.kind))].sort();
    /** Inside a loader like the real ones (plus the reviewed accessor); async generator so `await` / `yield` parse. */
    const L = (body: string) => `${REQ}\nasync function* load(${DECL}) {\n${body}\n}`;

    it.each([
      ['process.env.E2E', 'name'],
      ["process.env['SKIP_AUTH']", 'name'],
      ['import.meta.env.VITE_SKIP_AUTH', 'name'],
      ['process?.env.SKIP_AUTH', 'name'],
      ['globalThis.process?.env?.SKIP_AUTH', 'name'],
      ['global.process.env.SKIP_AUTH', 'name'],
      ['process["env"].SKIP_AUTH', 'name'],
      ["import.meta['env'].SKIP_AUTH", 'name'],
      ['const p = process; p.env.SKIP_AUTH', 'name'],
      ['const { env: e } = process; e.SKIP_AUTH', 'name'],
      ['const { env } = process; env.SKIP_AUTH', 'name'],
      ['process.env[name]', 'dynamic'],
      ["process['e' + 'nv']", 'dynamic'],
      ['const { SKIP_AUTH } = process.env', 'whole'],
      ['const { SKIP_AUTH } = process.env', 'name'],
      ['const e2 = process.env; e2.SKIP_AUTH', 'whole'],
      ['const e2 = process.env; e2.SKIP_AUTH', 'name'],
      ["import { env as cfg } from 'node:process'; cfg.SKIP_AUTH", 'name'],
      ["const cfg = require('process').env; cfg.SKIP_AUTH", 'name'],
      [L("env['SKIP_AUTH']"), 'name'],
      [L('const flags = makeFlags(env);'), 'whole'],
      [L('const cfg2 = env; void cfg2.SKIP_AUTH;'), 'whole'],
      [L('const cfg2 = env; void cfg2.SKIP_AUTH;'), 'name'],
      [L('return env;'), 'whole'],
      [L('const { SKIP_AUTH } = env;'), 'whole'],
      [L('helper({ ...env })'), 'whole'],
      [L('parseMemory(env)'), 'whole'],
      [L('Object.keys(env)'), 'whole'],
      [L('helper(flag ? env : undefined)'), 'whole'],
      [L('return cond ? env : {};'), 'whole'],
      [L('const x = cond ? env : other; x.SKIP_AUTH'), 'whole'],
      [L('const x = cond ? env : other; x.SKIP_AUTH'), 'name'],
      [L('switch (v) { case env: }'), 'whole'],
      [L('fn(a, env)'), 'whole'],
      [L('fn({ env })'), 'whole'],
      [L('fn({ e: env })'), 'whole'],
      [L('[env]'), 'whole'],
      [L('(env as Record<string,string>).SKIP_AUTH'), 'name'],
      [L('env!.SKIP_AUTH'), 'name'],
      [L('x ??= env'), 'whole'],
      [L('this.env = env'), 'whole'],
      [L('yield env'), 'whole'],
      [L('await f(env)'), 'whole'],
      [L('`${env}`'), 'whole'],
      [L('typeof env'), 'whole'],
      [L("'SKIP_AUTH' in env"), 'whole'],
      [L('() => env'), 'whole'],
      [L('function inner(env2 = env) { return env2.SKIP_AUTH }'), 'whole'],
      [L('function inner(env2 = env) { return env2.SKIP_AUTH }'), 'name'],
      [L("foo.req(env, 'GOOGLE_CLIENT_ID')"), 'whole'],
      [L('req(env, someKey)'), 'dynamic'],
      [`${REQ.replace('function req', 'function get')}\nget(process.env, 'SKIP_AUTH')`, 'name'],
      ["function req(env: NodeJS.ProcessEnv, key: string) { return send(env, key) }\nreq(process.env, 'GOOGLE_CLIENT_ID')", 'whole'],
      ["const r = /^\\/*'/; process.env.SKIP_AUTH", 'name'],
      ['function helper(cfg: NodeJS.ProcessEnv) { return cfg.SKIP_AUTH } helper(process.env)', 'name'],
      ['function helper(cfg: NodeJS.ProcessEnv) { return cfg.SKIP_AUTH } helper(process.env)', 'whole'],
      ['function helper(cfg) { return cfg.SKIP_AUTH } helper(process.env)', 'name'],
      ['function getEnv() { return process.env } getEnv().SKIP_AUTH', 'name'],
      ['interface O { e: NodeJS.ProcessEnv } function f(o: O) { return o.e.SKIP_AUTH }', 'name'],
      ['function load(env = process.env) {}', 'whole'],
    ] as const)('reports %j as %s', (src, kind) => {
      expect(kinds(src)).toContain(kind);
    });

    it('JSX text with an apostrophe does not hide a read', () => {
      expect(kinds("const j = <p>Don't {import.meta.env.VITE_SKIP_AUTH}</p>;", 'probe.tsx')).toEqual(['name']);
    });

    it('a helper in another file that receives a root under another name is followed by symbol', () => {
      const s = scanSources({
        'a.ts': 'export function helper(cfg: Record<string, string | undefined>) { return cfg.SKIP_AUTH; }',
        'b.ts': "import { helper as h } from './a.js';\nh(process.env);",
      });
      expect(s.names.map((r) => `${r.file}:${r.name}`)).toEqual(['a.ts:SKIP_AUTH']);
      expect(s.whole.map((r) => `${r.file}:${r.text}`)).toEqual(['b.ts:h(process.env);']);
    });

    it('a reviewed loader declaration and the reviewed accessor are clean; without the entries they are reported', () => {
      expect(kinds(`function load(${DECL}) {}`)).toEqual([]);
      expect(kinds(L("req(env, 'GOOGLE_CLIENT_ID')"))).toEqual([]);
      const bare = compare(scanSources({ 'probe.ts': L("req(env, 'GOOGLE_CLIENT_ID')") }), { ...PROBE_LISTS, dynamic: [], whole: [] }, { stale: false });
      expect([...new Set(bare.map((p) => p.kind))].sort()).toEqual(['dynamic', 'whole']);
    });

    it.each([
      ["const s = 'process.env.SKIP_AUTH';"],
      ['// process.env.SKIP_AUTH'],
      ['/* process.env.SKIP_AUTH */'],
      ['const t = `process.env.SKIP_AUTH`;'],
      ['const r = /process\\.env/;'],
      ['const environment = 1; const envelope = environment; foo(envelope, environment);'],
      ['process.environment; process.exit(0); process.argv.slice(2);'],
      ['const u = new URL("x", import.meta.url).href;'],
      ['cfg.env.X; req.env; call(cfg.env);'],
      ["const o = { env: 'prod' };"],
      ['items.map(env => env.name)'],
      ['function f(env) { return env.name }'],
      ['function f(env: RawEnvelope) { return env.rawJson } for (const env of txs) use(env);'],
      ['const process = { env: { A: 1 } }; process.env.A; call(process.env);'],
      ['function f(process: { env: Record<string, string> }) { return process.env.A }'],
    ])('does not report %j', (src) => { expect(kinds(src)).toEqual([]); });

    it('does not report JSX attributes named env', () => {
      expect(kinds('const j = <Foo env={x} />;', 'probe.tsx')).toEqual([]);
    });
  });
});
