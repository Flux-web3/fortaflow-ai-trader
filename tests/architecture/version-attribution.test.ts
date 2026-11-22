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
    expect(src).toMatch(/\.select\("id, definition, strategy_version_confirmations/);
    expect(src).toMatch(/const rules = rulesOfVersion\(resolved\.definition\)/);
  });
  test("runBacktest is given those rules, never the live strategy row", () => {
    const call = /runBacktest\(\{([\s\S]*?)\}\)/.exec(src)?.[1] ?? "";
    expect(call).toMatch(/strategy: rules,/);
    expect(call).not.toMatch(/^\s*strategy,\s*$/m);
  });
  test("there is exactly one engine call site in src", () => {
    const hits = execSync("grep -rln 'runBacktest(' src --include=*.ts --include=*.tsx", {
      cwd: new URL("../../", import.meta.url).pathname,
    })
      .toString()
      .trim()
      .split("\n")
      .filter((f) => !f.endsWith("engine.ts"));
    expect(hits).toEqual(["src/lib/services/backtestService.ts"]);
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
