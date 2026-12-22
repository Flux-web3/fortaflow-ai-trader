/**
 * FFB-094/095 single source of truth for the VIE seven-day comparable baseline.
 *
 * The alert evaluator's core is the only implementation; the app reaches it through
 * `src/lib/vie/baseline.ts`. These checks stop a parallel implementation from appearing
 * (which would let alerts and research disagree about the same window) and keep the core
 * importable from both runtimes.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import * as app from "../../src/lib/vie/baseline";
import * as core from "../../supabase/functions/vie-alerts/core/baseline.ts";

const ROOT = join(import.meta.dir, "../..");
const CORE_DIR = join(ROOT, "supabase/functions/vie-alerts/core");
const CANONICAL = "supabase/functions/vie-alerts/core/baseline.ts";

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".gen.ts")) out.push(p);
  }
  return out;
}
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("VIE baseline: one canonical implementation", () => {
  test("the app's baseline is the evaluator's baseline (same function objects)", () => {
    expect(app.computeBaseline).toBe(core.computeBaseline);
    expect(app.turnoverNumber).toBe(core.turnoverNumber);
    expect(app.BASELINE_LOOKBACK_DAYS).toBe(7);
  });

  test("no other file in src/ or supabase/functions/ defines a baseline", () => {
    const files = [...walk(join(ROOT, "src")), ...walk(join(ROOT, "supabase/functions"))];
    const defining = files
      .filter((f) =>
        /\b(function|const|let)\s+(computeBaseline|BASELINE_LOOKBACK_DAYS|sevenDayBaseline|rvolBaseline)\b/.test(
          strip(readFileSync(f, "utf8")),
        ),
      )
      .map((f) => relative(ROOT, f));
    expect(defining).toEqual([CANONICAL]);
  });

  test("the evaluator core stays runtime-neutral (importable by Deno, Vite and bun)", () => {
    for (const name of readdirSync(CORE_DIR)) {
      const src = strip(readFileSync(join(CORE_DIR, name), "utf8"));
      expect(src).not.toMatch(/\bDeno\./);
      for (const m of src.matchAll(/from\s+["']([^"']+)["']/g))
        expect(m[1]).toMatch(/^\.\/[\w-]+\.ts$/);
    }
  });
});
