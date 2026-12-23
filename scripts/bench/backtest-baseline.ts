/**
 * FFB-023: measure the replay, the part of a backtest that is our own code. Prints p50/p95 per
 * size as JSON. These are measurements of one machine, not targets: NAC-003.3 leaves targets
 * to the owner. Provider time is not included; `ops_backtest_outcomes` measures whole runs.
 *
 *   bun scripts/bench/backtest-baseline.ts
 */
import { cpus } from "node:os";
import { replayRules } from "../../src/lib/backtest/replay";
import { rulesOfVersion } from "../../src/lib/backtest/versionRules";
import type { Candle } from "../../src/lib/marketData/types";
import type { StrategyDefinition } from "../../src/lib/types";

const HOUR = 3_600_000;
const START = Date.UTC(2003, 0, 1);
function candles(n: number): Candle[] {
  const out: Candle[] = [];
  let price = 1.1;
  let s = 11;
  const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < n; i += 1) {
    const open = price;
    price *= 1 + (rand() - 0.5) * 0.003 + (1.1 - price) * 0.001;
    out.push([
      START + i * HOUR,
      open,
      Math.max(open, price) * 1.0006,
      Math.min(open, price) * 0.9994,
      price,
      1,
    ]);
  }
  return out;
}
const definition = {
  name: "Baseline",
  description: "",
  market: "Forex",
  instruments: ["EUR/USD"],
  timeframe: "H1",
  sessions: [],
  entryConditions: [
    {
      id: "c1",
      category: "price",
      subject: "Price",
      operator: "crosses_above",
      value: "1.1",
      join: "IF",
    },
  ],
  exitConditions: [],
  actions: [{ id: "a1", kind: "entry", label: "Enter long", detail: "Buy the next bar open" }],
  risk: {
    riskPerTradePct: 1,
    maxConcurrentPositions: 1,
    maxDailyLossPct: 0,
    stopLoss: "2 x ATR(14)",
    takeProfit: "2R",
    positionSizing: "Fixed fractional risk",
  },
} as unknown as StrategyDefinition;

const report = [];
for (const [bars, repeats] of [
  [1_000, 40],
  [10_000, 20],
  [50_000, 7],
  [200_000, 3],
] as const) {
  const data = candles(bars);
  const ms: number[] = [];
  let trades = 0;
  for (let i = 0; i < repeats; i += 1) {
    const from = performance.now();
    trades = replayRules({
      rules: rulesOfVersion(definition),
      strategyTimeframe: "H1",
      executionMs: HOUR,
      candles: data,
      instrument: "EUR/USD",
      initialCapital: 10_000,
      riskPerTradePct: 1,
      periodStart: new Date(START).toISOString(),
      periodEnd: new Date(START + bars * HOUR).toISOString(),
    }).trades.length;
    ms.push(performance.now() - from);
  }
  if (trades === 0) throw new Error("no trades: this would measure an idle replay");
  ms.sort((a, b) => a - b);
  const at = (q: number) => Math.round(ms[Math.min(ms.length - 1, Math.floor(q * ms.length))]!);
  report.push({ bars, trades, repeats, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) });
}
console.log(JSON.stringify({ cpu: cpus()[0]?.model, runtime: `bun ${Bun.version}`, report }));
