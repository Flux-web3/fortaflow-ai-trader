/**
 * Every Zod collection schema in application code must carry an explicit size bound.
 *
 * WHY
 * GHSA-mrhx-c7xc-m3w5 (memory exhaustion validating oversized collections) is only fixed
 * for *constrained* collections, and only from Zod 4.6.6. Measured on 1,000,000 failing
 * elements:
 *
 *   zod 3.25.76  z.array(z.string())           1,000,000 issues  ~280 MB
 *   zod 3.25.76  z.array(z.string()).max(100)  1,000,001 issues  ~300 MB  (bound ignored)
 *   zod 4.6.7    z.array(z.string())           1,000,000 issues  ~460 MB
 *   zod 4.6.7    z.array(z.string()).max(100)          1 issue      ~0 MB
 *
 * So neither half works alone: the upgrade does nothing for an unbounded array, and the
 * bound did nothing before the upgrade. Route `validateSearch` schemas run in the SSR
 * worker on attacker-controlled URLs, so every collection in src/ is treated as
 * externally reachable.
 *
 * WHAT COUNTS AS BOUNDED
 *   z.array(...) / .array() / z.set(...)   a `.max(n)` or `.length(n)` in the same chain
 *   z.tuple(...)                           always (fixed length)
 *   z.record(...) / z.map(...)             never: Zod has no size bound for these, so they
 *                                          need a reviewed exception on the same line or
 *                                          the line above: `// zod-bounds: allow <reason>`
 *
 * HOW IT READS THE SOURCE
 * As text, like tests/architecture/testability.test.ts: it covers files no test imports
 * and cannot be switched off by a type declaration. It follows the chain after each
 * collection constructor across lines, through nested parentheses, so
 * `z.array(z.object({ ... })).max(10)` is recognised as bounded and
 * `z.array(x).optional()` is not.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const SCANNED_DIRS = ["src", "supabase/functions"];
const SKIP_DIRS = new Set(["node_modules", ".output", "dist"]);

type Finding = { file: string; line: number; construct: string; problem: string };

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

/** Index just past the parenthesis that closes the one at `open`, or -1. */
function closeParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i + 1;
    } else if (c === '"' || c === "'" || c === "`") {
      const end = src.indexOf(c, i + 1);
      if (end === -1) return -1;
      i = end;
    }
  }
  return -1;
}

/** Method names chained after position `from`: `.max(10).optional()` -> ["max", "optional"]. */
function chainedMethods(src: string, from: number): string[] {
  const names: string[] = [];
  let i = from;
  for (;;) {
    const m = /^\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/.exec(src.slice(i));
    if (!m) return names;
    names.push(m[1] ?? "");
    const end = closeParen(src, i + m[0].length - 1);
    if (end === -1) return names;
    i = end;
  }
}

function lineOf(src: string, index: number): number {
  return src.slice(0, index).split("\n").length;
}

function allowed(src: string, index: number): boolean {
  const lines = src.split("\n");
  const n = lineOf(src, index);
  return [lines[n - 1], lines[n - 2]].some((l) => l?.includes("zod-bounds: allow"));
}

const CONSTRUCTORS =
  /\bz\s*\.\s*(array|set|record|map|tuple)\s*\(|\.\s*(array)\s*\(\s*\)(?=\s*[.,;)\]}\n])/g;

/** Unbounded collection schemas in one source text. Exported shape for the self-tests. */
export function findUnbounded(src: string, file = "<inline>"): Finding[] {
  const findings: Finding[] = [];
  for (const m of src.matchAll(CONSTRUCTORS)) {
    const construct = m[1] ?? m[2] ?? "";
    const at = m.index ?? 0;
    if (construct === "tuple") continue;
    if (allowed(src, at)) continue;
    if (construct === "record" || construct === "map") {
      findings.push({
        file,
        line: lineOf(src, at),
        construct: `z.${construct}`,
        problem: "has no size bound in Zod; add a reviewed `// zod-bounds: allow <reason>`",
      });
      continue;
    }
    const open = at + m[0].lastIndexOf("(");
    const end = closeParen(src, open);
    const chain = end === -1 ? [] : chainedMethods(src, end);
    if (!chain.includes("max") && !chain.includes("length")) {
      findings.push({
        file,
        line: lineOf(src, at),
        construct: m[1] ? `z.${construct}` : ".array()",
        problem: "has no .max(n) / .length(n) bound",
      });
    }
  }
  return findings;
}

describe("zod collection bounds — the checker itself", () => {
  test("flags unbounded arrays and sets, including through modifiers", () => {
    expect(findUnbounded("const a = z.array(z.string());")).toHaveLength(1);
    expect(findUnbounded("const a = z.array(z.string()).optional();")).toHaveLength(1);
    expect(findUnbounded("const a = z.string().array();")).toHaveLength(1);
    expect(findUnbounded("const s = z.set(z.number()).min(1);")).toHaveLength(1);
  });

  test("accepts arrays bounded in the same chain, across lines and nesting", () => {
    expect(findUnbounded("const a = z.array(z.string()).max(50);")).toEqual([]);
    expect(findUnbounded("const a = z.string().array().max(5).optional();")).toEqual([]);
    expect(findUnbounded("const a = z.array(z.number()).length(3);")).toEqual([]);
    expect(
      findUnbounded(
        "const a = z\n  .array(\n    z.object({ tags: z.array(z.string()).max(3) }),\n  )\n  .min(1)\n  .max(20);",
      ),
    ).toEqual([]);
  });

  test("still sees an unbounded array nested inside a bounded one", () => {
    expect(
      findUnbounded("const a = z.array(z.object({ tags: z.array(z.string()) })).max(10);"),
    ).toHaveLength(1);
  });

  test("tuples pass; records and maps need an explicit, reviewed exception", () => {
    expect(findUnbounded("const t = z.tuple([z.string(), z.number()]);")).toEqual([]);
    expect(findUnbounded("const r = z.record(z.string(), z.number());")).toHaveLength(1);
    expect(
      findUnbounded(
        "// zod-bounds: allow keys come from a fixed enum\nconst r = z.record(Side, z.number());",
      ),
    ).toEqual([]);
  });
});

describe("zod collection bounds — application code", () => {
  test("no unbounded Zod collection schema exists in src/ or supabase/functions/", () => {
    const findings = SCANNED_DIRS.flatMap((dir) =>
      sourceFiles(join(ROOT, dir)).flatMap((path) =>
        findUnbounded(readFileSync(path, "utf8"), relative(ROOT, path)),
      ),
    );
    expect(findings.map((f) => `${f.file}:${f.line} ${f.construct} ${f.problem}`)).toEqual([]);
  });

  test("the scan actually reads the files that hold Zod schemas", () => {
    // Guards against a path change silently emptying the scan.
    const scanned = SCANNED_DIRS.flatMap((dir) => sourceFiles(join(ROOT, dir))).map((p) =>
      relative(ROOT, p),
    );
    expect(scanned).toContain("src/lib/validation/routeSearch.ts");
    expect(scanned).toContain("src/lib/validation/backtestConfig.ts");
  });
});
