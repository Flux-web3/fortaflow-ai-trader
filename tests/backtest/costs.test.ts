/**
 * FFB-010 — user costs: units, sources, bounds, and survival through
 * config -> validation -> engine -> persisted row (jsonb) -> reopened run.
 */
import { describe, expect, test } from "bun:test";

import {
  COST_BOUNDS,
  costModelRecord,
  costsDiffer,
  costUnitFor,
  validateCosts,
} from "../../src/lib/backtest/costs.ts";
import { runBacktest } from "../../src/lib/backtest/engine.ts";
import { instrumentSpec } from "../../src/lib/backtest/instrument.ts";
import { buildManifest, assumptionDifferences } from "../../src/lib/backtest/manifest.ts";
import { toBacktest, toBacktestInsert, type BacktestRow } from "../../src/lib/supabase/rows.ts";
import type { Backtest } from "../../src/lib/types/index.ts";
import { crossBar, crossUp, flat, longStrategy, runInput, toCandles } from "./fixtures.ts";

describe("cost units", () => {
  test("FX in pips of the registry contract; everything else in price units", () => {
    expect(costUnitFor("EURUSD")).toEqual({ label: "pip", plural: "pips", size: 0.0001 });
    expect(costUnitFor("USD/JPY")).toEqual({ label: "pip", plural: "pips", size: 0.01 });
    expect(costUnitFor("BTCUSDT").plural).toBe("price units");
    expect(costUnitFor("XAU/USD").plural).toBe("price units");
  });
});

describe("validateCosts", () => {
  test("converts pips and percent to the engine's units and records the source", () => {
    const r = validateCosts("EURUSD", { spread: 1.2, slippage: 0.3, commissionPct: 0.005 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.overrides.spread).toBeCloseTo(0.00012, 12);
    expect(r.overrides.slippage).toBeCloseTo(0.00003, 12);
    expect(r.overrides.commissionRate).toBeCloseTo(0.00005, 12);
    expect(r.sources).toEqual({ spread: "user", slippage: "user", commission: "user" });
  });

  test("absent values stay defaults", () => {
    const r = validateCosts("EURUSD", { spread: 2 });
    expect(r.ok && r.sources).toEqual({
      spread: "user",
      slippage: "default",
      commission: "default",
    });
    expect(r.ok && Object.keys(r.overrides)).toEqual(["spread"]);
  });

  test("zero is a valid explicit cost (not 'absent')", () => {
    const r = validateCosts("EURUSD", { spread: 0 });
    expect(r.ok && r.overrides.spread).toBe(0);
    expect(r.ok && r.sources.spread).toBe("user");
  });

  test("bounds: negative, non-finite and out-of-range values are refused per field", () => {
    const r = validateCosts("EURUSD", {
      spread: -0.1,
      slippage: COST_BOUNDS.pips.slippage + 1,
      commissionPct: Number.POSITIVE_INFINITY,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.map((e) => e.field)).toEqual(["spread", "slippage", "commissionPct"]);
  });
});

describe("the cost model record", () => {
  test("states unit, applicability and source for each item, and that financing is not modelled", () => {
    const rec = costModelRecord(
      "EURUSD",
      { spread: 0.00012, slippage: 0.00003, commissionRate: 0 },
      { spread: "user" },
    );
    expect(rec.version).toBe("cm-1");
    expect(rec.items.map((i) => [i.key, i.unit, i.display, i.source])).toEqual([
      ["spread", "price-round-trip", "1.2 pips round trip", "user"],
      ["slippage", "price-per-side", "0.3 pips per side", "default"],
      ["commission", "fraction-of-notional-per-side", "0% per side", "default"],
    ]);
    expect(rec.financing.modelled).toBe(false);
    expect(rec.quoteCurrency).toBe("USD");
  });

  test("costsDiffer separates a cost change from an identical cost model", () => {
    const a = costModelRecord("EURUSD", { spread: 0.00012, slippage: 0.00003, commissionRate: 0 });
    const b = costModelRecord(
      "EURUSD",
      { spread: 0.0002, slippage: 0.00003, commissionRate: 0 },
      { spread: "user" },
    );
    expect(costsDiffer(a, a)).toBe(false);
    expect(costsDiffer(a, b)).toBe(true);
    expect(costsDiffer(a, undefined)).toBe(true);
  });
});

describe("costs survive config -> engine -> persisted row -> reopened run", () => {
  const candles = toCandles([
    ...flat(1990, 40),
    crossBar(),
    { open: 2001, high: 2001.5, low: 2000.5, close: 2001.2 },
    { open: 2002, high: 2006, low: 2001.5, close: 2005.5 },
    ...flat(2005.5, 20),
  ]);
  const strategy = longStrategy([crossUp(2000)], { stopLoss: "200 pips", takeProfit: "2R" });

  function persistAndReopen(costs: {
    spread?: number;
    slippage?: number;
    commissionPct?: number;
  }): Backtest {
    const checked = validateCosts("XAUUSD", costs);
    if (!checked.ok) throw new Error("invalid");
    const result = runBacktest(
      runInput(strategy, candles, {
        costs: { ...instrumentSpec("XAUUSD"), precision: 10, ...checked.overrides },
        costSources: checked.sources,
        account: { currency: "USD", currencySource: "default" },
      }),
    );
    const diagnostics = {
      ...result.diagnostics,
      manifest: buildManifest({
        kind: "server",
        strategy: { id: "s1", name: "x", versionId: "v1", version: "1.0", confirmed: true },
        instrument: "XAUUSD",
        diagnostics: result.diagnostics,
        dataset: {
          id: null,
          datasetFingerprint: null,
          source: "fixture",
          providerSymbol: null,
          timeframe: "H1",
          requested: { from: null, to: null },
          clamped: null,
          priceBasis: "fixture",
          volumeSemantics: "fixture",
          retention: "not-retained",
          retentionNote: "",
        },
        config: { initialCapital: 100_000, riskPerTradePct: 1 },
        lifecycle: { startedAt: "t0", completedAt: "t1", status: "computed" },
      }),
    };
    const insert = toBacktestInsert(
      {
        strategyId: "s1",
        strategyVersion: "1.0",
        strategyVersionId: "v1",
        instrument: "XAUUSD",
        timeframe: "H1",
        periodStart: "2024-01-01",
        periodEnd: "2024-01-04",
        initialCapital: 100_000,
        riskPerTradePct: 1,
        status: "complete",
        runAt: "2024-01-05T00:00:00Z",
        metrics: result.metrics,
        equityCurve: result.equityCurve,
        rDistribution: result.rDistribution,
        sessionBreakdown: result.sessionBreakdown,
        aiSummary: "",
        diagnostics,
      },
      "u1",
    );
    // What a jsonb column does to the payload: JSON in, JSON out.
    const stored = JSON.parse(JSON.stringify(insert)) as BacktestRow;
    expect(stored.diagnostics).toEqual(JSON.parse(JSON.stringify(diagnostics)));
    return toBacktest({ ...stored, id: "b1", strategies: { name: "x" }, backtest_trades: [] });
  }

  test("the user's values, units and sources are what the reopened run reports", () => {
    const reopened = persistAndReopen({ spread: 0.6, commissionPct: 0.01 });
    const items = reopened.diagnostics!.costModel!.items;
    expect(items.find((i) => i.key === "spread")).toMatchObject({
      value: 0.6,
      source: "user",
      display: "0.6 price units round trip",
    });
    expect(items.find((i) => i.key === "slippage")).toMatchObject({ source: "default" });
    expect(items.find((i) => i.key === "commission")).toMatchObject({
      value: 0.0001,
      source: "user",
    });
    expect(reopened.diagnostics!.manifest!.versions.costModel).toBe("cm-1");
  });

  test("two runs differing only in costs are reported as a cost difference, not a strategy difference", () => {
    const a = persistAndReopen({});
    const b = persistAndReopen({ spread: 1 });
    expect(costsDiffer(a.diagnostics!.costModel, b.diagnostics!.costModel)).toBe(true);
    // Same strategy version and same input data: the manifests agree on both.
    const diffs = assumptionDifferences(a.diagnostics!.manifest, b.diagnostics!.manifest);
    expect(diffs).not.toContain("strategy version");
    expect(diffs).not.toContain("input data (fingerprint)");
    expect(a.metrics.netReturnPct).not.toBe(b.metrics.netReturnPct);
  });
});
