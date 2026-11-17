/**
 * Pins the TanStack Start packages above the patched floor for CVE-2026-102989
 * (GHSA-qx66-fv34-fjm8): unauthenticated reflected XSS through server-function responses.
 *
 * WHY THIS READS THE LOCKFILE AND NOT THE RUNTIME
 * The advisory publishes the affected ranges and the fix ("limit client-supplied
 * server-function input to public fields and validate responses at the server boundary"),
 * but not a payload. A behavioural test would have to reverse-engineer the exploit to be
 * meaningful, and a request that merely fails to reproduce an unknown payload proves
 * nothing. What can be proven exactly is that every copy of the affected packages that
 * bun will install is at or above the version that carries the fix. That is the property
 * Vercel's deployment gate checks too, so this test fails locally for the same reason a
 * deploy would be blocked — before anyone pushes.
 *
 * WHY IT CHECKS EVERY RESOLVED COPY
 * The original exposure was not only the direct `@tanstack/react-start` pin: the
 * transitive `@tanstack/start-server-core` carried the bug as well, and a lockfile can hold
 * several nested copies of one package. Upgrading the direct dependency while one nested
 * copy stays behind would leave the vulnerable server core in the bundle. So each package
 * is matched wherever it appears in `bun.lock`, and the test also requires at least one
 * match, so a renamed or removed package cannot make it pass vacuously.
 *
 * WHY THE BYPASS FLAG IS CHECKED HERE
 * Vercel offers `DANGEROUSLY_DEPLOY_VULNERABLE_TANSTACK_START_XSS=1` to deploy past the
 * block. Setting it would make the floor above irrelevant in production. Environment values
 * live in Vercel, not in git, so this can only guard the files the repository controls;
 * the Vercel project settings still have to be checked by hand.
 *
 * SHELL-QUOTE (CVE-2026-102422 / GHSA-pqg4-j6r4-53mv)
 * The same floor check also pins `shell-quote` at or above 1.11.0. It is never in the
 * production bundle: it arrives through `@lovable.dev/vite-tanstack-config` ->
 * `@tanstack/devtools-vite` -> `launch-editor`, which the dev server uses to open a
 * client-supplied source path in the developer's editor. Below 1.11.0, `quote()` can be
 * made to emit a line terminator after a comment token, which is command injection on
 * the machine running `vite dev`. The fix was a lockfile-only re-resolution inside
 * `launch-editor`'s existing `^1.8.4` range, so nothing in package.json would stop a
 * future lockfile regeneration from drifting back; this check does.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const LOCKFILE = readFileSync(join(ROOT, "bun.lock"), "utf8");

/** Patched floors from GHSA-qx66-fv34-fjm8. */
const REACT_START_FLOOR = "1.168.60";
const START_SERVER_CORE_FLOOR = "1.169.39";
/** Patched floor from GHSA-pqg4-j6r4-53mv (dev tooling only; see header). */
const SHELL_QUOTE_FLOOR = "1.11.0";
const PATCHED_FLOORS: ReadonlyArray<readonly [string, string]> = [
  ["@tanstack/react-start", REACT_START_FLOOR],
  ["@tanstack/start-server-core", START_SERVER_CORE_FLOOR],
];

function parseVersion(version: string): [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) throw new Error(`Unparseable version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeast(version: string, floor: string): boolean {
  const a = parseVersion(version);
  const b = parseVersion(floor);
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/** Every version of `name` that bun.lock resolves, including nested copies. */
function resolvedVersions(name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const pattern = new RegExp(`\\["${escaped}@([^"]+)"`, "g");
  return [...LOCKFILE.matchAll(pattern)].map((m) => m[1] ?? "");
}

describe("CVE-2026-102989 — TanStack Start patched floor", () => {
  for (const [name, floor] of PATCHED_FLOORS) {
    test(`${name} resolves at or above ${floor} everywhere in bun.lock`, () => {
      const versions = resolvedVersions(name);
      expect(versions.length).toBeGreaterThan(0);
      const vulnerable = versions.filter((v) => !isAtLeast(v, floor));
      expect(vulnerable).toEqual([]);
    });
  }

  test("the version comparison itself rejects the previously shipped versions", () => {
    expect(isAtLeast("1.168.32", REACT_START_FLOOR)).toBe(false);
    expect(isAtLeast("1.169.17", START_SERVER_CORE_FLOOR)).toBe(false);
    expect(isAtLeast("1.168.60", REACT_START_FLOOR)).toBe(true);
    expect(isAtLeast("1.170.0", START_SERVER_CORE_FLOOR)).toBe(true);
  });
});

describe("CVE-2026-102422 — shell-quote patched floor (dev tooling)", () => {
  test(`shell-quote resolves at or above ${SHELL_QUOTE_FLOOR} everywhere in bun.lock`, () => {
    const versions = resolvedVersions("shell-quote");
    expect(versions.length).toBeGreaterThan(0);
    expect(versions.filter((v) => !isAtLeast(v, SHELL_QUOTE_FLOOR))).toEqual([]);
  });

  test("the version comparison rejects the previously resolved shell-quote", () => {
    expect(isAtLeast("1.10.0", SHELL_QUOTE_FLOOR)).toBe(false);
    expect(isAtLeast("1.12.0", SHELL_QUOTE_FLOOR)).toBe(true);
  });
});

describe("CVE-2026-102989 — no deployment-gate bypass in repository config", () => {
  const BYPASS = "DANGEROUSLY_DEPLOY_VULNERABLE_TANSTACK_START_XSS";
  const CANDIDATES = [
    "package.json",
    "vite.config.ts",
    "vercel.json",
    ".env",
    ".env.example",
    ".env.production",
    "bunfig.toml",
  ];

  for (const file of CANDIDATES) {
    test(`${file} does not set ${BYPASS}`, () => {
      const path = join(ROOT, file);
      if (!existsSync(path)) return;
      expect(readFileSync(path, "utf8")).not.toContain(BYPASS);
    });
  }
});
