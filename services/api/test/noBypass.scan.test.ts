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
 * Mode-flag-looking names (exact names VITEST, NODE_ENV, DEV, PROD, MODE, SSR; plus any name CONTAINING, anywhere and in
 * any case, DEV / TEST / E2E / DEBUG / MOCK / BYPASS / SKIP / DISABLE / INSECURE): never accepted by NAME. Every read of
 * such a name is reviewed per file + name + number of reads, and the scan must equal MODE_FLAG_REVIEWED exactly (an
 * extra read in another file or in the same file, a moved or removed read: all fail). Each entry says what that read
 * actually does. The rule is deliberately over-inclusive: an innocent name (DEVICE, LATEST_BLOCK, ATTESTATION_TTL) lands
 * on the list too, which only means "looks like a mode flag, so each read is reviewed one by one", not that it is a
 * switch; the price is extra entries, never a missed flag. It is a count, not a proof: a reviewed read can still grow
 * new meaning if the code around it changes. A name that merely ends in a word, such as `TRIAGE_MEMORY_MODE`, does not
 * look like one by this rule (only the exact name MODE does).
 *
 * Excluded files: a test-path file is not scanned, so a production file that imports one would hide its env reads.
 * Every relative specifier of a scanned file (`import`/`export … from`, `import x = require()`, `import('…')`,
 * `require('…')`, string or plain template literal) is resolved (extension omitted, `index`, `./x.js` for `x.ts`) and
 * must not land on a test-path file, other than EXCLUDED_IMPORT_REVIEWED (file + target; empty today). The failure
 * names the file, the line and the excluded target.
 *
 * NOT seen (no claim is made about these):
 *   - a holder reached in a way the syntax does not show: `globalThis['pro' + 'cess']`, `Reflect.get(globalThis,
 *     'process')`, `eval` / `new Function`, `require(variable)`, `createRequire`, `await import('node:process')`;
 *     (`process[k]` / `process['e' + 'nv']` IS reported, as a dynamic read of process);
 *   - reads downstream of a REVIEWED whole-object entry when the object travels inside a container (`fn({ env })`,
 *     `[env]`), through `.call/.apply/.bind`, callbacks or promises, or into an untyped property: the entry is the
 *     review point and must say where the object goes;
 *   - type tracking is by the written type name (a `type E = NodeJS.ProcessEnv` alias is not followed);
 *   - imports that are not a literal relative specifier: `import(variable)`, `require(a + b)`, `import.meta.glob`,
 *     `new URL('./e2e/x', import.meta.url)`, path aliases and package names (an excluded file reached through a
 *     workspace package or an alias is not seen); an import of an excluded file that is itself imported only from
 *     another excluded file is fine by design (excluded files are not scanned);
 *   - a mode flag read that is reached through an alias the scan does not follow (same limits as above), and a flag
 *     whose name carries none of the marker words;
 *   - code outside the listed trees: dependencies in node_modules, `scripts/` folders, test code, `index.html`, and
 *     build-time injection other than `web/vite.config.ts`'s `define` (e.g. Vite plugins, `envPrefix`, other configs);
 *   - native addons and anything not written in JS/TS.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { createScanProgram, real, resolveRelative, scanProgram, scanSources, type EnvScan } from './helpers/envScan.js';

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
  // loadConfig (config.ts): deployment configuration
  PORT: 'listen port',
  DB_PATH: 'sqlite file path',
  SUI_NETWORK: 'chain network name',
  SUI_GRPC_URL: 'chain gRPC endpoint',
  ANCHOR_PACKAGE_ID: 'anchor Move package id',
  ANCHOR_ORIGINAL_PACKAGE_ID: 'anchor Move original package id',
  ENTITY_ID: 'demo company id seeded at start',
  ENOKI_SPONSOR_KEY: 'Enoki private key that only pays gas for server-built chain transactions (chain/enokiSponsor.ts). Absent -> chain writes answer 503; it authenticates nothing and never signs: the sender signature is the user\'s own.',
  CHAIN_TX_TTL_SECONDS: 'how long an unsigned or unconfirmed sponsored-transaction record is kept before it is written off as NOT_LANDED; bookkeeping only (the chain, not the record, decides outcomes)',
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
 * Names that look like "this is a test / dev / debug build" flags. They are the usual way to hide a bypass, so every
 * read is reviewed per FILE + NAME + number of reads (not by name): a second read of an already-listed name anywhere
 * else, or one more read in the same file, fails. Such a name never passes through the name allowlists above.
 */
const MODE_FLAG_NAMES = new Set(['VITEST', 'NODE_ENV', 'DEV', 'PROD', 'MODE', 'SSR']);
/**
 * Substring, any position, any case. Over-inclusive on purpose (DEVICE, LATEST_BLOCK match): the cost is a few extra
 * reviewed entries, whereas a word-boundary rule misses TESTMODE / ISTEST / DEV2_LOGIN.
 */
const MODE_FLAG_PATTERN = /DEV|TEST|E2E|DEBUG|MOCK|BYPASS|SKIP|DISABLE|INSECURE/i;
const isModeFlag = (name: string) => MODE_FLAG_NAMES.has(name.toUpperCase()) || MODE_FLAG_PATTERN.test(name);

interface ModeRead { file: string; name: string; count?: number; why: string }
/**
 * Reviewed reads of mode-flag-looking names, one entry per file + name (+ count). `why` must say what the read actually
 * does. A read that can affect login, session, membership or signature checking is a defect to remove, not an entry.
 */
const MODE_FLAG_REVIEWED: ModeRead[] = [
  { file: 'services/api/src/app.ts', name: 'VITEST', why: 'Fastify({ logger: process.env.VITEST === undefined }): turns the request logger off under vitest. Logging only; the access and signature hooks are installed on the next lines unconditionally.' },
  { file: 'web/src/workspaces/export/ExportWorkspace.tsx', name: 'DEV', why: 'import.meta.env.DEV (Vite built-in) shows a demo-constant notice in the Export workspace. Rendering only; no sign-in, session or signing code is behind it.' },
];

/**
 * Reviewed imports of an excluded (test) file from a production file: file + the excluded file it reaches. Empty on
 * purpose: production code must not import test code (a flag read there would be invisible to this scan).
 */
interface ReviewedImport { file: string; to: string; why: string }
const EXCLUDED_IMPORT_REVIEWED: ReviewedImport[] = [];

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

interface Lists { allowFor: (rel: string) => Record<string, string> | undefined; dynamic: Reviewed[]; whole: Reviewed[]; modes: ModeRead[] }
const LISTS: Lists = { allowFor: (rel) => ALLOW[treeOf(rel) ?? ''], dynamic: DYNAMIC_REVIEWED, whole: WHOLE_REVIEWED, modes: MODE_FLAG_REVIEWED };
type Kind = 'name' | 'dynamic' | 'whole' | 'stale' | 'import';
interface Problem { kind: Kind; msg: string }

/**
 * Compares a scan with the reviewed lists. `files` limits the reviewed entries considered (single-file checks);
 * name staleness is checked only on a full scan (`files` absent) with `stale`.
 */
function compare(scan: EnvScan, lists: Lists, opts: { stale: boolean; files?: string[] }): Problem[] {
  const problems: Problem[] = [];
  const unlisted = new Map<string, string[]>();
  const modeSeen = new Map<string, number[]>();
  for (const r of scan.names) {
    if (isModeFlag(r.name)) { modeSeen.set(`${r.file} :: ${r.name}`, [...(modeSeen.get(`${r.file} :: ${r.name}`) ?? []), r.line]); continue; }
    const allow = lists.allowFor(r.file);
    if (!allow || !Object.hasOwn(allow, r.name)) unlisted.set(r.name, [...(unlisted.get(r.name) ?? []), `${r.file}:${r.line}`]);
  }
  for (const [n, at] of unlisted) problems.push({ kind: 'name', msg: `${n} is not on the reviewed allowlist; read at ${at.join(', ')}` });
  if (opts.stale && !opts.files) {
    for (const tree of TREES) {
      const seen = new Set(scan.names.filter((r) => treeOf(r.file) === tree && !isModeFlag(r.name)).map((r) => r.name));
      for (const n of Object.keys(lists.allowFor(`${tree}/x`) ?? {})) if (!seen.has(n)) problems.push({ kind: 'stale', msg: `${n} is allowlisted for ${tree} but no production code reads it any more` });
    }
  }
  const inScope = (file: string) => !opts.files || opts.files.includes(file);
  // mode flags: file + name + number of reads, both directions (kind 'name': they are name-level violations)
  const modeWant = new Map<string, number>();
  for (const e of lists.modes) if (inScope(e.file)) modeWant.set(`${e.file} :: ${e.name}`, (modeWant.get(`${e.file} :: ${e.name}`) ?? 0) + (e.count ?? 1));
  for (const [key, lines] of modeSeen) {
    const want = modeWant.get(key) ?? 0;
    if (lines.length > want) problems.push({ kind: 'name', msg: `mode flag read not reviewed (${lines.length} seen, ${want} reviewed) at lines ${lines.join(', ')}: ${key}` });
    else if (opts.stale && lines.length < want) problems.push({ kind: 'stale', msg: `reviewed mode flag is read ${lines.length} times, ${want} reviewed: ${key}` });
  }
  if (opts.stale) for (const [key, want] of modeWant) if (!modeSeen.has(key)) problems.push({ kind: 'stale', msg: `reviewed mode flag read (x${want}) no longer exists: ${key}` });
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

/** Paths scanned code must not import: the test-path rule applied to the file an import resolves to. */
function excludedImports(scan: EnvScan, exists: (rel: string) => boolean): Array<{ file: string; line: number; to: string }> {
  const hits: Array<{ file: string; line: number; to: string }> = [];
  for (const i of scan.imports) for (const to of resolveRelative(i.file, i.spec, exists)) if (isTestPath(to)) hits.push({ file: i.file, line: i.line, to });
  return hits;
}
/** Both directions: an import of an excluded file that is not reviewed fails (with file, line, target), a reviewed one that is gone fails. */
function compareImports(scan: EnvScan, exists: (rel: string) => boolean, reviewed: ReviewedImport[]): Problem[] {
  const problems: Problem[] = [];
  const hits = excludedImports(scan, exists);
  const keyOf = (file: string, to: string) => `${file} -> ${to}`;
  const want = new Set(reviewed.map((r) => keyOf(r.file, r.to)));
  for (const h of hits) if (!want.has(keyOf(h.file, h.to))) problems.push({ kind: 'import', msg: `${h.file}:${h.line} imports the excluded (test) file ${h.to}; its env reads are not scanned` });
  const got = new Set(hits.map((h) => keyOf(h.file, h.to)));
  for (const k of want) if (!got.has(k)) problems.push({ kind: 'stale', msg: `reviewed import of an excluded file no longer exists: ${k}` });
  return problems;
}
const realExists = (rel: string) => statSync(join(repoRoot, rel), { throwIfNoEntry: false })?.isFile() === true;
/** In-memory version of the real run: excluded files exist for resolution but are not scanned, like realScan(). */
function importProblems(sources: Record<string, string>, reviewed: ReviewedImport[] = []): Problem[] {
  const scanned = Object.fromEntries(Object.entries(sources).filter(([rel]) => !isTestPath(rel)));
  return compareImports(scanSources(scanned), (rel) => Object.hasOwn(sources, rel), reviewed);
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
    const seen = new Set(scan.names.filter((r) => own(r) && !isModeFlag(r.name)).map((r) => r.name));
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
      [{ ...LISTS, modes: MODE_FLAG_REVIEWED.slice(1) }, 'name', 'services/api/src/app.ts :: VITEST'],
      [{ ...LISTS, modes: [...MODE_FLAG_REVIEWED, { file: 'services/api/src/app.ts', name: 'NODE_ENV', why: 'planted' }] }, 'stale', 'services/api/src/app.ts :: NODE_ENV'],
      [{ ...LISTS, modes: [{ ...MODE_FLAG_REVIEWED[0]!, count: 2 }, ...MODE_FLAG_REVIEWED.slice(1)] }, 'stale', 'is read 1 times, 2 reviewed'],
    ];
    for (const [lists, kind, text] of cases) {
      const hits = compare(scan, lists, { stale: true }).filter((p) => p.kind === kind && p.msg.includes(text));
      expect(hits.length, `${kind}: ${text}`).toBeGreaterThan(0);
    }
  });

  it('mode flags are read exactly where the reviewed list says (file + name + number of reads, both directions)', () => {
    const seen = new Map<string, number>();
    for (const r of realScan().names) if (isModeFlag(r.name)) seen.set(`${r.file} :: ${r.name}`, (seen.get(`${r.file} :: ${r.name}`) ?? 0) + 1);
    const want = new Map<string, number>();
    for (const e of MODE_FLAG_REVIEWED) want.set(`${e.file} :: ${e.name}`, (want.get(`${e.file} :: ${e.name}`) ?? 0) + (e.count ?? 1));
    expect([...seen].sort()).toEqual([...want].sort());
    for (const e of MODE_FLAG_REVIEWED) expect(isModeFlag(e.name), `${e.name} is a mode flag`).toBe(true);
  });

  it('no production file imports an excluded (test) file, other than the reviewed list', () => {
    expect(msgs(compareImports(realScan(), realExists, EXCLUDED_IMPORT_REVIEWED))).toEqual([]);
    expect(realScan().imports.length, 'the import collector sees the real trees').toBeGreaterThan(100);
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
      modes: [],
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
  describe('mode flags on planted source', () => {
    const APP = 'services/api/src/app.ts';
    const lists = (allow: Record<string, string> = {}): Lists => ({
      allowFor: () => allow, dynamic: [], whole: [], modes: [{ file: APP, name: 'VITEST', why: 'probe' }],
    });
    const run = (sources: Record<string, string>, allow?: Record<string, string>) => msgs(compare(scanSources(sources), lists(allow), { stale: true }));
    const READ = 'export const logger = process.env.VITEST === undefined;';

    it('the reviewed read alone is clean', () => { expect(run({ [APP]: READ })).toEqual([]); });
    it.each([
      ['the same flag read in a second file', { [APP]: READ, 'services/api/src/hook.ts': 'export const ok = () => { if (process.env.VITEST) return true; return false; };' }, 'hook.ts :: VITEST'],
      ['one more read of the flag in the same file', { [APP]: `${READ}\nexport const again = process.env.VITEST;` }, '2 seen, 1 reviewed'],
      ['import.meta.env.DEV used to skip sign-in', { [APP]: READ, 'web/src/auth.ts': 'export function gate() { if (import.meta.env.DEV) skipSignIn(); }' }, 'web/src/auth.ts :: DEV'],
      ['a flag whose name only contains a marker word', { [APP]: READ, 'services/api/src/x.ts': 'export const d = process.env.AUTH_DISABLE_CHECK;' }, 'x.ts :: AUTH_DISABLE_CHECK'],
      ['NODE_ENV read', { [APP]: READ, 'services/api/src/x.ts': "export const p = process.env['NODE_ENV'] === 'production';" }, 'x.ts :: NODE_ENV'],
    ] as const)('%s is reported', (_label, sources, needle) => {
      expect(run({ ...sources }).filter((m) => m.startsWith('[name]') && m.includes(needle)).length).toBeGreaterThan(0);
    });
    it('the name allowlist does not launder a mode flag', () => {
      const out = run({ [APP]: READ, 'services/api/src/x.ts': 'export const d = process.env.AUTH_DISABLE_CHECK;' }, { AUTH_DISABLE_CHECK: 'listed by name' });
      expect(out.filter((m) => m.includes('x.ts :: AUTH_DISABLE_CHECK')).length).toBeGreaterThan(0);
    });
    it('a reviewed read that disappeared is stale', () => {
      expect(run({ [APP]: 'export const logger = true;' }).filter((m) => m.startsWith('[stale]') && m.includes('VITEST'))).toHaveLength(1);
    });
    it('names that do not look like mode flags are not reported', () => {
      const allow = { PORT: 'x', TRIAGE_MEMORY_MODE: 'x', PRODUCT_NAME: 'x', DB_PATH: 'x', VITE_API_BASE_URL: 'x' };
      const src = 'export const a = [process.env.PORT, process.env.TRIAGE_MEMORY_MODE, process.env.PRODUCT_NAME, process.env.DB_PATH, import.meta.env.VITE_API_BASE_URL];';
      expect(msgs(compare(scanSources({ [APP]: READ, 'services/api/src/x.ts': src }), lists(allow), { stale: false }))).toEqual([]);
    });
    it('a compound DEV name listed by name once and read again in another file is reported', () => {
      const out = run({
        [APP]: READ,
        'web/src/a.ts': 'export const a = import.meta.env.VITE_DEV_LOGIN;',
        'web/src/auth/b.ts': 'export const b = import.meta.env.VITE_DEV_LOGIN;',
      }, { VITE_DEV_LOGIN: 'listed by name' });
      expect(out.filter((m) => m.startsWith('[name]') && m.includes('web/src/auth/b.ts :: VITE_DEV_LOGIN')).length).toBeGreaterThan(0);
    });
    it('TESTMODE listed by name once and read again in another file is reported', () => {
      const out = run({
        [APP]: READ,
        'services/api/src/a.ts': 'export const a = process.env.TESTMODE;',
        'services/api/src/auth/b.ts': 'export const b = process.env.TESTMODE;',
      }, { TESTMODE: 'listed by name' });
      expect(out.filter((m) => m.startsWith('[name]') && m.includes('services/api/src/auth/b.ts :: TESTMODE')).length).toBeGreaterThan(0);
    });
    it('mode flag classification', () => {
      for (const n of ['VITEST', 'NODE_ENV', 'DEV', 'PROD', 'MODE', 'SSR', 'VITE_E2E', 'x_test', 'DEBUG', 'USE_MOCK_AUTH', 'BYPASS', 'SKIP_AUTH', 'DISABLE_X', 'ALLOW_INSECURE',
        'VITE_DEV_LOGIN', 'DEV_AUTH', 'IS_DEV', 'VITE_TEST_MODE', 'TESTMODE', 'ISTEST', 'AUTHTEST', 'TEST1', 'DEV2_LOGIN', 'VITE_DEVLOGIN', 'devLogin', 'skipAuth',
        'ATTESTATION_TTL', 'LATEST_BLOCK', 'DEVICE', 'CONTEST_ID', 'DEVELOPER_PORTAL_URL']) expect(isModeFlag(n), n).toBe(true);
      for (const n of ['PORT', 'TRIAGE_MEMORY_MODE', 'PRODUCT_NAME', 'SSRF_GUARD_URL', 'DB_PATH']) expect(isModeFlag(n), n).toBe(false);
    });
  });

  describe('imports of excluded files on planted source', () => {
    const A = 'services/api/src/a.ts';
    const EXCLUDED = 'services/api/src/e2e/mode.ts';
    const MODE_SRC = 'export const e2e = process.env.VITE_E2E;';
    it('a production file importing a file under e2e/ is reported with file, line and target', () => {
      const out = msgs(importProblems({ [A]: "import { x } from './y.js';\nimport { e2e } from './e2e/mode';", [EXCLUDED]: MODE_SRC }));
      expect(out).toEqual([`[import] ${A}:2 imports the excluded (test) file ${EXCLUDED}; its env reads are not scanned`]);
    });
    it('a specifier ending in .js that is really an excluded .ts is reported', () => {
      const out = msgs(importProblems({ [A]: "import { f } from './__tests__/fx.js';", 'services/api/src/__tests__/fx.ts': MODE_SRC }));
      expect(out.join('\n')).toContain('services/api/src/__tests__/fx.ts');
    });
    it.each([
      ['dynamic import', "export async function g() { return import('./e2e/mode'); }"],
      ['dynamic import of a template literal', 'export async function g() { return import(`./e2e/mode.js`); }'],
      ['require', "const m = require('./e2e/mode');"],
      ['re-export all', "export * from './e2e/mode.js';"],
      ['named re-export', "export { e2e } from './e2e/mode';"],
      ['import-equals', "import m = require('./e2e/mode');"],
      ['side-effect import', "import './e2e/mode';"],
      ['type-only import', "import type { T } from './e2e/mode';"],
      ['directory with an index file', "import './e2e';"],
      ['a *.test.* file', "import './helper.test.js';"],
      ['a parent directory', "import '../test/helpers/x.js';"],
    ] as const)('%s is reported', (_label, line) => {
      const sources: Record<string, string> = {
        [A]: line, [EXCLUDED]: MODE_SRC, 'services/api/src/e2e/index.ts': MODE_SRC,
        'services/api/src/helper.test.ts': MODE_SRC, 'services/api/test/helpers/x.ts': MODE_SRC,
      };
      expect(importProblems(sources).filter((p) => p.kind === 'import')).toHaveLength(1);
    });
    it('look-alikes are not reported: test files importing each other, test-ish names that are not excluded, packages', () => {
      const out = importProblems({
        [A]: "import './contest.js';\nimport './testimony';\nimport './latest/index.js';\nimport { it } from 'vitest';\nimport e from 'e2e-lib';\nimport './missing.js';\nimport './util';",
        'services/api/src/contest.ts': 'export {};', 'services/api/src/testimony.ts': 'export {};', 'services/api/src/latest/index.ts': 'export {};',
        'services/api/src/util.ts': 'export {};',
        'services/api/src/a.test.ts': "import './e2e/mode';\nimport './b.test.js';", 'services/api/src/b.test.ts': "import './e2e/mode';",
        [EXCLUDED]: "import './e2e/other';", 'services/api/src/e2e/other.ts': MODE_SRC,
      });
      expect(msgs(out)).toEqual([]);
    });
    it('a reviewed import is accepted; a reviewed import that no longer exists is stale', () => {
      const reviewed = [{ file: A, to: EXCLUDED, why: 'probe' }];
      expect(importProblems({ [A]: "import './e2e/mode';", [EXCLUDED]: MODE_SRC }, reviewed)).toEqual([]);
      const stale = importProblems({ [A]: 'export {};', [EXCLUDED]: MODE_SRC }, reviewed);
      expect(stale.map((p) => p.kind)).toEqual(['stale']);
    });
  });
});
