/**
 * Same-bar stop/target ambiguity study — evidence for the open fill-model decision.
 *
 *   bun scripts/research/same-bar-study.ts <dir-of-binance-vision-1m-csv> [out.json]
 *
 * RESEARCH ONLY. Not part of the product, changes nothing in the engine, and its output is
 * not a performance claim about any strategy.
 *
 * What it does
 *   1. Aggregates 1-minute klines into the execution timeframe of each shipped starter
 *      template (UTC-aligned; a bucket is kept only when all of its minutes are present).
 *   2. Runs the UNCHANGED engine (`replayRules`, fill model fm-1, stop-first) on those bars.
 *   3. For every trade whose exit reason is `stop-same-bar-as-target`, computes what the
 *      trade would have been under:
 *        - target-first  : exit at the target instead of the stop;
 *        - LTF-resolved  : the 1-minute bars inside the exit bar decide which level was
 *                          touched first; a minute that touches both stays unresolved and
 *                          falls back to stop-first;
 *        - excluded      : the ambiguous trade is dropped from the statistics.
 *
 * Why post-processing is exact here
 *   Both levels sit on the same exit bar, so the exit bar — and therefore every later entry
 *   — is identical under every policy. Two engine features could still couple trades to the
 *   outcome of an earlier one, and both are switched off in this study: trading costs (so a
 *   fill is the level itself and R is exactly level-to-entry over the initial stop distance)
 *   and the daily loss cap (which blocks later same-day entries after a loss). Instrument
 *   conditions are removed so the FX/metal templates can be exercised on the crypto bars;
 *   this tests bar mechanics, not those strategies' suitability for crypto.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replayRules } from "../../src/lib/backtest/replay.ts";
import type { StrategyRules } from "../../src/lib/backtest/engine.ts";
import { TIMEFRAMES } from "../../src/lib/backtest/calendar.ts";
import type { Candle } from "../../src/lib/marketData/types.ts";
import { starterStrategies } from "../../src/lib/templates/strategies.ts";
import type { BacktestTrade } from "../../src/lib/types/index.ts";

const MINUTE = 60_000;

type Minute = [number, number, number, number, number, number];

function loadMinutes(dir: string, symbol: string): Minute[] {
  const files = readdirSync(dir)
    .filter((f) => f.startsWith(`${symbol}-1m-`) && f.endsWith(".csv"))
    .sort();
  const rows: Minute[] = [];
  for (const file of files) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (!line || !/^\d/.test(line)) continue;
      const c = line.split(",");
      let t = Number(c[0]);
      if (t > 1e14) t = Math.floor(t / 1000); // 2025+ files are in microseconds
      rows.push([t, +c[1]!, +c[2]!, +c[3]!, +c[4]!, +c[5]!]);
    }
  }
  rows.sort((a, b) => a[0] - b[0]);
  return rows;
}

function aggregate(minutes: Minute[], barMs: number): Candle[] {
  const out: Candle[] = [];
  const need = barMs / MINUTE;
  let i = 0;
  while (i < minutes.length) {
    const start = Math.floor(minutes[i]![0] / barMs) * barMs;
    let j = i;
    let high = -Infinity;
    let low = Infinity;
    let volume = 0;
    while (j < minutes.length && minutes[j]![0] < start + barMs) {
      high = Math.max(high, minutes[j]![2]);
      low = Math.min(low, minutes[j]![3]);
      volume += minutes[j]![5];
      j += 1;
    }
    if (j - i === need) {
      out.push([start, minutes[i]![1], high, low, minutes[j - 1]![4], volume] as Candle);
    }
    i = j;
  }
  return out;
}

/** Index of the first minute at or after `t`. */
function lowerBound(minutes: Minute[], t: number): number {
  let lo = 0;
  let hi = minutes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (minutes[mid]![0] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

type Resolution = "stop" | "target" | "unresolved";

function resolveOnMinutes(
  minutes: Minute[],
  trade: BacktestTrade,
  barMs: number,
): { resolution: Resolution; minutesScanned: number } {
  const dir = trade.direction === "long" ? 1 : -1;
  const stop = trade.exit; // zero costs: the fill is the working stop level itself
  const target = trade.targetPrice!;
  const barStart = Date.parse(trade.exitTime!);
  let k = lowerBound(minutes, barStart);
  let scanned = 0;
  for (; k < minutes.length && minutes[k]![0] < barStart + barMs; k += 1) {
    const [, , high, low] = minutes[k]!;
    scanned += 1;
    const stopHit = dir > 0 ? low <= stop : high >= stop;
    const targetHit = dir > 0 ? high >= target : low <= target;
    if (stopHit && targetHit) return { resolution: "unresolved", minutesScanned: scanned };
    if (stopHit) return { resolution: "stop", minutesScanned: scanned };
    if (targetHit) return { resolution: "target", minutesScanned: scanned };
  }
  // Not expected: the bar's range touched both levels, so some minute must. Kept as
  // unresolved (stop-first) rather than guessed.
  // Should not happen: the bar's range touched both levels, so some minute must.
  return { resolution: "unresolved", minutesScanned: scanned };
}

interface Stats {
  trades: number;
  winRatePct: number;
  expectancyR: number;
  netR: number;
  profitFactor: number | null;
  maxDrawdownR: number;
  compoundedReturnPct: number;
}

function stats(rs: number[], riskPct: number): Stats {
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r < 0);
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = -losses.reduce((a, b) => a + b, 0);
  let eq = 0;
  let peak = 0;
  let dd = 0;
  let equity = 1;
  for (const r of rs) {
    eq += r;
    peak = Math.max(peak, eq);
    dd = Math.min(dd, eq - peak);
    equity *= 1 + (riskPct / 100) * r;
  }
  const n = rs.length;
  const r2 = (x: number) => Number(x.toFixed(2));
  return {
    trades: n,
    winRatePct: n ? r2((wins.length / n) * 100) : 0,
    expectancyR: n ? Number((rs.reduce((a, b) => a + b, 0) / n).toFixed(3)) : 0,
    netR: r2(rs.reduce((a, b) => a + b, 0)),
    profitFactor: grossLoss > 0 ? r2(grossWin / grossLoss) : null,
    maxDrawdownR: r2(dd),
    compoundedReturnPct: r2((equity - 1) * 100),
  };
}

interface Variant {
  label: string;
  stopLoss?: string;
  takeProfit?: string;
}

/**
 * The shipped exit rules first, then a sensitivity grid. Same-bar ambiguity needs one bar to
 * span both levels, so it grows as the stop and target move closer to entry relative to the
 * bar's range. The grid replaces each template's stop/target text (and with it any trailing
 * rule) to show that dependence; it is not a recommendation of these settings.
 */
const VARIANTS: Variant[] = [
  { label: "as shipped" },
  { label: "1.0x ATR stop / 1R target", stopLoss: "1x ATR(14)", takeProfit: "1R" },
  { label: "0.5x ATR stop / 1R target", stopLoss: "0.5x ATR(14)", takeProfit: "1R" },
  { label: "0.5x ATR stop / 0.5R target", stopLoss: "0.5x ATR(14)", takeProfit: "0.5R" },
];

function rulesFor(template: (typeof starterStrategies)[number], variant: Variant): StrategyRules {
  return {
    name: template.name,
    description: template.description,
    sessions: template.sessions,
    entryConditions: template.entryConditions.filter((c) => c.category !== "instrument"),
    exitConditions: template.exitConditions,
    actions: template.actions,
    risk: {
      ...template.risk,
      maxDailyLossPct: 0,
      ...(variant.stopLoss ? { stopLoss: variant.stopLoss } : {}),
      ...(variant.takeProfit ? { takeProfit: variant.takeProfit } : {}),
    },
  };
}

const dir = process.argv[2];
if (!dir) {
  console.error("usage: bun scripts/research/same-bar-study.ts <csv-dir> [out.json]");
  process.exit(2);
}

const results: unknown[] = [];
for (const symbol of ["BTCUSDT", "ETHUSDT"]) {
  const minutes = loadMinutes(dir, symbol);
  for (const template of starterStrategies) {
    const barMs = TIMEFRAMES[template.timeframe].durationMs;
    const candles = aggregate(minutes, barMs);
    for (const variant of VARIANTS) {
      const run = replayRules({
        rules: rulesFor(template, variant),
        candles,
        instrument: symbol,
        productType: "spot",
        executionMs: barMs,
        strategyTimeframe: template.timeframe,
        initialCapital: 10_000,
        riskPerTradePct: template.risk.riskPerTradePct,
        periodStart: new Date(candles[0]![0]).toISOString(),
        periodEnd: new Date(candles.at(-1)![0] + barMs).toISOString(),
        costs: { spread: 0, slippage: 0, commissionRate: 0 },
      });

      const details = run.diagnostics.tradeDetails ?? [];
      const reasonOf = new Map(details.map((d) => [d.id, d.exitReason]));
      const stopFirst: number[] = [];
      const targetFirst: number[] = [];
      const ltf: number[] = [];
      const excluded: number[] = [];
      const counts = { ambiguous: 0, ltfStop: 0, ltfTarget: 0, ltfUnresolved: 0, entryBar: 0 };
      const exitReasons: Record<string, number> = {};

      for (const trade of run.trades) {
        const reason = reasonOf.get(trade.id) ?? "unknown";
        exitReasons[reason] = (exitReasons[reason] ?? 0) + 1;
        if (reason !== "stop-same-bar-as-target") {
          for (const list of [stopFirst, targetFirst, ltf, excluded]) list.push(trade.rMultiple);
          continue;
        }
        counts.ambiguous += 1;
        if (trade.entryTime === trade.exitTime) counts.entryBar += 1;
        const dir = trade.direction === "long" ? 1 : -1;
        const stopDist = Math.abs(trade.entry - trade.stopPrice!);
        const rTarget = Number(((dir * (trade.targetPrice! - trade.entry)) / stopDist).toFixed(2));
        stopFirst.push(trade.rMultiple);
        targetFirst.push(rTarget);
        const { resolution } = resolveOnMinutes(minutes, trade, barMs);
        if (resolution === "target") {
          counts.ltfTarget += 1;
          ltf.push(rTarget);
        } else {
          if (resolution === "stop") counts.ltfStop += 1;
          else counts.ltfUnresolved += 1;
          ltf.push(trade.rMultiple);
        }
      }

      const risk = template.risk.riskPerTradePct;
      results.push({
        symbol,
        template: template.name,
        variant: variant.label,
        timeframe: template.timeframe,
        bars: candles.length,
        period: [
          new Date(candles[0]![0]).toISOString().slice(0, 10),
          new Date(candles.at(-1)![0]).toISOString().slice(0, 10),
        ],
        exitReasons,
        ...counts,
        ambiguousPct: run.trades.length
          ? Number(((counts.ambiguous / run.trades.length) * 100).toFixed(2))
          : 0,
        policies: {
          stopFirst: stats(stopFirst, risk),
          targetFirst: stats(targetFirst, risk),
          ltfResolvedFallbackStop: stats(ltf, risk),
          excludeAmbiguous: stats(excluded, risk),
        },
      });
    }
  }
}

const json = JSON.stringify(
  {
    generatedAt: new Date().toISOString(),
    note: "Research study; zero costs, daily loss cap off, instrument conditions removed. Not a performance claim.",
    results,
  },
  null,
  2,
);
if (process.argv[3]) writeFileSync(process.argv[3], json);
console.log(json);
