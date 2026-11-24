/** FFB-006: the engine input is exactly the stored version definition. */
import { describe, expect, test } from "bun:test";
import { rulesOfVersion } from "../../../src/lib/backtest/versionRules.ts";
import type { StrategyDefinition } from "../../../src/lib/types/index.ts";

const definition: StrategyDefinition = {
  name: "v1.0 rules",
  description: "as confirmed",
  market: "Forex",
  instruments: ["EUR/USD"],
  timeframe: "H1",
  sessions: ["London"],
  entryConditions: [
    {
      id: "a",
      category: "indicator",
      subject: "RSI(14)",
      operator: "above",
      value: "60",
      join: "IF",
    },
  ],
  exitConditions: [],
  actions: [],
  risk: {
    riskPerTradePct: 0.5,
    maxConcurrentPositions: 1,
    maxDailyLossPct: 0,
    stopLoss: "20 pips",
    takeProfit: "2R",
    positionSizing: "",
    maxBarsInTrade: 12,
  },
};

describe("rulesOfVersion", () => {
  test("carries every rule field of the snapshot unchanged", () => {
    const rules = rulesOfVersion(definition);
    expect(rules.name).toBe("v1.0 rules");
    expect(rules.sessions).toEqual(["London"]);
    expect(rules.entryConditions).toEqual(definition.entryConditions);
    expect(rules.risk).toBe(definition.risk);
    expect(rules.risk.maxBarsInTrade).toBe(12);
  });
  test("tolerates an older snapshot missing optional arrays (never invents rules)", () => {
    const older = { ...definition } as Partial<StrategyDefinition>;
    delete older.sessions;
    delete older.actions;
    const rules = rulesOfVersion(older as StrategyDefinition);
    expect(rules.sessions).toEqual([]);
    expect(rules.actions).toEqual([]);
  });
});
