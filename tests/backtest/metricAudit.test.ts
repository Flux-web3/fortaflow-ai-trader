/**
 * FFB-012 — metric audit ma-1: each metric is defined, undefined or not meaningful for a
 * given run, with sample caveats; no NaN, Infinity or stand-in value reaches displayed text.
 */
import { describe, expect, test } from "bun:test";

import {
  auditMetrics,
  MIN_DAYS_FOR_ANNUALISED,
  MIN_TRADES_FOR_RATES,
} from "../../src/lib/backtest/metricAudit.ts";
import { metricText } from "../../src/lib/backtest/metricView.ts";
import { computeMetrics } from "../../src/lib/backtest/metrics.ts";
import { percent, ratio, rMultiple } from "../../src/lib/format.ts";
import type { BacktestMetrics, BacktestTrade } from "../../src/lib/types/index.ts";

const DAY = 86_400_000;
const T0 = Date.UTC(2024, 0, 1);
function trade(i: number, pnl: number, dayOffset = i): BacktestTrade {
  const t = new Date(T0 + dayOffset * DAY).toISOString();
  return {
    id: `t${i}`,
    date: t,
    exitTime: t,
    instrument: "EURUSD",
    direction: "long",
    entry: 1,
    exit: 1,
    rMultiple: pnl > 0 ? 2 : pnl < 0 ? -1 : 0,
    pnl,
    session: "London",
  } as BacktestTrade;
}
function audit(trades: BacktestTrade[], days = 365, capital = 10_000) {
  const start = new Date(T0).toISOString();
  const end = new Date(T0 + days * DAY).toISOString();
  const metrics = computeMetrics(trades, capital, start, end);
  return {
    metrics,
    audit: auditMetrics({
      metrics,
      trades,
      initialCapital: capital,
      periodStart: start,
      periodEnd: end,
    }),
  };
}

describe("definitions and edge cases", () => {
  test("no trades: every trade-derived metric is undefined, not 0", () => {
    const { audit: a } = audit([]);
    for (const k of [
      "winRate",
      "profitFactor",
      "avgR",
      "expectancy",
      "avgWin",
      "avgLoss",
      "riskReward",
      "maxDrawdownPct",
      "sharpe",
      "sortino",
    ] as const) {
      expect(a.metrics[k]?.status).toBe("undefined");
    }
    expect(a.metrics.totalTrades?.status).toBe("ok");
  });

  test("all winners: profit factor and risk/reward are undefined (the stored 100 is a cap)", () => {
    const { metrics, audit: a } = audit(Array.from({ length: 40 }, (_, i) => trade(i, 50)));
    expect(metrics.profitFactor).toBe(100);
    expect(a.metrics.profitFactor).toMatchObject({ status: "undefined" });
    expect(a.metrics.profitFactor?.reason).toContain("cap, not a measurement");
    expect(a.metrics.riskReward?.status).toBe("undefined");
    expect(a.metrics.avgLoss?.status).toBe("undefined");
    expect(a.metrics.sortino?.status).toBe("undefined"); // no losing days
  });

  test("all losers: average win and risk/reward are undefined; profit factor 0 is real", () => {
    const { metrics, audit: a } = audit(Array.from({ length: 40 }, (_, i) => trade(i, -20)));
    expect(metrics.profitFactor).toBe(0);
    expect(a.metrics.profitFactor?.status).toBe("ok");
    expect(a.metrics.avgWin?.status).toBe("undefined");
    expect(a.metrics.riskReward?.status).toBe("undefined");
  });

  test(`fewer than ${MIN_TRADES_FOR_RATES} trades: rates shown with a small-sample caveat`, () => {
    const mixed = Array.from({ length: 12 }, (_, i) => trade(i, i % 3 ? 30 : -20));
    const { audit: a } = audit(mixed);
    expect(a.lowSample).toBe(true);
    expect(a.metrics.winRate?.status).toBe("ok");
    expect(a.metrics.winRate?.caveats.join(" ")).toContain("Only 12 closed trades");
  });

  test(`a window under ${MIN_DAYS_FOR_ANNUALISED} days withholds CAGR, Sharpe, Sortino and Calmar`, () => {
    const mixed = Array.from({ length: 40 }, (_, i) => trade(i, i % 3 ? 30 : -20, i % 20));
    const { metrics, audit: a } = audit(mixed, 30);
    expect(Number.isFinite(metrics.cagr)).toBe(true); // stored, but...
    for (const k of ["cagr", "sharpe", "sortino", "calmar"] as const)
      expect(a.metrics[k]?.status).toBe("not-meaningful");
    expect(a.metrics.cagr?.reason).toContain("30 days");
  });

  test("90-365 days: annualised figures shown, caveated as extrapolation", () => {
    const mixed = Array.from({ length: 40 }, (_, i) => trade(i, i % 3 ? 30 : -20, i * 3));
    const { audit: a } = audit(mixed, 180);
    expect(a.metrics.cagr?.status).toBe("ok");
    expect(a.metrics.cagr?.caveats.join(" ")).toContain("180-day window");
  });

  test("one trade: Sharpe undefined (fewer than two days of returns)", () => {
    const { audit: a } = audit([trade(0, 10)]);
    expect(a.metrics.sharpe?.status).toBe("undefined");
  });

  test("a blown account: CAGR -100 is a real value, drawdown defined", () => {
    const { metrics, audit: a } = audit(
      [trade(0, -6000), trade(1, -6000), ...Array.from({ length: 30 }, (_, i) => trade(i + 2, 0))],
      365,
    );
    expect(metrics.cagr).toBe(-100);
    expect(a.metrics.cagr?.status).toBe("ok");
  });

  test("money metrics carry the indicative caveat when sizing was risk-normalised", () => {
    const trades = Array.from({ length: 40 }, (_, i) => trade(i, i % 3 ? 30 : -20));
    const start = new Date(T0).toISOString();
    const end = new Date(T0 + 365 * DAY).toISOString();
    const metrics = computeMetrics(trades, 10_000, start, end);
    const a = auditMetrics({
      metrics,
      trades,
      initialCapital: 10_000,
      periodStart: start,
      periodEnd: end,
      moneyIndicative: true,
    });
    expect(a.metrics.avgWin?.caveats.join(" ")).toContain("indicative");
    expect(a.metrics.winRate?.caveats.join(" ")).not.toContain("indicative");
  });
});

describe("no NaN, Infinity or misleading stand-in reaches displayed text", () => {
  const scenarios: [string, BacktestTrade[], number][] = [
    ["empty", [], 365],
    ["one winner", [trade(0, 10)], 365],
    ["all winners", Array.from({ length: 40 }, (_, i) => trade(i, 5)), 365],
    ["all losers", Array.from({ length: 40 }, (_, i) => trade(i, -5)), 365],
    ["breakeven", Array.from({ length: 40 }, (_, i) => trade(i, 0)), 365],
    ["same day", [trade(0, 5, 0), trade(1, -5, 0)], 0],
    ["blown", [trade(0, -20_000)], 365],
    ["huge", Array.from({ length: 40 }, (_, i) => trade(i, 1e12)), 2],
  ];
  const fmt: Record<keyof BacktestMetrics, (v: number) => string> = {
    totalTrades: String,
    winRate: (v) => percent(v),
    profitFactor: (v) => ratio(v),
    netReturnPct: (v) => percent(v),
    avgR: (v) => rMultiple(v),
    avgWin: (v) => v.toFixed(2),
    avgLoss: (v) => v.toFixed(2),
    maxDrawdownPct: (v) => percent(v),
    maxLosingStreak: String,
    maxWinningStreak: String,
    expectancy: (v) => rMultiple(v),
    riskReward: (v) => ratio(v),
    sharpe: (v) => ratio(v),
    sortino: (v) => ratio(v),
    calmar: (v) => ratio(v),
    cagr: (v) => percent(v),
  };
  for (const [name, trades, days] of scenarios) {
    test(name, () => {
      const { metrics, audit: a } = audit(trades, days);
      for (const [k, v] of Object.entries(metrics) as [keyof BacktestMetrics, number][]) {
        expect(Number.isFinite(v)).toBe(true);
        const shown = metricText(a, k, fmt[k](v));
        expect(shown.text).not.toMatch(/NaN|Infinity|∞|undefined/);
        // The cap never reaches the screen as a profit factor or risk/reward.
        if ((k === "profitFactor" || k === "riskReward") && v === 100)
          expect(shown.text).toBe("n/a");
      }
      expect(JSON.stringify(a)).not.toMatch(/NaN|Infinity/);
    });
  }
});
