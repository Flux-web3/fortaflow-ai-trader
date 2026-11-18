/**
 * Every Zod collection schema in first-party code must carry an explicit size bound.
 *
 * WHY
 * GHSA-mrhx-c7xc-m3w5 (memory exhaustion validating oversized collections) is only fixed
 * for *constrained* collections, and only from Zod 4.6.6. Measured on 1,000,000 failing
 * elements:
 *
 *   zod 3.25.76  z.array(z.string())                    1,000,000 issues  ~280 MB
 *   zod 3.25.76  z.array(z.string()).max(100)           1,000,001 issues  ~300 MB
 *   zod 4.6.7    z.array(z.string())                    1,000,000 issues  ~460 MB
 *   zod 4.6.7    z.array(z.string()).max(100)                   1 issue      ~0 MB
 *   zod 4.6.7    z.array(z.string()).refine(f).max(100) 1,000,001 issues  (bound ignored)
 *
 * The last row is why order matters: Zod only honours size checks that come before any
 * other check. Route `validateSearch` schemas run in the SSR worker on attacker-controlled
 * URLs, so every collection in first-party code is treated as externally reachable.
 *
 * HOW
 * tests/architecture/zod-bounds/analyzer.ts reads the code through the TypeScript type
 * checker, so it recognises a collection by its type rather than by the name of the Zod
 * binding: aliases, namespace and default imports, every zod entry point, destructuring,
 * re-exports and dynamic imports all resolve to the same `ZodArray`. Comments and strings
 * are not expressions and cannot trigger it. Its header lists the rules, and what can
 * still hide from it. The size policy (ceiling and named bounds) lives in
 * src/lib/validation/limits.ts.
 *
 * The analysis builds a TypeScript program over the files that can reach zod, which
 * takes a few seconds; the self-tests share one program across all cases.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  analyze,
  firstPartySources,
  POLICY_MODULE,
  type AnalyzeResult,
} from "./zod-bounds/analyzer.ts";
import { ACCEPTED, BYPASSES, type Case } from "./zod-bounds/cases.ts";

const ROOT = join(import.meta.dir, "..", "..");
const FIXTURES = join(ROOT, "__zod_bounds_fixtures__");
const timings: Record<string, number> = {};

const slug = (name: string) => name.replace(/[^a-z0-9]+/gi, "-").toLowerCase();

/** Analyses every case in one program; findings are grouped back by case. */
function analyzeCases(cases: Case[]) {
  const overlay = new Map<string, string>();
  for (const c of cases) {
    for (const [file, text] of Object.entries(c.files))
      overlay.set(join(FIXTURES, slug(c.name), file), text);
  }
  const result = analyze({ root: ROOT, files: [...overlay.keys()], overlay });
  const byCase = new Map<string, string[]>();
  for (const c of cases) byCase.set(c.name, []);
  for (const f of result.findings) {
    const [, dir, ...rest] = f.file.split("/");
    const c = cases.find((x) => slug(x.name) === dir);
    if (c) byCase.get(c.name)!.push(`${rest.join("/")}:${f.line} ${f.rule}`);
    else
      (byCase.get("<outside>") ?? byCase.set("<outside>", []).get("<outside>")!).push(
        `${f.file}:${f.line} ${f.rule}`,
      );
  }
  return { result, byCase };
}

/**
 * Each analysis builds a TypeScript program over the first-party sources. Warm, that
 * takes ~2.5 s; on a cold machine (first run after an install, a fresh CI container) it
 * has been measured above 7 s, past bun's default 5 s per-hook/per-test timeout, which
 * failed the run on a timeout rather than on a finding. The budget is generous because
 * a slow guard is merely slow, while a timed-out guard reports nothing at all.
 */
const ANALYSIS_TIMEOUT_MS = 60_000;

describe("zod collection bounds — the checker itself", () => {
  let fixtures: ReturnType<typeof analyzeCases>;
  beforeAll(() => {
    const started = performance.now();
    fixtures = analyzeCases([...BYPASSES, ...ACCEPTED]);
    timings["self-tests"] = Math.round(performance.now() - started);
  }, ANALYSIS_TIMEOUT_MS);

  test("no finding lands outside the fixtures", () => {
    expect(fixtures.byCase.get("<outside>") ?? []).toEqual([]);
  });

  for (const c of BYPASSES) {
    test(`reports: ${c.name}`, () => {
      const expected = c.expect.map(([file, line, rule]) => `${file}:${line} ${rule}`).sort();
      expect(fixtures.byCase.get(c.name)!.sort()).toEqual(expected);
    });
  }

  for (const c of ACCEPTED) {
    test(`accepts: ${c.name}`, () => {
      expect(fixtures.byCase.get(c.name)).toEqual([]);
    });
  }

  test("every case name is unique, so findings cannot be attributed to the wrong case", () => {
    const names = [...BYPASSES, ...ACCEPTED].map((c) => slug(c.name));
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("zod collection bounds — the size policy", () => {
  test(
    "is pinned: changing a limit is a reviewed policy change, not a constant edit",
    () => {
      const { policyConstants, ceiling } = analyze({ root: ROOT, files: [] });
      expect(ceiling).toBe(10_000);
      expect(Object.fromEntries(policyConstants)).toEqual({
        ZOD_COLLECTION_CEILING: 10_000,
        MAX_BATCH_ROWS: 1000,
      });
    },
    ANALYSIS_TIMEOUT_MS,
  );

  test(
    "refuses a policy module that computes its values or exceeds its own ceiling",
    () => {
      const policy = join(ROOT, POLICY_MODULE);
      const overlay = new Map([
        [
          policy,
          [
            "export const ZOD_COLLECTION_CEILING = 10_000;",
            "export const TOO_BIG = 20_000;",
            "export const COMPUTED = 10 * 10;",
            "",
          ].join("\n"),
        ],
      ]);
      const { findings } = analyze({ root: ROOT, files: [], overlay });
      expect(findings.map((f) => `${f.file}:${f.line} ${f.rule}`)).toEqual([
        `${POLICY_MODULE}:2 policy-module`,
        `${POLICY_MODULE}:3 policy-module`,
      ]);
    },
    ANALYSIS_TIMEOUT_MS,
  );
});

describe("zod collection bounds — first-party code", () => {
  let real: AnalyzeResult;
  beforeAll(() => {
    const started = performance.now();
    real = analyze({ root: ROOT, files: firstPartySources(ROOT) });
    timings["first-party scan"] = Math.round(performance.now() - started);
  }, ANALYSIS_TIMEOUT_MS);
  afterAll(() => {
    console.log(`zod-bounds timings (ms): ${JSON.stringify({ ...timings, ...real.stats })}`);
  });

  test("no unbounded Zod collection schema exists outside tests/", () => {
    expect(
      real.findings.map((f) => `${f.file}:${f.line}:${f.column} [${f.rule}] ${f.message}`),
    ).toEqual([]);
  });

  test("the scan covers every first-party region and the files that hold Zod schemas", () => {
    const scanned = firstPartySources(ROOT).map((p) => p.slice(ROOT.length + 1));
    expect(scanned).toContain("src/lib/validation/routeSearch.ts");
    expect(scanned).toContain("src/lib/validation/backtestConfig.ts");
    expect(scanned).toContain("supabase/functions/connector/index.ts");
    expect(scanned).toContain("scripts/check-palette.mjs");
    expect(scanned).toContain("vite.config.ts");
    expect(scanned.some((p) => p.startsWith("tests/") || p.includes("node_modules/"))).toBe(false);
    // Both schema modules can reach zod, so they were type-checked, not skipped.
    expect(real.stats.zodReachableFiles).toBeGreaterThanOrEqual(2);
  });

  test(
    "mutation: an unbounded array planted in routeSearch.ts fails with its file and line",
    () => {
      const target = join(ROOT, "src/lib/validation/routeSearch.ts");
      const original = readFileSync(target, "utf8");
      const anchor = "export const strategyIdSearchSchema";
      expect(original).toContain(anchor);
      const planted = original.replace(
        anchor,
        "export const plantedSchema = z.object({ ids: z.array(z.string()).optional() });\n" +
          anchor,
      );
      const line = planted.split("\n").findIndex((l) => l.includes("plantedSchema")) + 1;
      // An in-memory copy: the file on disk is never touched, so there is nothing to revert.
      const { findings } = analyze({
        root: ROOT,
        files: firstPartySources(ROOT),
        overlay: new Map([[target, planted]]),
      });
      expect(findings.map((f) => `${f.file}:${f.line} ${f.rule}`)).toEqual([
        `src/lib/validation/routeSearch.ts:${line} unbounded`,
      ]);
      expect(readFileSync(target, "utf8")).toBe(original);
    },
    ANALYSIS_TIMEOUT_MS,
  );
});
