/**
 * Syntax-tree collector for environment-variable use (used by test/noBypass.scan.test.ts; see its header for what the
 * scan does and does not guarantee).
 *
 * Every file is parsed by the TypeScript compiler and bound into ONE ts.Program (no lib, no external declarations:
 * only the scanned files exist), so identifiers are resolved by symbol through the checker, across files.
 *
 * Terms
 *   holder  : an object whose `env` property is an env object. `process` when it resolves to the GLOBAL (no symbol, or
 *             only ambient declarations), `globalThis.process` / `global.process` (any access form, optional chains),
 *             `require('process' | 'node:process')`, `import.meta`, a default/namespace import of 'process' /
 *             'node:process', and any binding (by symbol) that receives a holder.
 *   env obj : `<holder>.env` / `<holder>['env']` (any access form), a named import `env` from 'process', any binding
 *             (by symbol) that receives an env object (initialiser, assignment, destructuring `env` out of a holder,
 *             parameter default, parameter of a function called with one, rest of a destructured env), anything
 *             declared with the type NodeJS.ProcessEnv / ProcessEnv / ImportMetaEnv, and a call of a function that
 *             returns one (by its body or its declared return type).
 * Aliases are computed to a fixpoint before any occurrence is classified.
 */
import { realpathSync } from 'node:fs';
import { dirname, posix } from 'node:path';
import ts from 'typescript';

export interface Occurrence { file: string; line: number; text: string }
export interface NameRead extends Occurrence { name: string }
/** A relative module specifier (`./x`, `../y.js`) written in a scanned file: import, re-export, `import('…')`, `require('…')`. */
export interface ImportRef { file: string; line: number; spec: string }
export interface EnvScan { files: string[]; names: NameRead[]; dynamic: Occurrence[]; whole: Occurrence[]; imports: ImportRef[] }

const ENV_TYPES = new Set(['NodeJS.ProcessEnv', 'ProcessEnv', 'ImportMetaEnv']);
const PROCESS_MODULES = new Set(['process', 'node:process']);
const GLOBAL_OBJECTS = new Set(['globalThis', 'global']);

const norm = (n: ts.Node) => n.getText().replace(/\s+/g, ' ').trim();

function strip(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)
    || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
  return e;
}

/** Climbs out of wrappers that do not change the value: `(x)`, `x!`, `x as T`, `<T>x`, `x satisfies T`. */
function outer(n: ts.Node): ts.Node {
  for (;;) {
    const p = n.parent;
    if (p && (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isAsExpression(p)
      || ts.isTypeAssertionExpression(p) || ts.isSatisfiesExpression(p))) n = p;
    else return n;
  }
}

/** Static key of `x.K`, `x?.K`, `x['K']`, x[`K`]; `null` for a computed key; `undefined` when not an access. */
function accessName(n: ts.Node): string | null | undefined {
  if (ts.isPropertyAccessExpression(n)) return n.name.text;
  if (ts.isElementAccessExpression(n)) {
    const a = strip(n.argumentExpression);
    return ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a) ? a.text : null;
  }
  return undefined;
}

function mentionsEnvType(t: ts.TypeNode | undefined): boolean {
  let hit = false;
  const visit = (n: ts.Node): void => {
    if (hit) return;
    if (ts.isTypeReferenceNode(n) && ENV_TYPES.has(n.typeName.getText())) { hit = true; return; }
    ts.forEachChild(n, visit);
  };
  if (t) visit(t);
  return hit;
}

type FnLike = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration | ts.ConstructorDeclaration;
const isFnLike = (n: ts.Node): n is FnLike => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)
  || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n);

/** One program over in-memory texts. Only these files exist for the checker: imports resolve only to them. */
export function createScanProgram(files: Map<string, string>): ts.Program {
  const options: ts.CompilerOptions = {
    noLib: true, noResolve: true, types: [], allowJs: true, checkJs: false, jsx: ts.JsxEmit.Preserve,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true, allowImportingTsExtensions: true,
  };
  const host = ts.createCompilerHost(options, true);
  const dirs = new Set<string>();
  for (const f of files.keys()) for (let d = dirname(f); !dirs.has(d) && d !== dirname(d); d = dirname(d)) dirs.add(d);
  host.getSourceFile = (name, lang) => {
    const text = files.get(name);
    return text === undefined ? undefined : ts.createSourceFile(name, text, lang, true);
  };
  host.fileExists = (f) => files.has(f) || ts.sys.fileExists(f);
  host.readFile = (f) => files.get(f) ?? ts.sys.readFile(f);
  host.directoryExists = (d) => dirs.has(d) || ts.sys.directoryExists(d);
  return ts.createProgram({ rootNames: [...files.keys()], options, host });
}

/** Scans `fileNames` of `program`; `relOf` maps an absolute file name to the path used in reports and entries. */
export function scanProgram(program: ts.Program, fileNames: string[], relOf: (abs: string) => string): EnvScan {
  const checker = program.getTypeChecker();
  const sources = fileNames.map((f) => {
    const sf = program.getSourceFile(f);
    if (!sf) throw new Error(`not in the scan program: ${f}`);
    return sf;
  });
  const scanned = new Set(sources);

  const symOf = (n: ts.Node): ts.Symbol | undefined => {
    let s = ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n
      ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
    if (s && s.flags & ts.SymbolFlags.Alias) {
      // an import resolves to its target in the scanned files; an unresolved one (e.g. 'node:process', no lib is
      // loaded) stays the import binding itself, so all its uses still share one symbol
      const target = checker.getAliasedSymbol(s);
      if (target.declarations?.length) s = target;
    }
    return s;
  };
  /** True when the identifier is the global (unresolved, or declared only ambiently), not a local that shadows it. */
  const isGlobal = (id: ts.Identifier): boolean => {
    const s = checker.getSymbolAtLocation(id);
    if (!s || !s.declarations || s.declarations.length === 0) return true;
    return s.declarations.every((d) => d.getSourceFile().isDeclarationFile
      || (ts.getCombinedModifierFlags(d as ts.Declaration) & ts.ModifierFlags.Ambient) !== 0);
  };

  const envSyms = new Set<ts.Symbol>();
  const holderSyms = new Set<ts.Symbol>();
  const envFns = new Set<ts.Symbol>();
  const envPatterns = new Set<ts.ObjectBindingPattern>();
  let grew = false;
  const add = (set: Set<ts.Symbol>, s: ts.Symbol | undefined) => { if (s && !set.has(s)) { set.add(s); grew = true; } };

  const isRequireProcess = (e: ts.Expression) => ts.isCallExpression(e) && ts.isIdentifier(e.expression)
    && e.expression.text === 'require' && isGlobal(e.expression) && e.arguments.length === 1
    && ts.isStringLiteral(e.arguments[0]!) && PROCESS_MODULES.has((e.arguments[0] as ts.StringLiteral).text);

  const isGlobalObject = (e: ts.Expression): boolean => {
    e = strip(e);
    return ts.isIdentifier(e) && GLOBAL_OBJECTS.has(e.text) && isGlobal(e);
  };
  const memberSym = (e: ts.Expression): ts.Symbol | undefined => (ts.isPropertyAccessExpression(e) ? symOf(e.name) : undefined);
  const calleeSym = (c: ts.CallExpression): ts.Symbol | undefined => {
    const e = strip(c.expression);
    return ts.isIdentifier(e) ? symOf(e) : memberSym(e);
  };

  const isHolder = (e0: ts.Expression): boolean => {
    const e = strip(e0);
    if (ts.isMetaProperty(e)) return e.keywordToken === ts.SyntaxKind.ImportKeyword && e.name.text === 'meta';
    if (ts.isIdentifier(e)) {
      if (e.text === 'process' && isGlobal(e)) return true;
      const s = symOf(e);
      return !!s && holderSyms.has(s);
    }
    if ((ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) && accessName(e) === 'process' && isGlobalObject(e.expression)) return true;
    const ms = memberSym(e);
    if (ms && holderSyms.has(ms)) return true;
    return isRequireProcess(e);
  };
  const isRoot = (e: ts.Expression) => (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e))
    && accessName(e) === 'env' && isHolder(e.expression);
  const isEnv = (e0: ts.Expression): boolean => {
    const e = strip(e0);
    if (isRoot(e)) return true;
    if (ts.isIdentifier(e)) { const s = symOf(e); return !!s && envSyms.has(s); }
    const ms = memberSym(e);
    if (ms && envSyms.has(ms)) return true;
    if (ts.isCallExpression(e)) { const s = calleeSym(e); return !!s && envFns.has(s); }
    return false;
  };
  /** The value of `e` may be an env object / a holder (through `?:`, `??`, `||`, `&&`, `,`). */
  const flowsBy = (pred: (x: ts.Expression) => boolean) => {
    const f = (e0: ts.Expression): boolean => {
      const e = strip(e0);
      if (pred(e)) return true;
      if (ts.isConditionalExpression(e)) return f(e.whenTrue) || f(e.whenFalse);
      if (ts.isBinaryExpression(e)) {
        const k = e.operatorToken.kind;
        if (k === ts.SyntaxKind.CommaToken) return f(e.right);
        if (k === ts.SyntaxKind.QuestionQuestionToken || k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.AmpersandAmpersandToken) return f(e.left) || f(e.right);
      }
      return false;
    };
    return f;
  };
  const envFlows = flowsBy(isEnv);
  const holderFlows = flowsBy(isHolder);

  const markEnvPattern = (p: ts.ObjectBindingPattern) => {
    if (!envPatterns.has(p)) { envPatterns.add(p); grew = true; }
    for (const el of p.elements) if (el.dotDotDotToken && ts.isIdentifier(el.name)) add(envSyms, symOf(el.name));
  };
  const bindEnv = (name: ts.BindingName) => {
    if (ts.isIdentifier(name)) add(envSyms, symOf(name));
    else if (ts.isObjectBindingPattern(name)) markEnvPattern(name);
  };
  const bindHolder = (name: ts.BindingName) => {
    if (ts.isIdentifier(name)) { add(holderSyms, symOf(name)); return; }
    if (!ts.isObjectBindingPattern(name)) return;
    for (const el of name.elements) {
      const key = el.propertyName ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : null)
        : ts.isIdentifier(el.name) ? el.name.text : null;
      if (el.dotDotDotToken) bindHolder(el.name);
      else if (key === 'env') bindEnv(el.name);
    }
  };
  const fnSymbol = (fn: FnLike): ts.Symbol | undefined => {
    if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name) return symOf(fn.name);
    const p = outer(fn).parent;
    if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return symOf(p.name);
    if (p && (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p))) return symOf(p.name);
    return undefined;
  };
  const containingFn = (n: ts.Node): FnLike | undefined => {
    for (let p = n.parent; p; p = p.parent) if (isFnLike(p)) return p;
    return undefined;
  };
  /** Function bodies a call can reach, by the callee's symbol (or the function expression itself). */
  const calleeFns = (c: ts.CallExpression | ts.NewExpression): FnLike[] => {
    const e = strip(c.expression);
    if (ts.isFunctionExpression(e) || ts.isArrowFunction(e)) return [e];
    const s = ts.isIdentifier(e) ? symOf(e) : memberSym(e);
    const out: FnLike[] = [];
    for (const d of s?.declarations ?? []) {
      if (!scanned.has(d.getSourceFile())) continue;
      if (isFnLike(d)) out.push(d);
      else if ((ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d)) && d.initializer) {
        const i = strip(d.initializer);
        if (ts.isFunctionExpression(i) || ts.isArrowFunction(i)) out.push(i);
      } else if (ts.isClassDeclaration(d) && ts.isNewExpression(c)) {
        const ctor = d.members.find(ts.isConstructorDeclaration);
        if (ctor) out.push(ctor);
      }
    }
    return out;
  };

  // ---- 1. sites (one walk), typed declarations and imports (no fixpoint needed) ----
  const decls: Array<ts.VariableDeclaration | ts.ParameterDeclaration> = [];
  const assigns: ts.BinaryExpression[] = [];
  const calls: Array<ts.CallExpression | ts.NewExpression> = [];
  const returns: Array<{ fn: FnLike; expr: ts.Expression }> = [];
  const nodesByFile = new Map<ts.SourceFile, ts.Node[]>();
  for (const sf of sources) {
    const all: ts.Node[] = [];
    nodesByFile.set(sf, all);
    const visit = (n: ts.Node): void => {
      all.push(n);
      if ((ts.isVariableDeclaration(n) || ts.isParameter(n)) && n.initializer) decls.push(n);
      if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isPropertyDeclaration(n) || ts.isPropertySignature(n)) && mentionsEnvType(n.type)) {
        if (ts.isPropertyDeclaration(n) || ts.isPropertySignature(n)) add(envSyms, symOf(n.name));
        else bindEnv(n.name);
      }
      if (isFnLike(n) && mentionsEnvType(n.type)) add(envFns, fnSymbol(n));
      if (ts.isBinaryExpression(n) && [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
        ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken].includes(n.operatorToken.kind)) assigns.push(n);
      if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && n.arguments?.length) calls.push(n);
      if (ts.isReturnStatement(n) && n.expression) { const fn = containingFn(n); if (fn) returns.push({ fn, expr: n.expression }); }
      if (ts.isArrowFunction(n) && !ts.isBlock(n.body)) returns.push({ fn: n, expr: n.body });
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && PROCESS_MODULES.has(n.moduleSpecifier.text) && n.importClause) {
        const ic = n.importClause;
        if (ic.name) add(holderSyms, symOf(ic.name));
        const nb = ic.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) add(holderSyms, symOf(nb.name));
        if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (imported === 'env') add(envSyms, symOf(el.name));
          if (imported === 'default') add(holderSyms, symOf(el.name));
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // ---- 2. alias fixpoint ----
  do {
    grew = false;
    for (const d of decls) {
      const init = d.initializer!;
      if (envFlows(init)) bindEnv(d.name);
      if (holderFlows(init)) bindHolder(d.name);
    }
    for (const a of assigns) {
      const l = strip(a.left);
      const s = ts.isIdentifier(l) ? symOf(l) : memberSym(l);
      if (envFlows(a.right)) add(envSyms, s);
      if (holderFlows(a.right)) add(holderSyms, s);
    }
    for (const c of calls) {
      const args = c.arguments ?? ts.factory.createNodeArray();
      const targets = calleeFns(c);
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (ts.isSpreadElement(arg)) break;
        const env = envFlows(arg);
        const holder = holderFlows(arg);
        if (!env && !holder) continue;
        for (const fn of targets) {
          const p = fn.parameters[i];
          if (!p || p.dotDotDotToken) continue;
          if (env) bindEnv(p.name);
          if (holder) bindHolder(p.name);
        }
      }
    }
    for (const r of returns) if (envFlows(r.expr)) add(envFns, fnSymbol(r.fn));
  } while (grew);

  // ---- 3. accessors: a function whose env parameter is only ever indexed by another (never reassigned) parameter ----
  const accessorCache = new Map<FnLike, { envIndex: number; keyIndex: number } | null>();
  const accessorOf = (fn: FnLike) => {
    if (accessorCache.has(fn)) return accessorCache.get(fn)!;
    let result: { envIndex: number; keyIndex: number } | null = null;
    const params = fn.parameters.map((p) => (ts.isIdentifier(p.name) ? symOf(p.name) : undefined));
    const envIndex = params.findIndex((s) => !!s && envSyms.has(s));
    if (envIndex >= 0 && fn.body) {
      const envSym = params[envIndex]!;
      let keyIndex = -1;
      let ok = true;
      let reads = 0;
      const written = new Set<ts.Symbol>();
      const visit = (n: ts.Node): void => {
        if (!ok) return;
        if (ts.isIdentifier(n) && !isDeclName(n)) {
          const s = symOf(n);
          const o = outer(n);
          if (s && isWrite(o)) written.add(s);
          if (s === envSym) {
            const p = o.parent;
            const k = p && ts.isElementAccessExpression(p) && p.expression === o ? strip(p.argumentExpression) : undefined;
            const ki = k && ts.isIdentifier(k) ? params.indexOf(symOf(k)) : -1;
            if (ki < 0 || ki === envIndex || (keyIndex >= 0 && ki !== keyIndex) || isWrite(p!)) ok = false;
            else { keyIndex = ki; reads++; }
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(fn.body);
      if (ok && reads > 0 && !written.has(params[keyIndex]!)) result = { envIndex, keyIndex };
    }
    accessorCache.set(fn, result);
    return result;
  };

  // ---- 4. classification of every occurrence ----
  const out: EnvScan = { files: sources.map((s) => relOf(s.fileName)), names: [], dynamic: [], whole: [], imports: [] };
  for (const sf of sources) {
    const file = relOf(sf.fileName);
    const at = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const name = (n: ts.Node, nm: string) => out.names.push({ file, line: at(n), text: norm(n), name: nm });
    const dynamic = (n: ts.Node, report: ts.Node = n) => out.dynamic.push({ file, line: at(n), text: norm(report) });
    const whole = (n: ts.Node) => out.whole.push({ file, line: at(n), text: norm(contextOf(n)) });

    for (const n of nodesByFile.get(sf)!) {
      const spec = relativeSpecifier(n);
      if (spec !== undefined) out.imports.push({ file, line: at(n), spec });
      // `import process from 'process'`, `import * as p from 'node:process'`, `import { env } from 'process'`: a flow
      // out of the root at its source (any binding other than a plain named member import)
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && PROCESS_MODULES.has(n.moduleSpecifier.text) && n.importClause) {
        const nb = n.importClause.namedBindings;
        const takes = !!n.importClause.name || (!!nb && ts.isNamespaceImport(nb))
          || (!!nb && ts.isNamedImports(nb) && nb.elements.some((el) => ['env', 'default'].includes((el.propertyName ?? el.name).text)));
        if (takes) whole(n);
        continue;
      }
      // destructured env objects: each static key is a named read, a computed key is a dynamic read
      if (ts.isObjectBindingPattern(n) && envPatterns.has(n)) {
        for (const el of n.elements) {
          if (el.dotDotDotToken) continue;
          const pn = el.propertyName;
          if (!pn) { if (ts.isIdentifier(el.name)) name(el, el.name.text); continue; }
          if (ts.isIdentifier(pn) || ts.isStringLiteral(pn) || ts.isNoSubstitutionTemplateLiteral(pn)) name(el, pn.text);
          else if (ts.isComputedPropertyName(pn)) {
            const k = strip(pn.expression);
            if (ts.isStringLiteral(k) || ts.isNoSubstitutionTemplateLiteral(k)) name(el, k.text); else dynamic(el);
          } else name(el, pn.getText());
        }
        continue;
      }
      if (!ts.isIdentifier(n) && !ts.isPropertyAccessExpression(n) && !ts.isElementAccessExpression(n)
        && !ts.isMetaProperty(n) && !ts.isCallExpression(n)) continue;
      if (ts.isIdentifier(n) && (isDeclName(n) || isTypePosition(n)
        || (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n))) continue;

      const isEnvOcc = isRoot(n as ts.Expression) || (ts.isIdentifier(n) ? isEnv(n) : (ts.isPropertyAccessExpression(n) || ts.isCallExpression(n)) && isEnv(n));
      if (isEnvOcc) {
        const o = outer(n);
        const p = o.parent;
        if (isAssignTarget(o)) continue; // a write (the receiving binding is tracked), not a use
        if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === o) {
          const nm = accessName(p);
          if (typeof nm === 'string') name(p, nm); else dynamic(p);
          continue;
        }
        if (ts.isCallExpression(p) && ts.isIdentifier(strip(p.expression))) {
          const idx = p.arguments.indexOf(o as ts.Expression);
          const fns = calleeFns(p);
          const acc = fns.length === 1 ? accessorOf(fns[0]!) : null;
          if (acc && acc.envIndex === idx) {
            const key = p.arguments[acc.keyIndex];
            const k = key ? strip(key) : undefined;
            if (k && (ts.isStringLiteral(k) || ts.isNoSubstitutionTemplateLiteral(k))) name(p, k.text); else dynamic(p);
            continue;
          }
        }
        whole(n);
        continue;
      }
      // holders (process / import.meta and their aliases): member reads are fine, `env` is classified above
      if (ts.isIdentifier(n) || ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isMetaProperty(n) || ts.isCallExpression(n)) {
        if (!isHolder(n as ts.Expression)) continue;
        if (ts.isIdentifier(n.parent) || (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) continue;
        const o = outer(n);
        const p = o.parent;
        if (isAssignTarget(o)) continue;
        if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === o) {
          const nm = accessName(p);
          if (nm === null) dynamic(p);
          continue; // static member: `.env` is the root (classified above); `.exit`, `.argv`, `.url` are not env
        }
        if ((ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.initializer === o && ts.isObjectBindingPattern(p.name)) {
          // `const { env, argv } = process`: taking `env` (or a rest / computed key) out is a whole-object use of env
          const takesEnv = p.name.elements.some((el) => {
            if (el.dotDotDotToken) return true;
            const pn = el.propertyName;
            if (!pn) return ts.isIdentifier(el.name) && el.name.text === 'env';
            if (ts.isComputedPropertyName(pn)) return true;
            return (ts.isIdentifier(pn) || ts.isStringLiteral(pn)) && pn.text === 'env';
          });
          if (takesEnv) whole(n);
          continue;
        }
        whole(n);
      }
    }
  }
  return out;
}

const DECL_NAME_PARENTS = new Set([
  ts.SyntaxKind.VariableDeclaration, ts.SyntaxKind.Parameter, ts.SyntaxKind.BindingElement, ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.PropertySignature, ts.SyntaxKind.PropertyAssignment, ts.SyntaxKind.MethodDeclaration, ts.SyntaxKind.MethodSignature,
  ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.FunctionExpression, ts.SyntaxKind.ClassDeclaration, ts.SyntaxKind.ClassExpression,
  ts.SyntaxKind.InterfaceDeclaration, ts.SyntaxKind.TypeAliasDeclaration, ts.SyntaxKind.EnumDeclaration, ts.SyntaxKind.EnumMember,
  ts.SyntaxKind.ImportSpecifier, ts.SyntaxKind.ImportClause, ts.SyntaxKind.NamespaceImport, ts.SyntaxKind.ImportEqualsDeclaration,
  ts.SyntaxKind.GetAccessor, ts.SyntaxKind.SetAccessor, ts.SyntaxKind.JsxAttribute, ts.SyntaxKind.LabeledStatement,
  ts.SyntaxKind.TypeParameter, ts.SyntaxKind.ModuleDeclaration,
]);
/** The identifier names a declaration (or a property key / label), it is not a read of a value. */
function isDeclName(id: ts.Identifier): boolean {
  const p = id.parent as ts.Node & { name?: ts.Node; propertyName?: ts.Node };
  if (DECL_NAME_PARENTS.has(p.kind) && p.name === id) return true;
  if ((ts.isBindingElement(p) || ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) && p.propertyName === id) return true;
  if (ts.isBreakOrContinueStatement(p)) return true;
  return false;
}
function isTypePosition(id: ts.Identifier): boolean {
  let n: ts.Node = id;
  while (ts.isQualifiedName(n.parent)) n = n.parent;
  return ts.isTypeQueryNode(n.parent) || ts.isTypeReferenceNode(n.parent) || ts.isExpressionWithTypeArguments(n.parent) && !ts.isHeritageClause(n.parent.parent);
}
const isAssignTarget = (o: ts.Node) => ts.isBinaryExpression(o.parent) && o.parent.left === o && o.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
function isWrite(o: ts.Node): boolean {
  const p = o.parent;
  if (!p) return false;
  if (ts.isBinaryExpression(p) && p.left === o && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
  return (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p))
    && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken);
}

/**
 * The text a whole-object use is reviewed by: the enclosing simple statement (expression / variable / return / throw /
 * export), parameter or class property; when a compound statement, block, case clause or function body comes first,
 * the expression directly inside it.
 */
function contextOf(n: ts.Node): ts.Node {
  let cur = n;
  for (;;) {
    if (ts.isExpressionStatement(cur) || ts.isVariableStatement(cur) || ts.isReturnStatement(cur) || ts.isThrowStatement(cur)
      || ts.isExportAssignment(cur) || ts.isExportDeclaration(cur) || ts.isParameter(cur) || ts.isPropertyDeclaration(cur)) return cur;
    const p = cur.parent;
    if (!p || ts.isBlock(p) || ts.isSourceFile(p) || ts.isModuleBlock(p) || ts.isCaseClause(p) || ts.isDefaultClause(p)
      || ts.isIfStatement(p) || ts.isSwitchStatement(p) || ts.isIterationStatement(p, false) || ts.isTryStatement(p)
      || ts.isLabeledStatement(p) || ts.isWithStatement(p) || (isFnLike(p) && !ts.isArrowFunction(p))) return cur;
    cur = p;
  }
}

/**
 * The relative module specifier a node writes, if it is one: `import … from './x'`, `export … from './x'`,
 * `import x = require('./x')`, `import('./x')`, `require('./x')` (string or no-substitution template literal only).
 */
function relativeSpecifier(n: ts.Node): string | undefined {
  let arg: ts.Expression | undefined;
  if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) arg = n.moduleSpecifier;
  else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) arg = n.moduleReference.expression;
  else if (ts.isCallExpression(n) && n.arguments.length >= 1
    && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) arg = n.arguments[0];
  if (!arg) return undefined;
  const a = strip(arg);
  if (!ts.isStringLiteral(a) && !ts.isNoSubstitutionTemplateLiteral(a)) return undefined;
  return /^\.\.?(\/|$)/.test(a.text) ? a.text : undefined;
}

const SRC_EXT = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
/** `./x.js` is written for the source `./x.ts` (ESM), likewise `.mjs`/`.cjs`/`.jsx`. */
const JS_TO_TS: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

/**
 * Repo-relative files a relative specifier written in `fromRel` can mean (extension omitted, `index`, `.js` for `.ts`),
 * those for which `exists` holds. Empty when it points at nothing (or outside the repo).
 */
export function resolveRelative(fromRel: string, spec: string, exists: (rel: string) => boolean): string[] {
  const base = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  if (base.startsWith('../') || base === '..') return [];
  const candidates = [base];
  const ext = posix.extname(base);
  for (const e of JS_TO_TS[ext] ?? []) candidates.push(base.slice(0, -ext.length) + e);
  for (const e of SRC_EXT) candidates.push(base + e, `${base}/index${e}`);
  return [...new Set(candidates)].filter(exists);
}

/** Scans in-memory sources (self-tests): keys are the paths used in reports, e.g. 'probe.ts' or 'services/api/src/x.ts'. */
export function scanSources(sources: Record<string, string>): EnvScan {
  const base = '/__virtual__/';
  const files = new Map(Object.entries(sources).map(([rel, text]) => [base + rel, text]));
  const program = createScanProgram(files);
  return scanProgram(program, [...files.keys()], (abs) => abs.slice(base.length));
}

/** Real directory path, so that resolved module paths (which TypeScript realpaths) match the scanned file names. */
export const real = (p: string) => realpathSync(p);
