#!/usr/bin/env node
/**
 * Baseline ratchet for the two checks that are not yet clean on main.
 *
 *   node scripts/ci/baseline-check.mjs lint
 *   node scripts/ci/baseline-check.mjs check:tests
 *
 * `bun run lint` (264 errors, 11 warnings on main ce6fd36) and `bun run check:tests`
 * (46 TypeScript errors on main ce6fd36) both exit non-zero today. Running them as plain
 * required steps would make every PR red, and skipping them would let new problems in.
 * This script runs the check, counts its findings, and fails only if the count is ABOVE
 * the recorded baseline in scripts/ci/baselines.json. It prints the counts every time, so
 * a green job never reads as "lint is clean".
 *
 * When a PR lowers a count, the job says so and asks for the baseline to be lowered in the
 * same PR, so the ratchet only ever tightens. Raising a baseline is a reviewed change to
 * baselines.json, never something this script does.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const baselines = JSON.parse(readFileSync(join(here, "baselines.json"), "utf8"));

const which = process.argv[2];
const spec = {
  lint: {
    args: ["run", "lint"],
    count(output) {
      // ESLint's summary line: "✖ 275 problems (264 errors, 11 warnings)". No line means
      // no problems at all.
      const match = output.match(/(\d+) problems? \((\d+) errors?, (\d+) warnings?\)/);
      return match
        ? { errors: Number(match[2]), warnings: Number(match[3]) }
        : { errors: 0, warnings: 0 };
    },
  },
  "check:tests": {
    args: ["run", "check:tests"],
    count(output) {
      return { errors: (output.match(/error TS\d+/g) ?? []).length };
    },
  },
}[which];

if (!spec) {
  console.error(`usage: baseline-check.mjs lint|check:tests (got ${JSON.stringify(which)})`);
  process.exit(2);
}

const run = spawnSync("bun", spec.args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
if (run.error) {
  console.error(`could not run bun ${spec.args.join(" ")}: ${run.error.message}`);
  process.exit(2);
}
const output = `${run.stdout}\n${run.stderr}`;
const counts = spec.count(output);
const baseline = baselines[which];
if (!baseline) {
  console.error(`no baseline recorded for ${which} in scripts/ci/baselines.json`);
  process.exit(2);
}

// A non-zero exit with nothing counted means the tool itself broke (crash, bad config),
// which must not pass as "at or under baseline".
const counted = Object.values(counts).reduce((sum, value) => sum + value, 0);
if (run.status !== 0 && counted === 0) {
  console.error(output.slice(-4000));
  console.error(
    `${which} exited ${run.status} without reporting any finding: treating as a failure.`,
  );
  process.exit(1);
}

let failed = false;
let improved = false;
for (const [key, limit] of Object.entries(baseline)) {
  const actual = counts[key] ?? 0;
  const status =
    actual > limit ? "ABOVE BASELINE" : actual < limit ? "below baseline" : "at baseline";
  console.log(`${which} ${key}: ${actual} (baseline ${limit}) — ${status}`);
  if (actual > limit) failed = true;
  if (actual < limit) improved = true;
}

if (failed) {
  // Show the findings so the new ones can be found without rerunning locally.
  console.log(output.slice(-20000));
  console.error(
    `${which}: new findings above the recorded baseline. Fix them; do not raise the baseline.`,
  );
  process.exit(1);
}
if (improved) {
  console.log(
    `${which}: below baseline — lower scripts/ci/baselines.json in this PR to lock it in.`,
  );
}
console.log(`${which}: NOT clean; held at or under the recorded baseline.`);
