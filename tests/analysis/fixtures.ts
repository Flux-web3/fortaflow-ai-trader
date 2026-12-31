/**
 * Hand-built backtests for the analysis-layer regression tests (Monte Carlo, Strategy DNA).
 *
 * Synthetic and labelled as such. Nothing here is market data or a performance record: the
 * R-multiples, timestamps and prices are chosen so a test can state its expected value by
 * hand. Only the fields the analysis functions read are meaningful; the rest are filled
 * with neutral values so the objects satisfy the `Backtest` type.
 */

import type {
  Backtest,
  BacktestMetrics,
  BacktestTrade,
  Session,
  Timeframe,
} from "../../src/lib/types/index.ts";

export interface TradeSpec {
  r: number;
  /** ISO timestamp of the entry; the DNA profile buckets by its UTC hour, weekday and month. */
  date?: string;
  session?: Session;
  /** Entry and exit prices; only their ratio matters (the DNA "range" buckets). */
  entry?: number;
  exit?: number;
}

const NEUTRAL_METRICS: BacktestMetrics = {
  totalTrades: 0,
  winRate: 0,
  profitFactor: 0,
  netReturnPct: 0,
  avgR: 0,
  avgWin: 0,
  avgLoss: 0,
  maxDrawdownPct: 0,
  maxLosingStreak: 0,
  maxWinningStreak: 0,
  expectancy: 0,
  riskReward: 0,
  sharpe: 0,
  sortino: 0,
  calmar: 0,
  cagr: 0,
};

export function trade(spec: TradeSpec, index: number): BacktestTrade {
  const date = spec.date ?? new Date(Date.UTC(2024, 0, 1, 8) + index * 86_400_000).toISOString();
  const entry = spec.entry ?? 100;
  return {
    id: `t-${index}`,
    date,
    instrument: "EURUSD",
    direction: "long",
    entry,
    exit: spec.exit ?? entry + spec.r,
    rMultiple: spec.r,
    pnl: spec.r * 100,
    session: spec.session ?? "London",
  };
}

export interface BacktestSpec {
  id?: string;
  timeframe?: Timeframe;
  initialCapital?: number;
  riskPerTradePct?: number;
  trades: TradeSpec[];
  metrics?: Partial<BacktestMetrics>;
  finalEquity?: number;
}

export function backtest(spec: BacktestSpec): Backtest {
  const initialCapital = spec.initialCapital ?? 10_000;
  const trades = spec.trades.map(trade);
  return {
    id: spec.id ?? "bt-fixture-1",
    strategyId: "s-fixture",
    strategyName: "Fixture strategy",
    strategyVersion: "v1.0",
    strategyVersionId: null,
    instrument: "EURUSD",
    timeframe: spec.timeframe ?? "H1",
    periodStart: "2024-01-01T00:00:00.000Z",
    periodEnd: "2024-12-31T00:00:00.000Z",
    initialCapital,
    riskPerTradePct: spec.riskPerTradePct ?? 1,
    status: "complete",
    runAt: "2024-12-31T12:00:00.000Z",
    metrics: { ...NEUTRAL_METRICS, totalTrades: trades.length, ...spec.metrics },
    equityCurve:
      spec.finalEquity === undefined
        ? []
        : [
            {
              index: trades.length,
              date: "2024-12-31T00:00:00.000Z",
              equity: spec.finalEquity,
              drawdownPct: 0,
            },
          ],
    rDistribution: [],
    trades,
    sessionBreakdown: [],
    aiSummary: "",
    diagnostics: null,
  };
}
