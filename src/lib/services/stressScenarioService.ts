/**
 * FFB-013 — stress scenarios for a stored server backtest, run on the SAME data.
 *
 * Server runs do not retain their bars, so the window is re-fetched and must match the run's
 * stored input fingerprint exactly; the saved strategy version is replayed with the run's own
 * costs, account and contract; and the baseline re-run must reproduce the stored metrics.
 * If any of the three fails, the scenarios are unavailable and the page says why — a stress
 * comparison against different data or a different baseline would compare unlike things.
 */
import { TIMEFRAMES } from "@/lib/backtest/calendar";
import { compareInput } from "@/lib/backtest/inputFingerprint";
import type { ReplayInput } from "@/lib/backtest/replay";
import { rulesOfVersion } from "@/lib/backtest/versionRules";
import { runStressSuite, type StressSuiteResult } from "@/lib/stress/scenarios";
import { backtestService } from "@/lib/services/backtestService";
import { marketDataService } from "@/lib/services/marketDataService";
import { strategyService } from "@/lib/services/strategyService";
import type { Backtest } from "@/lib/types";

export type StressPageData =
  | { state: "missing" }
  | { state: "unavailable"; backtest: Backtest; reason: string }
  | { state: "ready"; backtest: Backtest; suite: StressSuiteResult };

export const stressScenarioService = {
  async run(backtestId: string): Promise<StressPageData> {
    const backtest = await backtestService.get(backtestId);
    if (!backtest) return { state: "missing" };
    const d = backtest.diagnostics;
    const unavailable = (reason: string): StressPageData => ({
      state: "unavailable",
      backtest,
      reason,
    });
    if (!d?.input || !d.costModel || !d.sizing) {
      return unavailable(
        "This run predates the cost, sizing and input-fingerprint records (engine 1.5.0), so it cannot be re-run under controlled changes. Run the backtest again to stress it.",
      );
    }
    const strategy = await strategyService.get(backtest.strategyId);
    const row = strategy?.versions.find((v) => v.id === backtest.strategyVersionId);
    if (!row?.definition) {
      return unavailable(
        "The saved strategy version this run replayed is not available, so it cannot be re-run.",
      );
    }
    const series = await marketDataService.candles({
      instrument: backtest.instrument,
      timeframe: backtest.timeframe,
      from: backtest.periodStart,
      to: backtest.periodEnd,
    });
    const match = compareInput(d.input, series.candles);
    if (match.state !== "identical") {
      return unavailable(
        `The price data for this window is no longer the data the run evaluated (${match.detail}). Stress scenarios run only on the exact evaluated bars.`,
      );
    }
    const value = (key: "spread" | "slippage" | "commission") =>
      d.costModel!.items.find((i) => i.key === key)?.value ?? 0;
    const conversion = d.sizing.conversion;
    const base: ReplayInput = {
      rules: rulesOfVersion(row.definition),
      strategyTimeframe: row.definition.timeframe,
      executionMs: TIMEFRAMES[backtest.timeframe].durationMs,
      candles: series.candles,
      instrument: backtest.instrument,
      initialCapital: backtest.initialCapital,
      riskPerTradePct: backtest.riskPerTradePct,
      periodStart: d.manifest?.dataset.clamped ?? backtest.periodStart,
      periodEnd: backtest.periodEnd,
      costs: {
        spread: value("spread"),
        slippage: value("slippage"),
        commissionRate: value("commission"),
      },
      ...(d.sizing.accountCurrency
        ? {
            account: {
              currency: d.sizing.accountCurrency,
              currencySource: d.sizing.accountCurrencySource ?? "default",
              ...(conversion?.kind === "fixed-user-rate" && conversion.rate
                ? {
                    fixedRate: {
                      rate: conversion.rate,
                      source: conversion.source,
                      asOf: conversion.asOf ?? "",
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(d.instrumentContract
        ? {
            contractSymbol: d.instrumentContract.symbol,
            productType: d.instrumentContract.products[0]!,
          }
        : {}),
    };
    const suite = runStressSuite(base, backtest.metrics);
    if (!suite.baselineMatchesStored) {
      return unavailable(
        "Re-running this version on the same bars did not reproduce the stored metrics, so a comparison would not be against this run. (This happens when the engine has changed since the run.)",
      );
    }
    return { state: "ready", backtest, suite };
  },
};
