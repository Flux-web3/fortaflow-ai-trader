/**
 * The checker behind tests/architecture/zod-bounds.test.ts: finds Zod collection schemas
 * that can produce an unbounded number of issues (GHSA-mrhx-c7xc-m3w5).
 *
 * HOW IT FINDS A COLLECTION
 * Through the TypeScript type checker, not by name. Every call or `new` expression whose
 * type is a Zod collection (`ZodArray`, `ZodSet`, `ZodMap`, `ZodRecord`, `ZodTuple`, their
 * `zod/mini` and `zod/v4/core` counterparts) is inspected, so it does not matter what the
 * Zod binding is called, which entry point it came from, whether it was destructured,
 * aliased, re-exported through a first-party module or imported dynamically. Comments and
 * string literals are not expressions, so they can never produce a finding.
 *
 * A collection is CREATED where the callee is declared outside first-party code (zod
 * itself, another package, or the TypeScript lib, which is how `z.array.call(...)` and
 * `Reflect.apply(z.array, ...)` resolve) and the receiver, if any, is not already the same
 * kind of collection: `z.array(x)`, `x.array()`, `new z.ZodArray(def)`, `core._array(...)`.
 * `.max(10)` on an array is a DERIVATION of that array and is read as part of its chain.
 * A call to a first-party function that returns a collection is neither: the factory's
 * own body is checked, so a wrapper must apply the bound itself.
 *
 * The bound must sit in the expression chain that creates the collection. That is
 * deliberately conservative: `const a = z.array(x); const b = a.max(10);` and
 * `(cond ? z.array(a) : z.array(b)).max(10)` are reported, and so is a bounded schema
 * passed through a package function typed `<T>(value: T) => T`, whose result looks like
 * a new collection. The fix is always to move the bound next to the constructor.
 *
 * WHAT COUNTS AS BOUNDED (mirrors zod 4.6.7 `util.sizeCaps` and `capSize`)
 *   array            `.max(n)` / `.length(n)` / `.check(z.maxLength(n) | z.length(n))`
 *   set, map         `.max(n)` / `.size(n)` / `.check(z.maxSize(n) | z.size(n))`
 * in the chain that creates it, BEFORE any other check: `sizeCaps` stops at the first
 * check that is not a size check, so `z.array(x).refine(f).max(10)` parses every element
 * (measured: 1,000,001 issues for 1,000,000 failing elements). Only `.min`, `.nonempty`,
 * `.describe` and `.meta` may come first.
 *   record           only with a finite key schema (`z.enum`, `z.literal`, a union of
 *                    those): Zod then reports unknown keys as one issue. Records have no
 *                    size check.
 *   tuple            fixed tuples pass; a rest element (`.rest(x)`, `z.tuple(items, x)`)
 *                    cannot be bounded and is refused.
 *   object           `.catchall(x)` validates every unknown key like a record; refused
 *                    unless `x` is `z.never()`.
 *   z.json()         an unbounded recursive array/record; refused.
 * Anything refused can carry a reviewed exception on the same line or the line above:
 * `// zod-bounds: allow <reason>`. The reason is mandatory, and an exception that
 * suppresses nothing is itself a finding.
 *
 * THE BOUND ITSELF (src/lib/validation/limits.ts)
 * A non-negative integer literal no larger than `ZOD_COLLECTION_CEILING`, or a constant
 * exported from the policy module. Nested bounds multiply along a nesting path and add
 * across siblings; the total must stay within the ceiling too. A recursive schema has no
 * total, so a cycle through a collection is refused.
 *
 * SPEED
 * Only files that import zod, directly or through first-party modules, can hold a Zod
 * value, so the program and its type queries cover that import closure; every other
 * file is only parsed for stale `zod-bounds: allow` comments.
 *
 * WHAT CAN STILL HIDE FROM IT
 * The type checker is the source of truth, so anything that launders Zod's types is a
 * blind spot. The common paths are closed by their own rules: a Zod import the program
 * cannot resolve (`require("zod")` in TypeScript, an unknown URL specifier) is reported,
 * and so is a Zod namespace, factory or schema cast to `any`/`unknown`, assigned to a
 * binding typed that way, or passed to a first-party (or untyped) callee through such a
 * parameter. What remains: a JSDoc `@type {any}` cast in a JS file; a Zod value smuggled
 * through an untyped container (`const box: any = { z }`, `globalThis`) or a generic
 * parameter that the callee casts; and checks added or removed by mutating `_zod.def` at
 * runtime. Records keyed by a finite enum are not counted towards the nesting total. All
 * of these take deliberate effort and would not survive review.
 */
import ts from "typescript";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

export type Rule =
  | "unbounded"
  | "bound-after-check"
  | "bound-not-policy"
  | "bound-too-large"
  | "nested-too-large"
  | "recursive"
  | "record-open-keys"
  | "tuple-rest"
  | "catchall"
  | "json"
  | "zod-unresolved"
  | "zod-escapes-types"
  | "allow-without-reason"
  | "allow-unused"
  | "policy-module";

export interface Finding {
  /** Path relative to the analysis root, with forward slashes. */
  file: string;
  line: number;
  column: number;
  rule: Rule;
  message: string;
}

export interface AnalyzeOptions {
  /** Repository root: module resolution, `@/` and the reported paths are relative to it. */
  root: string;
  /** Absolute paths of the files to check. */
  files: readonly string[];
  /** Absolute path -> contents that replace (or add to) what is on disk. Never written. */
  overlay?: ReadonlyMap<string, string>;
  /** Absolute path of the policy module. Defaults to src/lib/validation/limits.ts. */
  policyModule?: string;
}

export interface AnalyzeResult {
  findings: Finding[];
  ceiling: number;
  policyConstants: ReadonlyMap<string, number>;
  stats: {
    filesChecked: number;
    zodReachableFiles: number;
    expressionsTyped: number;
    collectionsCreated: number;
    programMs: number;
    analysisMs: number;
  };
}

export const POLICY_MODULE = "src/lib/validation/limits.ts";
const CEILING_NAME = "ZOD_COLLECTION_CEILING";
const ALLOW = /zod-bounds:\s*allow\b(.*)$/;

/** Directories never scanned. Dot-directories (.git, .claude worktrees, .output) are skipped too. */
const SKIP_DIRS = new Set(["node_modules", "dist", "tests"]);
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/**
 * Every first-party JS/TS source file under `root`: src/, supabase/functions/, scripts/,
 * connector/ and root config files. Excluded: node_modules, build output, dot-directories
 * and tests/ (not bundled into the app or any Edge Function, and home to deliberately
 * hostile fixtures). Declaration files are skipped: they cannot construct a schema.
 * Paths are "/"-separated on every platform, as TypeScript reports them.
 */
export function firstPartySources(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (!name.startsWith(".") && !SKIP_DIRS.has(name)) walk(path);
      } else if (SOURCE.test(name) && !/\.d\.[cm]?ts$/.test(name)) out.push(toPosix(path));
    }
  };
  walk(root);
  return out.sort();
}

// ---------------------------------------------------------------------------------------
// Module specifiers

/**
 * The zod subpath a specifier names, or null if it is not zod. Accepts bare (`zod`,
 * `zod/mini`, `zod/v4/core`), Deno `npm:` and `jsr:` forms and esm.sh / deno.land URLs.
 */
export function zodSubpath(specifier: string): string | null {
  const patterns = [
    /^zod(\/.*)?$/,
    /^npm:zod(?:@[^/]+)?(\/.*)?$/,
    /^jsr:@zod\/zod(?:@[^/]+)?(\/.*)?$/,
    /^https?:\/\/esm\.sh\/zod(?:@[^/]+)?(\/.*)?$/,
    /^https?:\/\/deno\.land\/x\/zod(?:@[^/]+)?(\/.*)?$/,
  ];
  for (const p of patterns) {
    const m = p.exec(specifier);
    if (m) {
      const sub = (m[1] ?? "").replace(/\/mod\.ts$|\/index\.(?:ts|js)$/, "");
      return sub;
    }
  }
  return null;
}

/**
 * True for any non-relative specifier that names zod, including hosts {@link zodSubpath}
 * does not know (`https://cdn.example/zod@4`). Those cannot be mapped onto the installed
 * package, so the analysis treats them as Zod references that failed to resolve.
 */
export function mentionsZod(specifier: string): boolean {
  if (zodSubpath(specifier) !== null) return true;
  if (/^(\.|\/|@\/)/.test(specifier)) return false;
  return /(^|[/:@])zod([@/.]|$)/i.test(specifier);
}

// ---------------------------------------------------------------------------------------
// Program

interface Env {
  host: ts.CompilerHost;
  compilerOptions: ts.CompilerOptions;
  /** Resolved file for a specifier, exactly as the program resolves it. */
  resolve(specifier: string, containingFile: string): string | undefined;
}

function createEnv(options: AnalyzeOptions): Env {
  const overlay = options.overlay ?? new Map<string, string>();
  const virtualDirs = new Set<string>();
  for (const path of overlay.keys()) {
    for (let d = dirname(path); d !== dirname(d); d = dirname(d)) virtualDirs.add(d);
  }
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    allowJs: true,
    checkJs: false,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    types: [],
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    baseUrl: options.root,
    paths: { "@/*": ["./src/*"] },
  };
  const host = ts.createCompilerHost(compilerOptions, true);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  const directoryExists = host.directoryExists?.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const text = overlay.get(fileName);
    return text !== undefined
      ? ts.createSourceFile(fileName, text, languageVersion, true)
      : getSourceFile(fileName, languageVersion, onError, shouldCreate);
  };
  host.fileExists = (fileName) => overlay.has(fileName) || fileExists(fileName);
  host.readFile = (fileName) => overlay.get(fileName) ?? readFile(fileName);
  host.directoryExists = (dir) =>
    virtualDirs.has(dir) || (directoryExists ? directoryExists(dir) : existsSync(dir));
  const cache = ts.createModuleResolutionCache(options.root, (f) => f, compilerOptions);
  const resolveFull = (specifier: string, containingFile: string) => {
    const sub = zodSubpath(specifier);
    const name = sub === null ? specifier : `zod${sub}`;
    return ts.resolveModuleName(name, containingFile, compilerOptions, host, cache);
  };
  host.resolveModuleNameLiterals = (literals, containingFile) =>
    literals.map((literal) => resolveFull(literal.text, containingFile));
  return {
    host,
    compilerOptions,
    resolve: (specifier, containingFile) =>
      resolveFull(specifier, containingFile).resolvedModule?.resolvedFileName,
  };
}

const toPosix = (path: string) => path.replace(/\\/g, "/");
const isInZod = (fileName: string) => toPosix(fileName).includes("/node_modules/zod/");

// ---------------------------------------------------------------------------------------
// Analysis

type Kind = "array" | "set" | "map" | "record" | "tuple" | "object" | "json" | "never";
const KIND_BY_NAME: Record<string, Kind> = {
  Array: "array",
  Set: "set",
  Map: "map",
  Record: "record",
  Tuple: "tuple",
  Object: "object",
  JSONSchema: "json",
  Never: "never",
};
const FINITE_KEY = /^\$?Zod(?:Mini)?(?:Enum|Literal)$/;
const UNION = /^\$?Zod(?:Mini)?Union$/;

/** Methods that may precede the bound without hiding it from `sizeCaps`. */
const NEUTRAL = new Set(["min", "nonempty", "describe", "meta"]);
const BOUND_METHODS: Record<"array" | "set" | "map", Set<string>> = {
  array: new Set(["max", "length"]),
  set: new Set(["max", "size"]),
  map: new Set(["max", "size"]),
};
const BOUND_CHECKS: Record<"array" | "set" | "map", Set<string>> = {
  array: new Set(["maxLength", "length", "_maxLength", "_length"]),
  set: new Set(["maxSize", "size", "_maxSize", "_size"]),
  map: new Set(["maxSize", "size", "_maxSize", "_size"]),
};
const NEUTRAL_CHECKS = new Set(["minLength", "minSize", "_minLength", "_minSize"]);

interface Bound {
  node: ts.Expression;
  value: number | null;
}

interface Created {
  node: ts.CallExpression | ts.NewExpression;
  kind: "array" | "set" | "map";
  /** The bound that `sizeCaps` would see, if any. */
  bound: Bound | null;
  /** Expressions that hold the element schema(s). */
  elements: ts.Expression[];
}

export function analyze(rawOptions: AnalyzeOptions): AnalyzeResult {
  const t0 = performance.now();
  // TypeScript hands the host, and resolves modules to, "/"-separated paths on every
  // platform. Normalise the caller's paths (backslashed by node:path on Windows) once, so
  // overlay lookups, `wanted` and the dependency map all key the same file the same way.
  const options: AnalyzeOptions = {
    ...rawOptions,
    root: toPosix(rawOptions.root),
    files: rawOptions.files.map(toPosix),
    overlay:
      rawOptions.overlay &&
      new Map([...rawOptions.overlay].map(([path, text]) => [toPosix(path), text])),
    policyModule: rawOptions.policyModule && toPosix(rawOptions.policyModule),
  };
  const root = options.root;
  const rel = (fileName: string) => relative(root, fileName).split(sep).join("/");
  const policyPath = options.policyModule ?? toPosix(join(root, POLICY_MODULE));
  const wanted = new Set(options.files);
  const env = createEnv(options);

  // ---- which files can hold a Zod value ---------------------------------------------
  // A module can only obtain a Zod value by importing zod, or a first-party module that
  // can. Building the type checker over that closure alone, rather than over every file,
  // keeps the pass fast without changing what it can see (see "WHAT CAN STILL HIDE").
  const deps = new Map<string, string[]>();
  const direct = new Set<string>();
  const queue = [...wanted, policyPath];
  while (queue.length) {
    const file = queue.pop()!;
    if (deps.has(file)) continue;
    const text = env.host.readFile(file);
    const out: string[] = [];
    deps.set(file, out);
    if (text === undefined) continue;
    for (const ref of ts.preProcessFile(text, true, true).importedFiles) {
      const target = env.resolve(ref.fileName, file);
      if (mentionsZod(ref.fileName) || (target && isInZod(target))) direct.add(file);
      if (target && !target.includes("/node_modules/") && !/\.d\.[cm]?ts$/.test(target)) {
        out.push(target);
        queue.push(target);
      }
    }
  }
  const reachable = new Set(direct);
  for (let changed = true; changed;) {
    changed = false;
    for (const [file, targets] of deps) {
      if (!reachable.has(file) && targets.some((t) => reachable.has(t))) {
        reachable.add(file);
        changed = true;
      }
    }
  }

  const program = ts.createProgram({
    rootNames: [...new Set([...reachable, policyPath])].filter((f) => deps.has(f)),
    options: env.compilerOptions,
    host: env.host,
  });
  const checker = program.getTypeChecker();
  const t1 = performance.now();

  const findings: Finding[] = [];
  const report = (node: ts.Node, rule: Rule, message: string) => {
    const sf = node.getSourceFile();
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    findings.push({ file: rel(sf.fileName), line: line + 1, column: character + 1, rule, message });
  };

  // ---- the policy module -------------------------------------------------------------
  const policyConstants = new Map<string, number>();
  const policyDecls = new Map<ts.Declaration, number>();
  let ceiling = 0;
  const policyFile = program.getSourceFile(policyPath);
  if (!policyFile) {
    findings.push({
      file: rel(policyPath),
      line: 1,
      column: 1,
      rule: "policy-module",
      message: "the size policy module is missing",
    });
  } else {
    for (const statement of policyFile.statements) {
      if (!ts.isVariableStatement(statement)) {
        report(
          statement,
          "policy-module",
          "only `export const NAME = <integer literal>` belongs in the policy module",
        );
        continue;
      }
      const exported = statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const decl of statement.declarationList.declarations) {
        const init = decl.initializer;
        const value = init && ts.isNumericLiteral(init) ? Number(init.text) : NaN;
        if (
          !exported ||
          !isConst ||
          !ts.isIdentifier(decl.name) ||
          !Number.isSafeInteger(value) ||
          value < 0
        ) {
          report(
            decl,
            "policy-module",
            "only `export const NAME = <integer literal>` belongs in the policy module",
          );
          continue;
        }
        policyConstants.set(decl.name.text, value);
        policyDecls.set(decl, value);
      }
    }
    ceiling = policyConstants.get(CEILING_NAME) ?? 0;
    if (!ceiling)
      report(policyFile, "policy-module", `the policy module must export ${CEILING_NAME}`);
    for (const [decl, value] of policyDecls) {
      if (value > ceiling)
        report(decl, "policy-module", `${value} exceeds ${CEILING_NAME} (${ceiling})`);
    }
  }

  // ---- type helpers ------------------------------------------------------------------
  const zodSymbol = (sym: ts.Symbol | undefined) =>
    !!sym?.declarations?.some((d) => isInZod(d.getSourceFile().fileName));

  const kindOfType = (type: ts.Type): Kind | null => {
    if (type.isUnion()) {
      for (const t of type.types) {
        const k = kindOfType(t);
        if (k) return k;
      }
      return null;
    }
    const sym = type.getSymbol() ?? type.aliasSymbol;
    if (!sym || !zodSymbol(sym)) return null;
    const m = /^\$?Zod(?:Mini)?(\w+)$/.exec(sym.name);
    return (m && KIND_BY_NAME[m[1]!]) ?? null;
  };
  let typed = 0;
  const kindOf = (node: ts.Expression): Kind | null => {
    typed++;
    return kindOfType(checker.getTypeAtLocation(node));
  };
  const typeArgs = (type: ts.Type): readonly ts.Type[] =>
    type.flags & ts.TypeFlags.Object &&
    (type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference
      ? checker.getTypeArguments(type as ts.TypeReference)
      : (type.aliasTypeArguments ?? []);
  /** True if the callee of a call/new is declared inside the zod package. */
  const calleeInZod = (node: ts.CallExpression | ts.NewExpression) => {
    const decl = checker.getResolvedSignature(node)?.getDeclaration();
    return !!decl && isInZod(decl.getSourceFile().fileName);
  };
  const calleeName = (node: ts.CallExpression | ts.NewExpression): string | undefined => {
    const decl = checker.getResolvedSignature(node)?.getDeclaration();
    const name = decl && (decl as ts.SignatureDeclaration).name;
    return name && ts.isIdentifier(name) ? name.text : undefined;
  };
  const receiverOf = (node: ts.CallExpression | ts.NewExpression): ts.Expression | undefined => {
    const callee = skipOuter(node.expression);
    return ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
      ? callee.expression
      : undefined;
  };
  const isFiniteKey = (type: ts.Type): boolean => {
    if (type.isIntersection()) return type.types.some(isFiniteKey);
    const sym = type.getSymbol() ?? type.aliasSymbol;
    if (!sym || !zodSymbol(sym)) return false;
    if (FINITE_KEY.test(sym.name)) return true;
    if (UNION.test(sym.name)) {
      const options = typeArgs(type)[0];
      const members = options ? typeArgs(options) : [];
      return members.length > 0 && members.every(isFiniteKey);
    }
    return false;
  };

  // ---- the bound argument ------------------------------------------------------------
  const evaluateBound = (arg: ts.Expression | undefined): Bound & { problem?: [Rule, string] } => {
    if (!arg)
      return {
        node: arg as never,
        value: null,
        problem: ["unbounded", "size check without an argument"],
      };
    const expr = skipOuter(arg);
    let value: number | null = null;
    let policyName: string | null = null;
    if (ts.isNumericLiteral(expr)) value = Number(expr.text);
    else if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
      let sym = checker.getSymbolAtLocation(ts.isIdentifier(expr) ? expr : expr.name);
      if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
      const decl = sym?.valueDeclaration;
      if (decl && policyDecls.has(decl)) {
        value = policyDecls.get(decl)!;
        policyName = sym!.name;
      } else {
        return {
          node: arg,
          value: null,
          problem: [
            "bound-not-policy",
            `bound \`${arg.getText()}\` is neither an integer literal nor a constant exported from ${POLICY_MODULE}`,
          ],
        };
      }
    } else {
      return {
        node: arg,
        value: null,
        problem: [
          "bound-not-policy",
          `bound \`${arg.getText()}\` is neither an integer literal nor a constant exported from ${POLICY_MODULE}`,
        ],
      };
    }
    if (!Number.isSafeInteger(value) || value < 0 || value > ceiling) {
      return {
        node: arg,
        value: null,
        problem: [
          "bound-too-large",
          `bound ${policyName ?? arg.getText()} is not an integer between 0 and ${CEILING_NAME} (${ceiling})`,
        ],
      };
    }
    return { node: arg, value };
  };

  // ---- chain walking -----------------------------------------------------------------
  /** Walks the derivations chained onto a freshly created array/set/map. */
  const walkChain = (
    created: ts.CallExpression | ts.NewExpression,
    kind: "array" | "set" | "map",
  ) => {
    let cur: ts.Expression = created;
    let bound: Bound | null = null;
    let breaker: string | null = null;
    let lateBound: ts.Node | null = null;
    const problems: [ts.Node, Rule, string][] = [];
    const takeBound = (arg: ts.Expression | undefined, at: ts.Node) => {
      const b = evaluateBound(arg);
      if (b.problem) problems.push([arg ?? at, ...b.problem]);
      if (breaker) lateBound ??= at;
      else if (!bound && !b.problem) bound = b;
      else if (!bound && b.problem) bound = { node: b.node, value: null };
    };
    for (;;) {
      let parent: ts.Node = cur.parent;
      while (isOuter(parent)) {
        cur = parent as ts.Expression;
        parent = parent.parent;
      }
      if (!(ts.isPropertyAccessExpression(parent) && parent.expression === cur)) break;
      const call = parent.parent;
      if (!ts.isCallExpression(call) || call.expression !== parent) break;
      const method = parent.name.text;
      if (method === "array" || kindOf(call) !== kind || !calleeInZod(call)) break;
      if (BOUND_METHODS[kind].has(method)) takeBound(call.arguments[0], call);
      else if (method === "check" || method === "with") {
        for (const arg of call.arguments) {
          const inner = skipOuter(arg);
          const name =
            ts.isCallExpression(inner) && calleeInZod(inner) ? calleeName(inner) : undefined;
          if (name && BOUND_CHECKS[kind].has(name))
            takeBound((inner as ts.CallExpression).arguments[0], inner);
          else if (!(name && NEUTRAL_CHECKS.has(name)) && !bound)
            breaker ??= `.${method}(${arg.getText().slice(0, 30)})`;
        }
      } else if (!NEUTRAL.has(method) && !bound) breaker ??= `.${method}()`;
      cur = call;
    }
    return { bound, breaker, lateBound, problems };
  };

  // ---- allow comments ----------------------------------------------------------------
  interface Allow {
    file: ts.SourceFile;
    line: number;
    pos: number;
    reason: string;
    used: boolean;
  }
  const allowsByFile = new Map<ts.SourceFile, Allow[]>();
  const allowsOf = (sf: ts.SourceFile): Allow[] => {
    let list = allowsByFile.get(sf);
    if (list) return list;
    list = [];
    const seen = new Set<number>();
    const text = sf.getFullText();
    const collect = (ranges: ts.CommentRange[] | undefined) => {
      for (const r of ranges ?? []) {
        if (seen.has(r.pos)) continue;
        seen.add(r.pos);
        const m = ALLOW.exec(text.slice(r.pos, r.end).replace(/\*\/$/, ""));
        if (m) {
          list!.push({
            file: sf,
            line: sf.getLineAndCharacterOfPosition(r.pos).line,
            pos: r.pos,
            reason: (m[1] ?? "").trim(),
            used: false,
          });
        }
      }
    };
    const walk = (node: ts.Node) => {
      collect(ts.getLeadingCommentRanges(text, node.pos));
      collect(ts.getTrailingCommentRanges(text, node.end));
      ts.forEachChild(node, walk);
    };
    walk(sf);
    collect(ts.getLeadingCommentRanges(text, sf.endOfFileToken.pos));
    allowsByFile.set(sf, list);
    return list;
  };
  /** Report unless a reviewed exception covers this line. */
  const refuse = (node: ts.Node, rule: Rule, message: string) => {
    const sf = node.getSourceFile();
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
    const allow = allowsOf(sf).find((a) => a.line === line || a.line === line - 1);
    if (allow && allow.reason) {
      allow.used = true;
      return;
    }
    report(node, rule, message);
  };

  // ---- the pass ----------------------------------------------------------------------
  const created = new Map<ts.Node, Created>();
  const t2 = performance.now();
  let filesChecked = 0;
  for (const file of wanted) {
    filesChecked++;
    const sf = reachable.has(file) ? program.getSourceFile(file) : undefined;
    if (!sf) {
      // Cannot hold a Zod value; only its exceptions need reading, and parsing is enough.
      const text = env.host.readFile(file);
      if (text !== undefined)
        allowsOf(ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true));
      continue;
    }

    allowsOf(sf);
    const visit = (node: ts.Node): void => {
      // A Zod module reference the checker cannot see would blind every rule below.
      const spec = moduleSpecifierOf(node);
      if (spec && mentionsZod(spec.text)) {
        const isRequire =
          ts.isCallExpression(node) && node.expression.kind !== ts.SyntaxKind.ImportKeyword;
        const target = env.resolve(spec.text, sf.fileName);
        if (isRequire || !target || !isInZod(target)) {
          refuse(
            node,
            "zod-unresolved",
            `\`${spec.text}\` is not an ES import the type checker resolves to the installed zod, so schemas built from it cannot be checked`,
          );
        }
      }

      if (ts.isCallExpression(node) || ts.isNewExpression(node)) inspectCall(node);
      else if (
        (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
        isLoose(checker.getTypeAtLocation(node.type)) &&
        isZodValue(node.expression)
      ) {
        refuse(
          node,
          "zod-escapes-types",
          `\`${clip(node)}\` hides a Zod value from the type checker`,
        );
      } else if (
        ts.isVariableDeclaration(node) &&
        node.type &&
        node.initializer &&
        isLoose(checker.getTypeAtLocation(node.type)) &&
        isZodValue(node.initializer)
      ) {
        refuse(
          node,
          "zod-escapes-types",
          `\`${node.name.getText()}\` is typed loosely but holds a Zod value`,
        );
      }
      ts.forEachChild(node, visit);
    };

    const inspectCall = (node: ts.CallExpression | ts.NewExpression) => {
      const signature = checker.getResolvedSignature(node);
      const callee = signature?.getDeclaration();
      const calleeFile = callee?.getSourceFile().fileName ?? "";
      const firstPartyCallee =
        !!callee &&
        !calleeFile.includes("/node_modules/") &&
        !callee.getSourceFile().isDeclarationFile;

      // Zod values handed to first-party code (or to an untyped callee) through a loose
      // parameter, where `.array()` and friends would no longer be visible.
      if (firstPartyCallee || !callee) {
        for (const [i, arg] of (node.arguments ?? []).entries()) {
          if (!isZodValue(arg)) continue;
          const params = signature?.parameters ?? [];
          const param = params[Math.min(i, params.length - 1)];
          const paramType = param && checker.getTypeOfSymbolAtLocation(param, node);
          if (!paramType || isLoose(paramType)) {
            refuse(
              arg,
              "zod-escapes-types",
              `\`${clip(arg)}\` is passed where the type checker loses it`,
            );
          }
        }
      }

      const kind = kindOf(node);
      if (!kind || kind === "never") return;
      // A first-party factory has its own body checked, so the bound belongs there. Any
      // other callee — zod, a third-party package, or the TypeScript lib (which is how
      // `z.array.call(...)` and `Reflect.apply(z.array, ...)` arrive) — is treated as
      // creating the collection here, where its chain must bound it.
      if (firstPartyCallee || !callee) return;
      const receiver = receiverOf(node);
      const method = ts.isCallExpression(node) ? propertyName(node.expression) : undefined;
      const receiverKind = receiver ? kindOf(receiver) : null;

      if (kind === "tuple") {
        const rest = typeArgs(checker.getTypeAtLocation(node))[1];
        const hasRest = !!rest && !(rest.flags & ts.TypeFlags.Null);
        const receiverRest =
          receiverKind === "tuple" ? typeArgs(checker.getTypeAtLocation(receiver!))[1] : undefined;
        const receiverHasRest = !!receiverRest && !(receiverRest.flags & ts.TypeFlags.Null);
        if (hasRest && !receiverHasRest) {
          refuse(
            node,
            "tuple-rest",
            "tuple with a rest element: Zod cannot bound it; use z.array(...).max(n)",
          );
        }
        return;
      }
      if (kind === "object") {
        const name = calleeName(node);
        if (name === "catchall") {
          const arg = node.arguments?.[node.arguments.length - 1];
          if (arg && kindOf(arg) !== "never") {
            refuse(
              node,
              "catchall",
              "`.catchall(schema)` validates every unknown key with no size bound",
            );
          }
        }
        return;
      }
      if (receiverKind === kind && method !== "array") return; // a derivation, read by walkChain
      if (kind === "json") {
        refuse(node, "json", "z.json() is an unbounded recursive array/record");
        return;
      }
      if (kind === "record") {
        const key = typeArgs(checker.getTypeAtLocation(node))[0];
        if (!key || !isFiniteKey(key)) {
          refuse(
            node,
            "record-open-keys",
            "z.record with an open key schema has no size bound in Zod; use z.enum/z.literal keys",
          );
        }
        return;
      }

      const chain = walkChain(node, kind);
      for (const [at, rule, message] of chain.problems) refuse(at, rule, message);
      if (chain.lateBound && !chain.bound) {
        refuse(
          node,
          "bound-after-check",
          `z.${kind}: the size bound comes after ${chain.breaker}, and Zod only honours size checks that come before any other check`,
        );
      } else if (!chain.bound && !chain.problems.length) {
        refuse(
          node,
          "unbounded",
          `z.${kind} has no size bound (${kind === "array" ? ".max(n) / .length(n)" : ".max(n) / .size(n)"}) in the chain that creates it`,
        );
      }
      // `schema.array()` wraps its receiver; `z.array(schema)` wraps its argument.
      const wrapsReceiver = receiver && method === "array" && !node.arguments?.length;
      const elements = wrapsReceiver ? [receiver] : [...(node.arguments ?? [])];
      created.set(node, { node, kind, bound: chain.bound, elements });
    };

    visit(sf);
  }

  // ---- nesting -----------------------------------------------------------------------
  // Element slots multiply along a nesting path and add across siblings. Identifiers are
  // followed to their first-party declarations, so a schema imported from another file
  // counts where it is used.
  const total = new Map<Created, number>();
  const inProgress = new Set<Created>();
  const declInProgress = new Set<ts.Node>();
  const declMemo = new Map<ts.Node, number>();
  const reportedCycle = new Set<Created>();
  const cycle: { at: Created | null } = { at: null };

  const slotsWithin = (node: ts.Node): number => {
    const c = created.get(node);
    if (c) return totalOf(c);
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      let sym = checker.getSymbolAtLocation(ts.isIdentifier(node) ? node : node.name);
      if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
      const decl = sym?.valueDeclaration;
      const init =
        decl && (ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl))
          ? decl.initializer
          : decl && ts.isFunctionDeclaration(decl)
            ? decl.body
            : undefined;
      if (
        decl &&
        init &&
        !decl.getSourceFile().isDeclarationFile &&
        !isInZod(decl.getSourceFile().fileName)
      ) {
        const own = ts.isPropertyAccessExpression(node) ? slotsWithin(node.expression) : 0;
        if (declInProgress.has(decl)) {
          cycle.at ??= [...inProgress].pop() ?? null;
          return own;
        }
        if (!declMemo.has(decl)) {
          declInProgress.add(decl);
          declMemo.set(decl, slotsWithin(init));
          declInProgress.delete(decl);
        }
        return own + declMemo.get(decl)!;
      }
    }
    let sum = 0;
    ts.forEachChild(node, (child) => {
      sum += slotsWithin(child);
    });
    return sum;
  };
  const totalOf = (c: Created): number => {
    const memo = total.get(c);
    if (memo !== undefined) return memo;
    if (inProgress.has(c)) {
      cycle.at ??= c;
      return 0;
    }
    inProgress.add(c);
    const inner = c.elements.reduce((s, e) => s + slotsWithin(e), 0);
    inProgress.delete(c);
    const own = c.bound?.value ?? 1;
    const value = own * Math.max(1, inner);
    total.set(c, value);
    return value;
  };
  for (const c of created.values()) {
    cycle.at = null;
    const value = totalOf(c);
    const cycleAt = cycle.at as Created | null;
    if (cycleAt && !reportedCycle.has(cycleAt)) {
      reportedCycle.add(cycleAt);
      refuse(
        cycleAt.node,
        "recursive",
        `z.${cycleAt.kind} is part of a recursive schema, so its bound multiplies without limit`,
      );
    } else if (c.bound?.value != null && value > ceiling) {
      refuse(
        c.node,
        "nested-too-large",
        `z.${c.kind} accepts up to ${value} element slots across its nesting, above ${CEILING_NAME} (${ceiling})`,
      );
    }
  }

  // ---- unused or unexplained exceptions ----------------------------------------------
  for (const list of allowsByFile.values()) {
    for (const a of list) {
      if (!wanted.has(a.file.fileName)) continue;
      const at = { file: rel(a.file.fileName), line: a.line + 1, column: 1 };
      if (!a.reason)
        findings.push({
          ...at,
          rule: "allow-without-reason",
          message: "`zod-bounds: allow` needs a reason",
        });
      else if (!a.used)
        findings.push({
          ...at,
          rule: "allow-unused",
          message: "`zod-bounds: allow` suppresses nothing; remove it",
        });
    }
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
  const t3 = performance.now();
  return {
    findings,
    ceiling,
    policyConstants,
    stats: {
      filesChecked,
      zodReachableFiles: [...reachable].filter((f) => wanted.has(f)).length,
      expressionsTyped: typed,
      collectionsCreated: created.size,
      programMs: Math.round(t1 - t0),
      analysisMs: Math.round(t3 - t2),
    },
  };

  /** A Zod namespace, factory, constructor or schema: anything a collection can be built from. */
  function isZodValue(expr: ts.Expression): boolean {
    const type = checker.getTypeAtLocation(expr);
    if (isLoose(type)) return false;
    const sym = type.getSymbol() ?? type.aliasSymbol;
    if (!zodSymbol(sym)) return false;
    // The namespace itself, or a schema (a Standard Schema). Errors and issues are not.
    if (sym!.flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule)) return true;
    if (type.getProperty("~standard")) return true;
    return [...type.getCallSignatures(), ...type.getConstructSignatures()].some((s) => {
      const d = s.getDeclaration();
      return !!d && isInZod(d.getSourceFile().fileName);
    });
  }
}

function clip(node: ts.Node): string {
  const text = node.getText().replace(/\s+/g, " ");
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function isLoose(type: ts.Type): boolean {
  return (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
}

function isOuter(node: ts.Node): boolean {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node)
  );
}

function skipOuter(node: ts.Expression): ts.Expression {
  while (isOuter(node)) node = (node as ts.ParenthesizedExpression).expression;
  return node;
}

function propertyName(callee: ts.Expression): string | undefined {
  const c = skipOuter(callee);
  return ts.isPropertyAccessExpression(c) ? c.name.text : undefined;
}

function moduleSpecifierOf(node: ts.Node): ts.StringLiteralLike | undefined {
  if (
    (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
    node.moduleSpecifier &&
    ts.isStringLiteralLike(node.moduleSpecifier)
  ) {
    return node.moduleSpecifier;
  }
  if (
    ts.isImportEqualsDeclaration(node) &&
    ts.isExternalModuleReference(node.moduleReference) &&
    ts.isStringLiteralLike(node.moduleReference.expression)
  ) {
    return node.moduleReference.expression;
  }
  if (
    ts.isCallExpression(node) &&
    node.arguments.length > 0 &&
    ts.isStringLiteralLike(node.arguments[0]!)
  ) {
    const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
    if (isImport || isRequire) return node.arguments[0] as ts.StringLiteralLike;
  }
  return undefined;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..", "..", "..");
  const started = performance.now();
  const result = analyze({ root, files: firstPartySources(root) });
  for (const f of result.findings)
    console.log(`${f.file}:${f.line}:${f.column} [${f.rule}] ${f.message}`);
  console.log(
    JSON.stringify({
      ...result.stats,
      totalMs: Math.round(performance.now() - started),
      findings: result.findings.length,
    }),
  );
  process.exit(result.findings.length ? 1 : 0);
}
