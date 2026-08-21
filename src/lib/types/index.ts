/** Core FortaFlow domain types. Shared by strategies, backtests, alerts and journal. */

export type Direction = "long" | "short";
export type StrategyStatus = "active" | "draft" | "archived" | "testing";
export type Session = "Asia" | "London" | "New York" | "Sydney";
export type Timeframe = "M1" | "M5" | "M15" | "M30" | "H1" | "H4" | "D1" | "W1";

export type ConditionCategory =
  | "instrument"
  | "session"
  | "price"
  | "indicator"
  | "structure"
  | "liquidity"
  | "volume"
  | "volatility"
  | "confirmation"
  | "risk"
  | "time";

export type ConditionOperator =
  | "equals"
  | "above"
  | "below"
  | "crosses_above"
  | "crosses_below"
  | "breaks"
  | "sweeps"
  | "within"
  | "is_true";

/** A single structured predicate. Never free text — this feeds backtests and alerts. */
export interface StrategyCondition {
  id: string;
  category: ConditionCategory;
  /** Left-hand subject, e.g. "RSI(14)", "Price", "Session". */
  subject: string;
  operator: ConditionOperator;
  /** Right-hand value, e.g. "55", "Previous Day High", "London". */
  value: string;
  /** How this joins the preceding condition in the group. */
  join: "IF" | "AND" | "OR";
  note?: string;
}

export interface StrategyAction {
  id: string;
  /** e.g. "Enter", "Exit", "Scale out". */
  kind: "entry" | "exit" | "stop" | "target" | "size";
  label: string;
  detail: string;
}

export interface RiskRules {
  riskPerTradePct: number;
  maxConcurrentPositions: number;
  maxDailyLossPct: number;
  stopLoss: string;
  takeProfit: string;
  positionSizing: string;
}

export interface StrategyVersion {
  version: string;
  createdAt: string;
  changeSummary: string;
  winRateSnapshot?: number;
  netReturnSnapshot?: number;
}

export interface Strategy {
  id: string;
  name: string;
  description: string;
  market: string;
  instruments: string[];
  timeframe: Timeframe;
  sessions: Session[];
  status: StrategyStatus;
  tags: string[];
  entryConditions: StrategyCondition[];
  exitConditions: StrategyCondition[];
  actions: StrategyAction[];
  risk: RiskRules;
  createdAt: string;
  updatedAt: string;
  version: string;
  versions: StrategyVersion[];
  backtestIds: string[];
  alertIds: string[];
  /** Rolled-up live stats shown in the library. */
  stats: {
    trades: number;
    winRate: number;
    profitFactor: number;
    netReturnPct: number;
    expectancyR: number;
  };
}

export interface EquityPoint {
  index: number;
  date: string;
  equity: number;
  /**
   * Negative or zero — the distance below the running peak, as a percentage.
   *
   * Negative because it is plotted directly as an underwater area chart, and both
   * producers (the journal curve in lib/analysis and the backtest curve in
   * lib/backtest/metrics) feed the same component. Note the deliberate contrast with
   * BacktestMetrics.maxDrawdownPct, which is a positive magnitude.
   */
  drawdownPct: number;
}

export interface RBucket {
  bucket: string;
  count: number;
}

export interface BacktestTrade {
  id: string;
  date: string;
  instrument: string;
  direction: Direction;
  entry: number;
  exit: number;
  rMultiple: number;
  pnl: number;
  session: Session;
}

export interface BacktestMetrics {
  totalTrades: number;
  winRate: number;
  profitFactor: number;
  netReturnPct: number;
  avgR: number;
  avgWin: number;
  avgLoss: number;
  /** Positive magnitude — a 8.4% peak-to-trough fall is 8.4, not -8.4. */
  maxDrawdownPct: number;
  maxLosingStreak: number;
  maxWinningStreak: number;
  expectancy: number;
  riskReward: number;
  /** Annualised return over annualised volatility of daily returns, risk-free rate 0. */
  sharpe: number;
  /** As Sharpe, but only downside deviation in the denominator. */
  sortino: number;
  /** Compound annual growth rate divided by the maximum drawdown that produced it. */
  calmar: number;
  /** Compound annual growth rate, as a percentage. */
  cagr: number;
}

/** A strategy rule the engine could not measure from price bars. */
export interface SkippedCondition {
  id: string;
  /** The rule as the trader wrote it. */
  label: string;
  /** Why it could not be tested, in a sentence they can act on. */
  reason: string;
}

/**
 * How a backtest was produced.
 *
 * Stored alongside the metrics because a profit factor with no provenance is a
 * rumour. Every field here answers a question a trader would be right to ask before
 * changing how they trade: which of my rules did you ignore, what did you assume
 * when my stop rule was vague, whose spread is this, and how far back did the data
 * really go.
 */
export interface BacktestDiagnostics {
  barsTested: number;
  firstBar: string;
  lastBar: string;
  direction: "long" | "short" | "both";
  /** Each entry rule restated as it was actually tested. */
  rulesTested: string[];
  skippedConditions: SkippedCondition[];
  /** Defaults substituted, simplifications made, anything else worth weighing. */
  notes: string[];
  costSummary: string;
  exitSummary: string;
  /** Worst drawdown including open positions — what the account actually felt. */
  maxOpenDrawdownPct: number;
  /** Signals declined because the stop would have been tighter than the spread. */
  signalsSkippedForCost: number;
  /** Which price feed served the bars, e.g. "Yahoo EUR/USD". */
  sourceLabel?: string;
  /** Set when the provider could not reach as far back as the trader asked. */
  dataNotice?: string | null;
}

export type BacktestStatus = "queued" | "running" | "complete" | "failed";

export interface Backtest {
  id: string;
  strategyId: string;
  strategyName: string;
  strategyVersion: string;
  instrument: string;
  timeframe: Timeframe;
  periodStart: string;
  periodEnd: string;
  initialCapital: number;
  riskPerTradePct: number;
  status: BacktestStatus;
  runAt: string;
  metrics: BacktestMetrics;
  equityCurve: EquityPoint[];
  rDistribution: RBucket[];
  trades: BacktestTrade[];
  sessionBreakdown: { session: Session; trades: number; winRate: number; netR: number }[];
  aiSummary: string;
  /** How the run was produced. Empty on runs written before provenance was recorded. */
  diagnostics: BacktestDiagnostics | null;
}

export interface StrategyDNA {
  strengths: string[];
  weaknesses: string[];
  bestConditions: string[];
  worstConditions: string[];
  bestSession: Session;
  bestTimeframe: Timeframe;
  consistencyScore: number;
  robustnessScore: number;
  volatilityFit: string;
  tradeFrequency: string;
}

export type AlertStatus = "active" | "triggered" | "paused" | "expired";

export interface AlertConditionState {
  id: string;
  label: string;
  state: "pending" | "waiting" | "met" | "failed";
  detail?: string;
  metAt?: string;
}

export interface Alert {
  id: string;
  name: string;
  strategyId?: string;
  strategyName?: string;
  instrument: string;
  timeframe: Timeframe;
  status: AlertStatus;
  createdAt: string;
  lastCheckedAt: string;
  triggeredAt?: string;
  naturalLanguage: string;
  conditions: AlertConditionState[];
  channels: ("push" | "email" | "in-app")[];
}

export type TradeOutcome = "win" | "loss" | "breakeven";

export interface JournalEntry {
  id: string;
  date: string;
  instrument: string;
  direction: Direction;
  strategyId?: string;
  strategyName: string;
  entry: number;
  exit: number;
  positionSize: number;
  riskPct: number;
  rMultiple: number;
  pnl: number;
  outcome: TradeOutcome;
  session: Session;
  adherenceScore: number;
  rulesFollowed: { rule: string; followed: boolean }[];
  notes: string;
  marketConditions: string;
  aiReview: string;
  screenshotAlt?: string;
}

export interface DashboardSnapshot {
  accountEquity: number;
  /** Sum of P&L over the last 30 days — the card is labelled with that period. */
  netPnl: number;
  winRate: number;
  profitFactor: number;
  avgR: number;
  maxDrawdownPct: number;
  /** Return since the journal began, against the starting balance. */
  equityChangePct: number;
  equityCurve: EquityPoint[];
  performanceStats: {
    avgWin: number;
    avgLoss: number;
    longestWinStreak: number;
    longestLossStreak: number;
    totalTrades: number;
  };
  topStrategies: { id: string; name: string; trades: number; winRate: number; netPnl: number }[];
  aiInsight: { headline: string; body: string; metrics: { label: string; value: string }[] };
  activeSession: Session;
}

export interface AnalyticsSnapshot {
  heatmap: { day: string; hour: string; pnl: number }[];
  sessionPerformance: { session: Session; netR: number; winRate: number; trades: number }[];
  strategyDistribution: { name: string; trades: number }[];
  volatilityExpectancy: { volatility: number; expectancy: number; label: string }[];
  monthlyReturns: { month: string; returnPct: number }[];
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  initials: string;
  onboarded: boolean;
}

/* ---------------- Stress testing ---------------- */

export type StressScenarioCategory = "edge" | "cost" | "execution" | "exit" | "regime";

export interface StressTestScenario {
  id: string;
  name: string;
  description: string;
  category: StressScenarioCategory;
}

export interface StressTestScenarioResult {
  scenario: StressTestScenario;
  trades: number;
  winRate: number;
  expectancy: number;
  profitFactor: number;
  netReturnPct: number;
  maxDrawdownPct: number;
  deltaExpectancyPct: number;
  status: "pass" | "warning" | "fail";
}

export type RobustnessBand =
  "Robust" | "Moderately Robust" | "Fragile" | "Experimental" | "Overfit Risk";

export interface StressTest {
  backtestId: string;
  strategyName: string;
  strategyVersion: string;
  runAt: string;
  baseline: {
    trades: number;
    winRate: number;
    expectancy: number;
    profitFactor: number;
    netReturnPct: number;
    maxDrawdownPct: number;
  };
  results: StressTestScenarioResult[];
  robustnessScore: number;
  band: RobustnessBand;
  summary: string;
  disclaimer: string;
}

/* ---------------- Strategy DNA ---------------- */

export interface StrategyDNAProfile {
  strategyName: string;
  performance: {
    trades: number;
    winRate: number;
    expectancy: number;
    profitFactor: number;
    avgR: number;
  };
  timing: {
    bestSession: Session;
    bestHour: number;
    bestDay: string;
    bestMonth: string;
    sessions: { session: Session; netR: number; winRate: number; trades: number }[];
    hours: { hour: number; netR: number; trades: number }[];
    days: { day: string; netR: number; trades: number }[];
    months: { month: string; netR: number; trades: number }[];
  };
  market: { regime: string; trades: number; winRate: number; netR: number; expectancy: number }[];
  risk: {
    maxDrawdownR: number;
    maxDrawdownPct: number;
    longestLosingStreak: number;
    recoveryTrades: number;
    avgLossR: number;
  };
  execution: {
    label: string;
    expectancy: number;
    deltaPct: number;
    sensitivity: "low" | "medium" | "high";
  }[];
  narrative: string;
}

/* ---------------- Adherence ---------------- */

export type AdherenceCategory = "entry" | "risk" | "exit" | "session" | "condition";

export interface AdherenceViolation {
  id: string;
  category: AdherenceCategory;
  type: string;
  rule: string;
  explanation: string;
  rCost: number;
}

export interface TradeAdherence {
  entryId: string;
  overallScore: number;
  /**
   * Share of this category's rules that were followed, or null when the trade's
   * checklist had no rule in that category. null is not 0 and not 100 — a plan
   * with no exit rule has neither failed nor passed on exits, and the review page
   * shows a dash for it rather than inventing a score.
   */
  entryScore: number | null;
  riskScore: number | null;
  exitScore: number | null;
  sessionScore: number | null;
  conditionScore: number | null;
  violations: AdherenceViolation[];
  aiExplanation: string;
}

export interface AdherenceTrendPoint {
  date: string;
  score: number;
  rMultiple: number;
  instrument: string;
}

export interface ViolationSummary {
  type: string;
  category: AdherenceCategory;
  count: number;
  avgRCost: number;
  totalRCost: number;
}

/* ---------------- Connected broker accounts ---------------- */

export type BrokerPlatform = "mt4" | "mt5" | "ctrader";

export type BrokerConnectionStatus = "pending" | "connected" | "syncing" | "error" | "disconnected";

/**
 * A trading account the user has linked, plus the snapshot from its last sync.
 *
 * Nothing secret is on this type by design. The MT investor password is held by
 * MetaApi and never stored here; cTrader's tokens live in a table the browser
 * cannot read. `externalAccountId` is the provider's own id and is useless
 * without the server-side credentials that address it.
 */
export interface BrokerConnection {
  id: string;
  platform: BrokerPlatform;
  label: string;
  accountLogin: string;
  /** MT only — the broker's trading server. Empty for cTrader, which has none. */
  server: string;
  isLive: boolean;
  status: BrokerConnectionStatus;
  brokerName: string;
  currency: string;
  balance: number | null;
  /** null when the provider only answers with balance, as cTrader does. */
  equity: number | null;
  leverage: number | null;
  lastSyncedAt: string | null;
  /** A sentence for the user, not a status code. Empty when nothing is wrong. */
  lastError: string;
  syncedTrades: number;
  createdAt: string;
}

/**
 * One realised trade as the broker reports it — a read-only mirror, rebuilt on
 * every sync. Distinct from JournalEntry, which is the trader's own editable
 * record of the same event.
 */
export interface BrokerTrade {
  id: string;
  connectionId: string;
  symbol: string;
  /** null for deposits, withdrawals and credit adjustments, which have no side. */
  direction: Direction | null;
  volume: number;
  entryPrice: number | null;
  exitPrice: number | null;
  openedAt: string | null;
  closedAt: string;
  profit: number;
  commission: number;
  swap: number;
  netPnl: number;
  comment: string;
}
