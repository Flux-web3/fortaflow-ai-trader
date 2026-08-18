import type {
  Backtest,
  BacktestMetrics,
  BacktestStatus,
  BacktestTrade,
  Direction,
  EquityPoint,
  RBucket,
  RiskRules,
  Session,
  Strategy,
  StrategyAction,
  StrategyCondition,
  StrategyStatus,
  StrategyVersion,
  Timeframe,
} from "@/lib/types";

/**
 * Translation layer between Postgres rows and the domain types in @/lib/types.
 *
 * Three things differ across that boundary and all of them live here, so no
 * service has to remember them:
 *
 *   1. Columns are snake_case; the domain types are camelCase.
 *   2. `exit` is awkward in SQL, so backtest_trades stores entry_price/exit_price
 *      while BacktestTrade keeps the shorter entry/exit.
 *   3. Postgres `numeric` is arbitrary-precision, so PostgREST is entitled to send
 *      it as a JSON string rather than a number. Every numeric column goes through
 *      num() below — cheap, and it removes a class of "NaN in the chart" bug that
 *      only shows up once a value exceeds what a float can hold exactly.
 *
 * The jsonb columns are cast to their domain types rather than validated. That is
 * a statement about our own writes — this app is the only writer, and it writes
 * through the same mappers — not a guess about foreign data. If a third party ever
 * writes to these tables, parse them here instead.
 */

/** Coerce a Postgres numeric (number, or string when precision demands it). */
const num = (value: number | string | null | undefined, fallback = 0): number =>
  value === null || value === undefined ? fallback : Number(value);

/* ------------------------------------------------------------------ */
/* strategies                                                          */
/* ------------------------------------------------------------------ */

export interface StrategyRow {
  id: string;
  user_id: string;
  name: string;
  description: string;
  market: string;
  instruments: string[];
  timeframe: Timeframe;
  sessions: Session[];
  status: StrategyStatus;
  tags: string[];
  entry_conditions: StrategyCondition[];
  exit_conditions: StrategyCondition[];
  actions: StrategyAction[];
  risk: RiskRules;
  version: string;
  stats: Strategy["stats"];
  created_at: string;
  updated_at: string;
}

export interface StrategyVersionRow {
  version: string;
  change_summary: string;
  win_rate_snapshot: number | string | null;
  net_return_snapshot: number | string | null;
  created_at: string;
}

/** The columns every strategy read needs. Spelled out so a later `select("*")` */
/** cannot start shipping columns the mapper does not know about. */
export const STRATEGY_COLUMNS =
  "id, user_id, name, description, market, instruments, timeframe, sessions, status, tags, " +
  "entry_conditions, exit_conditions, actions, risk, version, stats, created_at, updated_at";

export const STRATEGY_VERSION_COLUMNS =
  "version, change_summary, win_rate_snapshot, net_return_snapshot, created_at";

export function toStrategyVersion(row: StrategyVersionRow): StrategyVersion {
  // Both snapshots are nullable in the database and optional in TypeScript. With
  // exactOptionalPropertyTypes on, `winRateSnapshot: undefined` is a type error —
  // the key has to be absent, hence the conditional spreads.
  return {
    version: row.version,
    createdAt: row.created_at,
    changeSummary: row.change_summary,
    ...(row.win_rate_snapshot === null ? {} : { winRateSnapshot: num(row.win_rate_snapshot) }),
    ...(row.net_return_snapshot === null
      ? {}
      : { netReturnSnapshot: num(row.net_return_snapshot) }),
  };
}

/**
 * @param versions ascending by creation date — the detail page reverses them to
 *   show newest first, so handing it a descending list would silently invert the
 *   history.
 */
export function toStrategy(row: StrategyRow, versions: StrategyVersion[] = []): Strategy {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    market: row.market,
    instruments: row.instruments,
    timeframe: row.timeframe,
    sessions: row.sessions,
    status: row.status,
    tags: row.tags,
    entryConditions: row.entry_conditions,
    exitConditions: row.exit_conditions,
    actions: row.actions,
    risk: row.risk,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
    versions,
    // Deliberately empty. The schema has no backtest_ids/alert_ids columns on
    // purpose — they would be a second copy of foreign keys that is free to drift.
    // Nothing in the UI reads either field; the pages that need the relationship
    // query backtests/alerts by strategy_id instead.
    backtestIds: [],
    alertIds: [],
    stats: {
      trades: num(row.stats?.trades),
      winRate: num(row.stats?.winRate),
      profitFactor: num(row.stats?.profitFactor),
      netReturnPct: num(row.stats?.netReturnPct),
      expectancyR: num(row.stats?.expectancyR),
    },
  };
}

/** Column payload for inserting a strategy. `id` is left to the database. */
export function toStrategyInsert(
  strategy: Omit<Strategy, "id" | "versions" | "backtestIds" | "alertIds">,
  userId: string,
): Omit<StrategyRow, "id"> {
  return {
    user_id: userId,
    name: strategy.name,
    description: strategy.description,
    market: strategy.market,
    instruments: strategy.instruments,
    timeframe: strategy.timeframe,
    sessions: strategy.sessions,
    status: strategy.status,
    tags: strategy.tags,
    entry_conditions: strategy.entryConditions,
    exit_conditions: strategy.exitConditions,
    actions: strategy.actions,
    risk: strategy.risk,
    version: strategy.version,
    stats: strategy.stats,
    created_at: strategy.createdAt,
    updated_at: strategy.updatedAt,
  };
}

/* ------------------------------------------------------------------ */
/* backtests                                                           */
/* ------------------------------------------------------------------ */

export interface BacktestTradeRow {
  id: string;
  traded_at: string;
  instrument: string;
  direction: Direction;
  entry_price: number | string;
  exit_price: number | string;
  r_multiple: number | string;
  pnl: number | string;
  session: Session;
}

export interface BacktestRow {
  id: string;
  user_id: string;
  strategy_id: string;
  strategy_version: string;
  instrument: string;
  timeframe: Timeframe;
  period_start: string;
  period_end: string;
  initial_capital: number | string;
  risk_per_trade_pct: number | string;
  status: BacktestStatus;
  run_at: string;
  metrics: BacktestMetrics;
  equity_curve: EquityPoint[];
  r_distribution: RBucket[];
  session_breakdown: Backtest["sessionBreakdown"];
  ai_summary: string;
  /**
   * Populated by PostgREST's embedding syntax, not a column. Backtest.strategyName
   * is denormalised in TypeScript but normalised in the database, so every read
   * joins the parent row to fill it in.
   */
  strategies?: { name: string } | null;
  backtest_trades?: BacktestTradeRow[] | null;
}

export const BACKTEST_TRADE_COLUMNS =
  "id, traded_at, instrument, direction, entry_price, exit_price, r_multiple, pnl, session";

export const BACKTEST_COLUMNS =
  "id, user_id, strategy_id, strategy_version, instrument, timeframe, period_start, period_end, " +
  "initial_capital, risk_per_trade_pct, status, run_at, metrics, equity_curve, r_distribution, " +
  `session_breakdown, ai_summary, strategies (name), backtest_trades (${BACKTEST_TRADE_COLUMNS})`;

export function toBacktestTrade(row: BacktestTradeRow): BacktestTrade {
  return {
    id: row.id,
    date: row.traded_at,
    instrument: row.instrument,
    direction: row.direction,
    entry: num(row.entry_price),
    exit: num(row.exit_price),
    rMultiple: num(row.r_multiple),
    pnl: num(row.pnl),
    session: row.session,
  };
}

export function toBacktest(row: BacktestRow): Backtest {
  const metrics = row.metrics ?? ({} as BacktestMetrics);
  return {
    id: row.id,
    strategyId: row.strategy_id,
    // A backtest cannot exist without its strategy (the foreign key cascades), so
    // the empty string is unreachable in practice — it is here because the embed
    // is typed as nullable, not because the data can be.
    strategyName: row.strategies?.name ?? "",
    strategyVersion: row.strategy_version,
    instrument: row.instrument,
    timeframe: row.timeframe,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    initialCapital: num(row.initial_capital),
    riskPerTradePct: num(row.risk_per_trade_pct),
    status: row.status,
    runAt: row.run_at,
    metrics: {
      totalTrades: num(metrics.totalTrades),
      winRate: num(metrics.winRate),
      profitFactor: num(metrics.profitFactor),
      netReturnPct: num(metrics.netReturnPct),
      avgR: num(metrics.avgR),
      avgWin: num(metrics.avgWin),
      avgLoss: num(metrics.avgLoss),
      maxDrawdownPct: num(metrics.maxDrawdownPct),
      maxLosingStreak: num(metrics.maxLosingStreak),
      maxWinningStreak: num(metrics.maxWinningStreak),
      expectancy: num(metrics.expectancy),
      riskReward: num(metrics.riskReward),
    },
    equityCurve: row.equity_curve ?? [],
    rDistribution: row.r_distribution ?? [],
    // Sorted here rather than in the query: PostgREST orders embedded resources
    // through a separate option that is easy to drop when the select string is
    // edited, and the DNA profile buckets these by hour, so order is not cosmetic.
    trades: (row.backtest_trades ?? [])
      .map(toBacktestTrade)
      .sort((a, b) => a.date.localeCompare(b.date)),
    sessionBreakdown: row.session_breakdown ?? [],
    aiSummary: row.ai_summary,
  };
}

/** Column payload for inserting a backtest. `id` is left to the database. */
export function toBacktestInsert(
  backtest: Omit<Backtest, "id" | "strategyName" | "trades">,
  userId: string,
): Omit<BacktestRow, "id" | "strategies" | "backtest_trades"> {
  return {
    user_id: userId,
    strategy_id: backtest.strategyId,
    strategy_version: backtest.strategyVersion,
    instrument: backtest.instrument,
    timeframe: backtest.timeframe,
    period_start: backtest.periodStart,
    period_end: backtest.periodEnd,
    initial_capital: backtest.initialCapital,
    risk_per_trade_pct: backtest.riskPerTradePct,
    status: backtest.status,
    run_at: backtest.runAt,
    metrics: backtest.metrics,
    equity_curve: backtest.equityCurve,
    r_distribution: backtest.rDistribution,
    session_breakdown: backtest.sessionBreakdown,
    ai_summary: backtest.aiSummary,
  };
}

/** Column payload for a backtest's trades, keyed to an already-inserted backtest. */
export function toBacktestTradeInserts(
  trades: BacktestTrade[],
  backtestId: string,
  userId: string,
): Record<string, unknown>[] {
  return trades.map((trade) => ({
    backtest_id: backtestId,
    user_id: userId,
    traded_at: trade.date,
    instrument: trade.instrument,
    direction: trade.direction,
    entry_price: trade.entry,
    exit_price: trade.exit,
    r_multiple: trade.rMultiple,
    pnl: trade.pnl,
    session: trade.session,
  }));
}
