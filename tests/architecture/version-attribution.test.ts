/**
 * FFB-006: a backtest replays the exact version it is recorded against, and every version
 * is written through the 0023 RPCs. Both are structural claims about which code calls
 * which, so this reads the source text (as builder-reachable.test.ts does).
 *
 * The defect this guards is real: until SPR-04, backtestService resolved the confirmed
 * version's row id but handed the engine the LIVE strategy row, so a run could test rules
 * other than the snapshot it named.
 */
import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

describe("backtests replay the version they name", () => {
  const src = read("src/lib/services/backtestService.ts");
  test("the version row's definition is selected and turned into the engine's rules", () => {
    expect(src).toMatch(/\.select\("id, version, definition, strategy_version_confirmations/);
    // Found by label under the one rule, then read by id: never by position, never by a
    // raw label equality that a legacy "v1.0" strategy would miss.
    expect(src).toMatch(/const pick = currentVersionRow\(strategy\)/);
    expect(src).toMatch(/\.eq\("id", pickedId\)/);
    expect(src).not.toMatch(/\.eq\("version", strategy\.version\)/);
    // The run is attributed to the resolved row's own label.
    expect(src).toMatch(/strategyVersion: resolved\.version,/);
    expect(src).toMatch(/const rules = rulesOfVersion\(resolved\.definition\)/);
  });
  test("the engine is given those rules, never the live strategy row", () => {
    const call = /replayRules\(\{([\s\S]*?)\}\)/.exec(src)?.[1] ?? "";
    expect(call).toMatch(/^\s*rules,\s*$/m);
    expect(call).toMatch(/strategyTimeframe: resolved\.definition\.timeframe,/);
    expect(call).not.toMatch(/^\s*strategy,\s*$/m);
  });
  test("there is exactly one engine call site in src: the replay module", () => {
    const hits = execSync("grep -rln 'runBacktest(' src --include=*.ts --include=*.tsx", {
      cwd: new URL("../../", import.meta.url).pathname,
    })
      .toString()
      .trim()
      .split("\n")
      .filter((f) => !f.endsWith("engine.ts"));
    expect(hits).toEqual(["src/lib/backtest/replay.ts"]);
  });
  test("a staged version's workflow reaches the engine (not just its flat trigger list)", () => {
    expect(read("src/lib/backtest/versionRules.ts")).toMatch(
      /definition\.workflow \? \{ workflow: definition\.workflow \}/,
    );
  });
  test("personal backtests replay a saved version's rules, not the live row", () => {
    const data = read("src/routes/data.tsx");
    expect(data).toMatch(/const current = full \? currentVersionRow\(full\) : null;/);
    expect(data).toMatch(/\.\.\.rulesOfVersion\(definition\),/);
    expect(data).toMatch(/versionId: current\.row\.id/);
    for (const f of ["src/lib/vie/personalBacktest.ts", "src/lib/vie/personal.ts"]) {
      expect(read(f)).toMatch(/replayRules\(\{/);
    }
  });
});

describe("versions are written only through the 0023 RPCs", () => {
  for (const file of ["src/lib/services/strategyService.ts", "src/lib/services/seedService.ts"]) {
    test(`${file} never inserts strategies or versions directly`, () => {
      const src = read(file);
      expect(src).not.toMatch(/from\("strategy_versions"\)\s*\.insert/);
      expect(src).not.toMatch(/from\("strategies"\)\s*\.insert/);
    });
  }
  test("saves name the edited-from version and a request id", () => {
    const src = read("src/lib/services/strategyService.ts");
    expect(src).toMatch(/p_expected_version_id: options\.expectedVersionId/);
    expect(src).toMatch(/p_request_id: options\.requestId/);
    expect(src).toMatch(/rpc\("create_strategy"/);
  });
});

describe("version labels follow one rule (0023 G9)", () => {
  test("rows are canonicalised where they become domain objects", () => {
    const rows = read("src/lib/supabase/rows.ts");
    expect(
      rows.match(/canonicalVersion\(row\.(version|strategy_version)\) \?\? row\./g)?.length,
    ).toBe(3);
  });
  test("no code strips a 'v' prefix or compares two labels by itself", () => {
    // Label-vs-label equality (`x.version === y.version`) or a hand-rolled "v" strip would
    // be a second rule. `version === 1` (the builder's localStorage schema) is not a label.
    const hits = execSync(
      "grep -rnE 'replace\\(/\\^v/|ltrim|[vV]ersion === [A-Za-z_]' src --include=*.ts --include=*.tsx || true",
      { cwd: new URL("../../", import.meta.url).pathname },
    )
      .toString()
      .trim();
    expect(hits).toBe("");
  });
  test("no positional fallback picks the 'current' version", () => {
    for (const file of [
      "src/components/strategy/builder/VersionConfirmation.tsx",
      "src/lib/backtest/eligibility.ts",
      "src/routes/strategies.$strategyId.tsx",
    ]) {
      const src = read(file);
      expect(src).not.toMatch(/versions\.at\(-1\)/);
      expect(src).not.toMatch(/versions\[[^\]]*length - 2\]/);
      expect(src).toMatch(/currentVersionRow\(/);
    }
  });
});

describe("starter seeding is idempotent across concurrent sign-ins", () => {
  test("every starter create sends a request id derived from the user and the template", () => {
    const src = read("src/lib/services/seedService.ts");
    expect(src).toMatch(/requestId: await starterRequestId\(userId, index, strategy\.name\)/);
  });
  test("the derived id is stable, distinct per template and per user, and UUID-shaped", async () => {
    const { starterRequestId } = await import("../../src/lib/strategy/requestId.ts");
    const a = await starterRequestId("u1", 0, "Breakout");
    expect(a).toBe(await starterRequestId("u1", 0, "Breakout"));
    expect(a).not.toBe(await starterRequestId("u1", 1, "Breakout"));
    expect(a).not.toBe(await starterRequestId("u2", 0, "Breakout"));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
