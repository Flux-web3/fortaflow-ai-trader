#!/usr/bin/env node
/**
 * Debt-aware quality gate for CI.
 *
 * The repository carries known debt on its default branch: ESLint problems and
 * `check:tests` type errors (baseline in scripts/ci/baseline.json, re-measured on
 * 24 Nov 2026 at f9b4a26 and ce6fd36). This gate fails when:
 *   1. any file changed against the base has an ESLint problem or is not Prettier-clean
 *      (new code must be clean — no baseline applies to it), or
 *   2. the repository-wide ESLint problem count or check:tests error count rises above the
 *      recorded baseline (debt may only go down; lower the baseline when it does).
 *
 * Usage: node scripts/ci/quality-gate.mjs [baseRef]   (default: origin/main)
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

const base = process.argv[2] ?? process.env.QUALITY_BASE ?? "origin/main";
const baseline = JSON.parse(readFileSync(new URL("./baseline.json", import.meta.url), "utf8"));
const sh = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const failures = [];

let mergeBase;
try {
  mergeBase = execFileSync("git", ["merge-base", "HEAD", base], { encoding: "utf8" }).trim();
} catch {
  console.error(`Cannot find a merge base with ${base}; fetch it first (fetch-depth: 0).`);
  process.exit(2);
}
const changed = execFileSync(
  "git",
  ["diff", "--name-only", "--diff-filter=ACMR", mergeBase, "HEAD"],
  {
    encoding: "utf8",
  },
)
  .split("\n")
  .filter((f) => f && existsSync(f));
const lintable = changed.filter((f) => /\.(m?[jt]sx?)$/.test(f));
const formattable = changed.filter(
  (f) => /\.(m?[jt]sx?|json|md|ya?ml|css)$/.test(f) && !f.endsWith("bun.lock"),
);
console.log(`base ${base} (${mergeBase.slice(0, 7)}): ${changed.length} changed files`);

if (lintable.length) {
  const r = sh("npx", ["eslint", "--max-warnings=0", ...lintable]);
  if (r.status !== 0) failures.push(`ESLint problems in changed files:\n${r.stdout}${r.stderr}`);
  else console.log(`changed-file ESLint: clean (${lintable.length} files)`);
}
if (formattable.length) {
  const r = sh("npx", ["prettier", "--check", ...formattable]);
  if (r.status !== 0)
    failures.push(`Prettier differences in changed files:\n${r.stdout}${r.stderr}`);
  else console.log(`changed-file Prettier: clean (${formattable.length} files)`);
}

const lint = sh("npx", ["eslint", "-f", "json", "."]);
let lintCount = Infinity;
try {
  lintCount = JSON.parse(lint.stdout).reduce((n, f) => n + f.errorCount + f.warningCount, 0);
} catch {
  failures.push("Could not parse repository ESLint output");
}
console.log(`repository ESLint problems: ${lintCount} (baseline ${baseline.eslintProblems})`);
if (lintCount > baseline.eslintProblems)
  failures.push(`ESLint problems rose from ${baseline.eslintProblems} to ${lintCount}`);

const ct = sh("npx", ["tsc", "-p", "tsconfig.tests.json"]);
const ctCount = (ct.stdout.match(/error TS\d+/g) ?? []).length;
console.log(`check:tests errors: ${ctCount} (baseline ${baseline.checkTestsErrors})`);
if (ctCount > baseline.checkTestsErrors)
  failures.push(`check:tests errors rose from ${baseline.checkTestsErrors} to ${ctCount}`);

if (failures.length) {
  console.error(`\nQUALITY GATE FAILED\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log("\nquality gate passed");
