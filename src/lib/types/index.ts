import type { StrategySpec } from "../strategy/spec/types";
import type {
  CostModelRecord,
  DataQualityRecord,
  FillModelRecord,
  InputFingerprint,
  InstrumentContract,
  MetricAuditRecord,
  RunManifest,
  SizingRecord,
} from "./quant";

export type * from "./quant";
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

/**
 * A single rule. Structured where the engine can be, in the trader's own words where it
 * cannot — and honest about which of the two it is.
 *
 * This used to say "never free text", and that was a claim about the *data* being made to
 * hold up a claim about the *product*: because every rule was a triple, every rule looked
 * testable. It was not true even then. The parser writes triples the builder catalog cannot
 * spell, `compileRules` files what it cannot compute under `skipped`, and a trader whose
 * actual rule is "wait for the London open to settle before entering" had nowhere to put it
 * except a `note` nobody reads or a subject/value pair invented to look structured. Rules
 * that matter were being left out of the strategy entirely, which is worse for correctness
 * than recording them plainly and saying they are not tested.
 */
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
  /**
   * The rule exactly as the trader wrote it, when they wrote it as a sentence.
   *
   * Present means this row was typed as prose and `text` is the authority on what it says:
   * every surface phrases the row from this string verbatim rather than assembling
   * `subject operator value`, and the compiler reports it under this wording too. The
   * triple is then a best-effort structuring of the same sentence — often empty strings,
   * sometimes a partial reading — and must never be shown to the trader in place of what
   * they actually said.
   *
   * Absent — the common case — means the row was built from the catalog and the triple is
   * the whole rule. Absent is not the same as empty: an empty string would make a built row
   * claim to be prose and print as nothing.
   *
   * Deliberately not a migration. Conditions live in a `jsonb` column, so an extra key rides
   * along on read and write for free; adding a column would have meant a schema change for a
   * field only the app ever interprets, and would have broken the `jsonb_build_object` shape
   * that migration 0009's `save_strategy_version` RPC and its backfill both build.
   */
  text?: string;
  /**
   * Multi-timeframe (Strategy Builder V1): the higher timeframe this condition is evaluated
   * on. Absent means the strategy's own (execution) timeframe — every definition saved
   * before V1. The engine reads the value only from completed higher-timeframe bars (the
   * latest one whose close is at or before the execution bar's close), never a forming one.
   * Like `text`, an optional key that rides in the conditions jsonb without a migration.
   */
  timeframe?: Timeframe;
  /** Extra completed higher-timeframe bars to look back (confirmed policy offset). */
  offset?: number;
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
  /**
   * Time-based exits as typed values (Sprint 03, AC-SB-03). Optional so every definition
   * saved before them keeps its exact meaning: absent means "not asked for", and the
   * engine still also reads the older free-text forms ("after 10 bars", "end of day").
   *   maxBarsInTrade   close at the close of the Nth bar after the entry bar.
   *   flatAtUtcDayEnd  close at the close of the last bar of each UTC calendar day.
   */
  maxBarsInTrade?: number;
  flatAtUtcDayEnd?: boolean;
}

/**
 * The rules as they stood at one version, frozen.
 *
 * This is the whole point of versioning, and until migration 0009 it did not
 * exist: `strategy_versions` recorded a label and a change summary but not the
 * definition, so a backtest labelled v1.0 pointed at a string rather than at
 * rules, and editing the strategy silently re-attributed every past result to
 * whatever the conditions had become.
 *
 * Wider than just the conditions on purpose. `timeframe`, `instruments` and
 * `sessions` all change what a backtest measures, so a version that changed only
 * the timeframe is still a different thing to have tested. `name` is here because
 * the AI summary quotes it back, and a stored result citing a name the strategy no
 * longer has reads as a bug even when the numbers are right.
 *
 * Kept structurally identical to the `jsonb_build_object` in migration 0009 — both
 * the backfill and the `save_strategy_version` RPC build this shape, so a key
 * renamed here has to be renamed there in the same commit.
 */
export interface StrategyDefinition {
  name: string;
  description: string;
  market: string;
  instruments: string[];
  timeframe: Timeframe;
  sessions: Session[];
  entryConditions: StrategyCondition[];
  exitConditions: StrategyCondition[];
  actions: StrategyAction[];
  risk: RiskRules;
  /**
   * A staged top-down workflow, when the strategy is one. Absent on every definition written
   * before it existed, so their stored hashes are unchanged.
   */
  workflow?: StagedWorkflowRules;
  /**
   * The canonical authoring spec (Strategy Builder V1), when the strategy has one. Like
   * `workflow`, the database adds the key only when it is set (migration 0024).
   */
  spec?: StrategySpec;
}

/** Whether a version's stored definition is the real snapshot or a later guess. */
export type DefinitionSource = "snapshot" | "reconstructed";

export interface StrategyVersion {
  version: string;
  createdAt: string;
  changeSummary: string;
  winRateSnapshot?: number;
  netReturnSnapshot?: number;
  /**
   * The rules this version was. Absent only on rows read through a query that did
   * not ask for it — the column itself is `not null`.
   */
  definition?: StrategyDefinition;
  /**
   * `reconstructed` means the definition is the strategy's state at the time
   * migration 0009 ran, not what this version actually contained — the real one had
   * already been overwritten and is not recoverable. Surfaced rather than hidden:
   * a reconstruction presented as a snapshot is worse than an absence, because the
   * trader has no reason to doubt it.
   */
  definitionSource?: DefinitionSource;
  /** The version row's id. Present on reads that select it (strategyService.get). */
  id?: string;
  /**
   * How this version was authored (migration 0022): mode, interpreter, the trader's
   * original text, the clarification conversation and attachment provenance. Kept as
   * stored; its shape is src/lib/strategy/draft.ts AuthoringRecord.
   */
  /** The version this one was edited from (migration 0023). Absent for a first version. */
  parentVersionId?: string;
  /** "root" | "child"; absent = saved before lineage was recorded (not guessed). */
  lineage?: "root" | "child";
  /** md5 of the stored definition; a confirmation binds the same hash. */
  definitionMd5?: string;
  authoring?: Record<string, unknown>;
  /**
   * Present only when the trader explicitly confirmed this exact version. A version
   * without it is saved but unconfirmed, and cannot be backtested.
   */
  confirmation?: {
    id: string;
    confirmedAt: string;
    definitionMd5: string;
    dispositions: { kind: string; subject: string; disposition: string }[];
  };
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
  /** Canonical authoring spec (migration 0024); absent on strategies built before V1. */
  spec?: StrategySpec;
  /** Staged setup -> confluence -> entry lifecycle the engine runs, when staged. */
  workflow?: StagedWorkflowRules;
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

/**
 * One price bar, in the row-per-bar shape every charting library takes.
 *
 * `time` is epoch milliseconds rather than an ISO string, because it is what the
 * engine already holds and what a chart's time scale wants — the ISO strings on
 * BacktestTrade exist for the database and for humans, and converting bars to
 * strings only to parse them back on the axis would cost a Date allocation per bar
 * on a series that can run to five figures.
 *
 * No volume field, deliberately. The chart the spec asks for draws price with
 * entry/exit/stop/target markers and nothing else, and volume would add a sixth
 * number to every bar for a series nothing renders. Whoever wants a volume pane has
 * the candles that produced these bars already — the engine is handed them.
 */
export interface BacktestBar {
  /** Bar open time, epoch milliseconds. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

/**
 * One completed trade.
 *
 * The first nine fields are columns in `backtest_trades` and predate the chart work.
 * Everything optional below is produced by the engine in memory, and since 0011 four of
 * them are stored too — so "optional" no longer means one thing, and a consumer that
 * treats it as one will be wrong about at least one case:
 *
 *   - `exitTime`, `stopPrice`, `targetPrice`, `units` are columns as of 0011. Present on
 *     any run backtested since it was applied, absent on every run stored before, because
 *     those columns are nullable and there was no honest value to backfill them with.
 *   - `entryTime` is always present on a trade read back, filled from `traded_at` — the
 *     two are the same instant, which is why 0011 adds no column for it.
 *   - `entryIndex` / `exitIndex` are never stored, deliberately. They index the `bars`
 *     array of the run that produced them, and that array is not persisted, so a stored
 *     value would keep looking valid while pointing at the wrong bar.
 *
 * Treat every optional field as absent rather than as "0" — a run stored before 0011 is
 * still a valid run, and the result page has to render it without markers rather than
 * placing them at price zero on 1 January 1970. `toBacktestTrade` omits the keys entirely
 * rather than setting them to undefined, so `in` and `?.` both give the right answer.
 */
export interface BacktestTrade {
  id: string;
  /**
   * The ENTRY bar's open time, ISO. Not the exit — see `exitTime`.
   *
   * Stored as `traded_at`, and load-bearing well beyond the chart: the DNA profile
   * buckets by its hour and every read sorts on it. `entryTime` below is the same
   * instant under a name that says which end of the trade it is.
   */
  date: string;
  instrument: string;
  direction: Direction;
  entry: number;
  exit: number;
  rMultiple: number;
  pnl: number;
  session: Session;

  /**
   * The bar the entry actually FILLED on, not the bar whose close produced the signal.
   *
   * The engine evaluates a signal at one bar's close and opens the position at the
   * next bar's open, so these are always one bar apart. Placing a marker on the signal
   * bar would draw every entry one bar early and, worse, one bar *before* the price it
   * claims to have been filled at was knowable.
   *
   * Duplicates `date` by construction — both are assigned from one expression in the
   * engine so they cannot drift. The duplication buys a symmetric `entryTime`/`exitTime`
   * pair at the call site, which is worth more than the bytes: `date` cannot be renamed
   * (it is a persisted column read by four other modules) and its name does not say
   * which end of the trade it marks.
   */
  entryTime?: string;
  /** The bar the exit filled on, ISO. A column as of 0011; absent on runs stored before. */
  exitTime?: string;
  /**
   * Index of the entry and exit bars into the `bars` array on the same run's result.
   *
   * Present so a chart can look a marker's bar up directly instead of scanning the
   * series for a matching timestamp — O(1) per marker rather than O(bars) per marker,
   * which on a few hundred trades over ten thousand bars is the difference between
   * instant and visibly slow.
   *
   * Only meaningful against the bars of the run that produced the trade. A trade read
   * back from the database has no bars to index into, which is the other reason these
   * are optional rather than required.
   */
  entryIndex?: number;
  exitIndex?: number;
  /**
   * The stop as it stood at entry — the distance risk was sized from, and what
   * `rMultiple` stays anchored to for the life of the trade.
   *
   * NOT necessarily the level the trade exited at. A trailing or break-even rule moves
   * the working stop after entry, so a stopped-out long can print an `exit` above this
   * price. A chart drawing this as a line and the exit as a marker will show the two
   * apart on those strategies; that is the truth of what happened, not a bug, but do
   * not label the line "exit price".
   */
  stopPrice?: number;
  /** The take-profit level, which nothing in the engine moves after entry. */
  targetPrice?: number;
  /**
   * Position size in units, unrounded.
   *
   * Deliberately not rounded the way `entry`, `exit` and `pnl` are: `pnl` was computed
   * from this exact value, and recording a tidier one would break the identity
   * `pnl = dir * (exit - entry) * units - commission` that the engine's tests use to
   * recover the stop distance.
   */
  units?: number;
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
/** How one higher timeframe was built and read in a run (engine 1.3.0+). */
export interface TimeframeProvenance {
  timeframe: string;
  calendar: string;
  aggregation: string;
  alignment: string;
  offsets: number[];
  bars: number;
  completeBars: number;
  incompleteBars: number;
  firstBar: string | null;
  lastBar: string | null;
}

/* -------------------------------------------------------------------------- */
/* Staged top-down workflow (setup -> confluence -> entry)                      */
/* -------------------------------------------------------------------------- */

/**
 * How a detected setup becomes confirmed. `on-close`: the setup bar's own close confirms it.
 * `next-bars`: a confirmation rule must hold on one of the next `withinBars` completed bars
 * of the setup timeframe, or the setup is rejected as not confirmed.
 */
export type WorkflowConfirmation =
  { mode: "on-close" } | { mode: "next-bars"; conditions: StrategyCondition[]; withinBars: number };

/** One lower-timeframe confluence requirement. Conditions join IF/AND/OR as anywhere else. */
export interface WorkflowConfluenceItem {
  id: string;
  label: string;
  timeframe: Timeframe;
  conditions: StrategyCondition[];
}

/**
 * The engine form of a staged, same-instrument top-down strategy. Every stage's conditions
 * are plain conditions without a `timeframe` tag; the stage's own timeframe applies to all
 * of them. Nothing here is optional by omission: "no invalidation" is both fields null, and
 * "no expiry" is `{ kind: "none" }`, so each is a recorded choice rather than a default.
 */
export interface StagedWorkflowRules {
  setup: {
    label: string;
    timeframe: Timeframe;
    direction: "long" | "short";
    conditions: StrategyCondition[];
    confirmation: WorkflowConfirmation;
  };
  confluence: {
    mode: "all" | "any" | "min-count";
    /** Required for `min-count`, ignored otherwise. */
    minCount: number | null;
    /** When true, item n counts only on a bar after item n-1 was met. */
    ordered: boolean;
    items: WorkflowConfluenceItem[];
  };
  entry: { label: string; timeframe: Timeframe; conditions: StrategyCondition[] };
  invalidation: {
    /** Price trading through the setup bar's far extreme (its low for a long setup). */
    price: { basis: "close" | "wick" } | null;
    /** An opposite pattern or any other rule on a stated timeframe. */
    conditions: { timeframe: Timeframe; conditions: StrategyCondition[] } | null;
  };
  expiry: { kind: "bars"; timeframe: Timeframe; bars: number } | { kind: "none" };
}

export type WorkflowState =
  "WAITING_FOR_SETUP" | "SETUP_DETECTED" | "WAITING_FOR_CONFLUENCE" | "WAITING_FOR_ENTRY";

export type WorkflowEventType =
  | "setup-detected"
  | "setup-confirmed"
  | "setup-not-confirmed"
  | "confluence-met"
  | "confluence-confirmed"
  | "entry-triggered"
  | "entry-filled"
  | "entry-declined"
  | "invalidated"
  | "expired"
  | "consumed";

export interface WorkflowEvent {
  /** Global order of the event within the run. */
  seq: number;
  /** Which setup (1-based, in detection order) the event belongs to. */
  setup: number;
  type: WorkflowEventType;
  /** The instant the information existed: the close of the execution bar that saw it. */
  time: string;
  /** Execution bar index of that decision. */
  barIndex: number;
  /** The timeframe whose bar produced the event, and that bar's open time. */
  timeframe: Timeframe;
  sourceBar: string;
  detail: string;
}

export interface WorkflowProvenance {
  executionTimeframe: Timeframe;
  setupTimeframe: Timeframe;
  confluenceTimeframes: Timeframe[];
  entryTimeframe: Timeframe;
  direction: "long" | "short";
  confirmation: string;
  confluence: string;
  invalidation: string;
  expiry: string;
  alignment: string;
  stages: { stage: string; label: string; rules: string[] }[];
  summary: {
    setupsDetected: number;
    setupsConfirmed: number;
    setupsNotConfirmed: number;
    setupsIgnoredWhileActive: number;
    invalidated: number;
    expired: number;
    entriesTriggered: number;
    entriesFilled: number;
    entriesDeclined: number;
    triggersIgnoredWhileUnavailable: number;
  };
  events: WorkflowEvent[];
  /** True when the event list was capped; the summary still counts everything. */
  eventsTruncated: boolean;
}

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
  /** Higher timeframes the run read, and exactly how (absent when none). */
  timeframes?: TimeframeProvenance[];
  /** The staged setup -> confluence -> entry lifecycle and its event trace (absent when unused). */
  workflow?: WorkflowProvenance;
  /** Which price feed served the bars, e.g. "Yahoo EUR/USD". */
  sourceLabel?: string;
  /** Set when the provider could not reach as far back as the trader asked. */
  dataNotice?: string | null;
  /**
   * The engine build that produced this run, e.g. "1.1.0".
   *
   * Here rather than in a column of its own for a reason worth stating: `diagnostics`
   * is a single jsonb column, so a new key inside it needs no migration and no change
   * to the row mappers — it round-trips on the next write for free. A parallel
   * `engine_version` column would have been the same fact, gated behind a schema
   * change, in a second place that could disagree with this one.
   *
   * Absent on every run written before the engine recorded itself. That absence is
   * information, not a gap to paper over: a stored backtest whose engine version is
   * unknown cannot be claimed to be reproducible, because the arithmetic that produced
   * its numbers is no longer identifiable. Do not default it to the current version.
   */
  engineVersion?: string;
  /*
   * SPR-06 / SPR-07 records (engine 1.5.0+). Absent on older runs: absence means "not
   * recorded", never "the current default applied".
   */
  /** The registry contract the run resolved (null: none, sizing was risk-normalised). */
  instrumentContract?: InstrumentContract | null;
  sizing?: SizingRecord;
  costModel?: CostModelRecord;
  fillModel?: FillModelRecord;
  /** Fingerprint of the exact bars the engine evaluated. */
  input?: InputFingerprint;
  dataQuality?: DataQualityRecord;
  metricAudit?: MetricAuditRecord;
  /** Signals the stress variant deliberately did not fill. */
  signalsSkippedByVariant?: number;
  /** The reproducibility manifest (service layer). */
  manifest?: RunManifest;
  /** Per-trade exit reason, size and costs (AC-009.5), keyed by trade id. */
  tradeDetails?: {
    id: string;
    exitReason: string;
    quantity: number | null;
    quantityUnit: "lot" | "coin" | null;
    baseUnits: number;
    spreadAndSlippage: number;
    commission: number;
  }[];
}

export type BacktestStatus = "queued" | "running" | "complete" | "failed";

export interface Backtest {
  id: string;
  strategyId: string;
  strategyName: string;
  /** The label. Human-facing, and the only link runs written before 0009 have. */
  strategyVersion: string;
  /**
   * The version row whose stored definition this run actually replayed.
   *
   * null for runs written before migration 0009 that could not be matched to a
   * version row, and for runs whose version row was deleted. The distinction the UI
   * cares about is between this being null (no rules on file) and the version row's
   * `definitionSource` being `reconstructed` (rules on file, but a guess).
   */
  strategyVersionId: string | null;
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
  /**
   * When something last evaluated this alert against price. ABSENT until something does.
   *
   * Optional rather than required, and the distinction is the whole point: no evaluator
   * exists yet. `supabase/functions/` has broker, coach, connector, integrations and
   * market-data, and none of them reads the `alerts` table, so `alerts.last_checked_at`
   * is null on every row in the database.
   *
   * It was previously required, which forced the row mapper to substitute `created_at`,
   * and both alert screens then printed "Last checked <the moment you saved it>" — an
   * alert that has never been looked at, reporting a check. Rendering the creation time
   * looked like the conservative choice and was in fact the only reading a trader could
   * not distinguish from a working monitor. A missing value has no such reading.
   */
  lastCheckedAt?: string;
  triggeredAt?: string;
  naturalLanguage: string;
  conditions: AlertConditionState[];
  /**
   * Where a trigger would be delivered. Nothing delivers anything yet.
   *
   * Not collected anywhere: the new-alert form has no channel field, so this is whatever
   * `alertService.create` writes. It wrote `["push", "in-app"]`, which the detail page
   * rendered as the trader's own delivery configuration and promised to push through.
   * There is no push registration, no email sender and no in-app inbox.
   */
  channels: ("push" | "email" | "in-app")[];
}

export type TradeOutcome = "win" | "loss" | "breakeven";

/**
 * Where a journal entry came from, which decides what may be edited without lying.
 *
 * `manual` is a trade the trader typed in themselves. `import` came from a CSV they
 * uploaded. `provider` was built from deals a broker reported through the MT5 connector.
 *
 * The distinction is not cosmetic. A `provider` entry's prices, volume and P&L are the
 * broker's record of what happened; a trader may still correct them, but the UI has to
 * say whose number it was showing first, because a silently overwritten broker figure is
 * indistinguishable afterwards from one the broker never sent.
 */
export type JournalEntrySource = "manual" | "import" | "provider";

/**
 * One picture attached to a journal entry.
 *
 * `storagePath` is an object key inside the PRIVATE `journal-images` bucket and is never
 * a URL. The bucket has no public route, so a path is not a capability: reaching the
 * bytes needs a signed URL minted for a caller whose `auth.uid()` matches the first
 * segment of the path, which is what the bucket's policies check. Storing a URL instead
 * would either mean a public bucket or a signed link rotting in the database after its
 * expiry — this way the link is minted at render time and the database keeps the fact
 * rather than the credential.
 */
export interface JournalEntryImage {
  id: string;
  /** Object key: `{userId}/{uuid}.{ext}`. Not a URL. */
  storagePath: string;
  /** The trader's own words about the picture. Doubles as the `alt` text. */
  caption: string;
  /** Display order, ascending. Stable so a re-render cannot reshuffle a trader's charts. */
  position: number;
  byteSize: number;
  contentType: string;
  createdAt: string;
}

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
  source: JournalEntrySource;
  /** Set only on `provider` entries: which synced account the deals came from. */
  providerAccountId?: string;
  /**
   * Set only on `provider` entries: the broker's position id the round turn was built
   * from. This is the idempotency key — it is what stops a second sync filing the same
   * closed trade twice, and it is backed by a partial unique index rather than by a
   * client-side check.
   */
  providerPositionExternalId?: string;
  /** Attached charts, ascending by `position`. Empty for an entry with none. */
  images: JournalEntryImage[];
}

/**
 * What a caller supplies to create a journal entry.
 *
 * The four omitted fields are all decided by the writer rather than the caller: `id` and
 * `aiReview` were already, and `source`, `images` and the two provider ids are set by
 * whichever service performs the write — the manual form cannot claim to be a broker
 * import, and the provider importer cannot be asked to supply a picture. Named rather
 * than written as an inline `Omit` at each call site because it is now four exclusions
 * deep and four copies of that drift.
 */
export type JournalEntryDraft = Omit<
  JournalEntry,
  "id" | "aiReview" | "source" | "images" | "providerAccountId" | "providerPositionExternalId"
>;

/**
 * A correction to an existing entry.
 *
 * Every field is optional because the edit form sends what changed. `id` is not in here:
 * it identifies the row and is passed separately, so that no patch object can be built
 * that appears to move an entry to a different id. Nor is `source` — a trade's origin is
 * a historical fact and re-labelling a broker import as manual would erase the one signal
 * that says whose numbers these were.
 */
export type JournalEntryPatch = Partial<
  Pick<
    JournalEntry,
    | "date"
    | "instrument"
    | "direction"
    | "strategyId"
    | "strategyName"
    | "entry"
    | "exit"
    | "positionSize"
    | "riskPct"
    | "rMultiple"
    | "pnl"
    | "outcome"
    | "session"
    | "adherenceScore"
    | "rulesFollowed"
    | "notes"
    | "marketConditions"
  >
>;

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

/**
 * A DashboardSnapshot plus the one thing the maths cannot know about itself.
 *
 * `buildDashboard` is a pure function over trades and a starting balance, so it
 * has no way to tell a balance the trader typed from the placeholder substituted
 * when they never did. `analyticsService` does know, because it made the read —
 * so the flag is attached at that boundary and the snapshot type stays honest
 * about what it can derive.
 *
 * When `startingEquitySet` is false, `accountEquity` and `equityChangePct` are
 * measured against a number nobody chose and must NOT be rendered as figures. A
 * new account that skipped the broker connection used to show "Account equity
 * $10,000" for exactly this reason.
 */
export interface DashboardView extends DashboardSnapshot {
  startingEquitySet: boolean;
}

/**
 * An AnalyticsSnapshot plus the same caveat, for the same reason.
 *
 * Only `monthlyReturns` divides by the starting balance, and it is empty until
 * there are trades — so an untouched account sees nothing misleading here. The
 * flag covers the case that remains: journalled trades, balance never set, which
 * would express every monthly return as a percentage of a placeholder.
 */
export interface AnalyticsView extends AnalyticsSnapshot {
  startingEquitySet: boolean;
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
  summary: string;
  disclaimer: string;
}

/* ---------------- Strategy DNA ---------------- */

/**
 * Trades taken to regain the peak after the deepest drawdown. `trades` is null whenever
 * the sample cannot answer: there was no drawdown, or it ends before the peak is regained.
 */
export interface DrawdownRecovery {
  status: "recovered" | "not-recovered" | "no-drawdown";
  trades: number | null;
}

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
    recovery: DrawdownRecovery;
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

/* ---------------- Monte Carlo ---------------- */

/**
 * How the resample draws from the observed R-multiples.
 *
 * "iid" draws each trade independently, which assumes one trade's outcome says
 * nothing about the next. "block" draws contiguous runs of trades, which keeps
 * whatever clustering the sample actually contains — losing streaks survive the
 * resample instead of being averaged away. Trading returns are rarely independent,
 * so a drawdown figure from the iid variant alone tends to be the optimistic one.
 */
export type MonteCarloMethod = "iid" | "block";

export interface MonteCarloPercentiles {
  p5: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
}

/** One checkpoint on the fan chart: the spread of simulated equity at a trade index. */
export interface MonteCarloBand extends MonteCarloPercentiles {
  /** Trades completed at this checkpoint. 0 is the starting balance, before any trade. */
  trade: number;
}

/** Share of paths whose equity fell to or below a given loss from the starting balance. */
export interface MonteCarloRuinLevel {
  /** Loss from the starting balance as a positive magnitude — 50 means half the account. */
  lossPct: number;
  probabilityPct: number;
}

export interface MonteCarloBucket {
  label: string;
  /** Inclusive lower edge, as a percentage. */
  from: number;
  /** Exclusive upper edge, as a percentage, except on the final bucket. */
  to: number;
  paths: number;
  sharePct: number;
}

/**
 * How much weight the figures deserve, decided by the number of trades resampled.
 *
 * A simulation over 8 trades reshuffles 8 numbers and prints percentiles to the same
 * decimal places as one over 800. Nothing in the arithmetic flags that, so this does,
 * and the page shows it beside the headline rather than in a tooltip.
 */
export interface MonteCarloReliability {
  level: "insufficient" | "indicative" | "usable" | "solid";
  headline: string;
  detail: string;
}

export interface MonteCarloResult {
  method: MonteCarloMethod;
  paths: number;
  tradesPerPath: number;
  /** Trades per drawn block. 1 for the iid variant. */
  blockLength: number;
  /** Percentiles of the final balance, in account currency. */
  finalEquity: MonteCarloPercentiles;
  /** Percentiles of the total return, as a percentage of the starting balance. */
  finalReturnPct: MonteCarloPercentiles;
  /** Percentiles of each path's worst peak-to-trough fall, as POSITIVE magnitudes. */
  maxDrawdownPct: MonteCarloPercentiles;
  bands: MonteCarloBand[];
  returnHistogram: MonteCarloBucket[];
  drawdownHistogram: MonteCarloBucket[];
  /** Share of paths that finished below the starting balance. */
  probabilityOfLossPct: number;
  /** Share of paths that touched the ruin threshold at any point, not only at the end. */
  probabilityOfRuinPct: number;
  ruinLadder: MonteCarloRuinLevel[];
  /** Where the run that actually happened sits in this distribution, 0–100. */
  observedReturnPercentile: number;
  observedDrawdownPercentile: number;
}

export interface MonteCarloSimulation {
  backtestId: string;
  strategyName: string;
  strategyVersion: string;
  /**
   * When the BACKTEST was run, not when this simulation was computed.
   *
   * The simulation is a pure function of the backtest, so it has no event time of its
   * own worth showing: re-deriving it a week later produces identical figures, and
   * stamping it "now" would imply a fresh measurement that had in fact not changed.
   */
  runAt: string;
  /** Derived from the backtest id, so the same run always yields the same figures. */
  seed: number;
  /** How many realised R-multiples every path was drawn from. The sample size. */
  sampleTrades: number;
  startingEquity: number;
  riskPerTradePct: number;
  /** Loss from the starting balance that counts as ruin, as a positive percentage. */
  ruinThresholdPct: number;
  observed: {
    finalEquity: number;
    netReturnPct: number;
    /** Positive magnitude, as BacktestMetrics.maxDrawdownPct. */
    maxDrawdownPct: number;
    expectancyR: number;
    winRatePct: number;
  };
  iid: MonteCarloResult;
  block: MonteCarloResult;
  reliability: MonteCarloReliability;
  /** What the two methods disagree about, in a sentence. */
  sequenceNote: string;
  summary: string;
  disclaimer: string;
}

/* ---------------- Streak probability ---------------- */

export interface StreakLadderRow {
  length: number;
  /** Probability of at least one losing run this long or longer, as a percentage. */
  atLeastOncePct: number;
  /** Expected count of non-overlapping runs of exactly this length or longer. */
  expectedRuns: number;
}

export interface StreakAnalysis {
  trades: number;
  /** Percentage, matching BacktestMetrics.winRate. */
  winRatePct: number;
  /** Share of trades that closed below breakeven, as a fraction 0–1. */
  lossRate: number;
  /** Trades that closed exactly at breakeven. They end a losing run without being one. */
  breakevenTrades: number;
  /** Longest run of consecutive losses in the trade record itself. */
  observedWorstStreak: number;
  /** Mean of the worst-streak distribution — what to expect on an average repeat. */
  expectedWorstStreak: number;
  /** Smallest length the worst streak reaches at least half the time. */
  medianWorstStreak: number;
  /** P(worst streak >= observed) as a percentage: how ordinary the observed run was. */
  observedStreakProbabilityPct: number;
  /** P(worst streak == length), for lengths with any meaningful mass. */
  worstStreakDistribution: { length: number; probabilityPct: number }[];
  ladder: StreakLadderRow[];
  verdict: string;
}

/* ---------------- Provider integrations ---------------- */

/**
 * The general provider platform that sits beside the MetaTrader-only types above.
 *
 * Every type in this section is the browser's half of the `integrations` Edge
 * Function's wire contract, and the names are the wire's names on purpose. The
 * `Public*` prefix is not decoration: it marks a projection that has had fields
 * deliberately removed before it was allowed near a browser. A `ProviderAccount`
 * inside the function carries the provider's untouched `raw` payload; a
 * `PublicAccount` does not, because that payload can contain a MetaApi account
 * token or an OAuth grant id and the page has no use for either.
 *
 * Nothing here may ever gain a credential field. If a page needs something to
 * render and the only source is a secret, the answer is that the provider
 * descriptor or the connection row should carry the rendered fact instead.
 *
 * These are the shapes returned by src/lib/services/integrationService.ts. They
 * are not row shapes — the mappers in src/lib/supabase/rows.ts convert rows into
 * them for the day the list reads go straight to Postgres through RLS.
 */

/** What a provider is. Drives wording and grouping in the connect UI, nothing else. */
export type ProviderKind = "broker" | "exchange";

/**
 * Which set of books an account keeps.
 *
 * Kept distinct from live/demo because a sandbox is not a demo: a demo account is
 * the provider's practice server against real prices, while a sandbox is a
 * separate deployment with invented prices, and a trader must never see figures
 * from one described as the other.
 */
export type AccountEnvironment = "live" | "demo" | "sandbox";

/**
 * Which segment of a provider a single account represents.
 *
 * This is why one credential grant can produce several accounts. One Binance key
 * reads spot, USD-M futures and COIN-M futures; one Kraken key reads spot and
 * futures; one Coinbase key reads every portfolio. The connect flow has to render
 * one to many of these without looking broken at either end.
 */
export type AccountSegment =
  "spot" | "margin" | "futures" | "options" | "funding" | "portfolio" | "trading";

/**
 * The same five words migration 0006 uses for `broker_connections.status`.
 *
 * Reused rather than reinvented so a trader reading one card on /connections and
 * one on /accounts is not being shown two different vocabularies for "this is
 * currently pulling".
 */
export type ConnectionStatus = "pending" | "connected" | "syncing" | "error" | "disconnected";

/**
 * Why something failed, in the one vocabulary the whole platform shares.
 *
 * The UI reads this rather than a status code because the four failures a trader
 * most needs told apart — a wrong key, a right key without the permission, a
 * network problem, and the provider being down — are indistinguishable in an HTTP
 * status and lead to four different next actions. Only the first two are the
 * trader's to fix.
 *
 * `retryable` travels beside it on the wire and is what decides whether a retry
 * button appears at all. Offering "try again" for a mistyped API key trains people
 * to press it forever.
 */
export type IntegrationErrorKind =
  | "auth"
  | "permission"
  | "rateLimit"
  | "network"
  | "timeout"
  | "providerDown"
  | "badRequest"
  | "notSupported"
  | "dataIntegrity"
  | "unknown";

/**
 * What a provider is able to tell us about, declared rather than assumed.
 *
 * The capability list is the whole reason no page in this app contains
 * `if (providerId === "binance")`. A provider that cannot serve funding payments
 * simply does not declare `fundingPayments`, and the requirements panel, the
 * sync scope and the "what FortaFlow can read" copy all fall out of the same
 * list. Adding a provider should change no UI code at all.
 *
 * `permissionIntrospection` is the one the security copy depends on: it means the
 * provider will tell us what a key is allowed to do, so connect and verify can
 * warn about a key carrying withdrawal permission instead of silently accepting
 * it. Where it is absent the UI has to say so, because "we did not check" and
 * "we checked and it was fine" are not the same promise.
 */
export type ProviderCapability =
  | "spot"
  | "margin"
  | "futures"
  | "options"
  | "forex"
  | "cfd"
  | "orders"
  | "openOrders"
  | "executions"
  | "positions"
  | "balances"
  | "transactions"
  | "deposits"
  | "withdrawals"
  | "fundingPayments"
  | "instruments"
  | "historicalBackfill"
  | "incrementalSync"
  | "realtime"
  | "serverTime"
  | "permissionIntrospection";

/**
 * The kinds of data a sync stores, as the UI counts them.
 *
 * A narrower list than ProviderCapability because several capabilities describe
 * an asset class rather than a dataset — "futures" is not a thing that can be
 * counted, "executions" is. Kept as its own union so the "what was last pulled"
 * line cannot accidentally try to render a count of "realtime".
 */
export type IntegrationDataset =
  "instruments" | "orders" | "executions" | "positions" | "balances" | "transactions";

/**
 * How many rows the last completed sync stored, by dataset.
 *
 * Partial rather than a full record because an absent key and a zero mean
 * different things to a trader: "this provider does not serve transactions" and
 * "this provider served no transactions in the window" both render as 0 in a full
 * record, and only one of them is worth investigating.
 */
export type PulledCounts = Partial<Record<IntegrationDataset, number>>;

/** Which of the three passes over an account's history a sync job is making. */
export type SyncMode = "initial" | "incremental" | "reconcile";

/**
 * Where a sync job is in its life.
 *
 * `queued` is not an error and must not look like one — it is what a job says for
 * the seconds between `sync` returning and the worker claiming the row. `running`
 * covers a backfill that will legitimately take several minutes across several
 * worker ticks.
 */
export type SyncJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

/**
 * How far through the job is.
 *
 * `total` is null for every provider that cannot say how much history exists
 * before it has finished walking it, which is most of them — a cursor-paginated
 * endpoint knows there is another page, not how many. The progress UI therefore
 * has to have an honest indeterminate state; showing 0% for an hour, or dividing
 * by null and rendering NaN, are both worse than admitting we do not know.
 */
export interface SyncProgress {
  done: number;
  total: number | null;
}

/**
 * Which auth flow a provider's connect UI runs.
 *
 * Mirrors `AuthKind` in `supabase/functions/integrations/core/capabilities.ts`. The two
 * are separate declarations of one contract, so a kind added on one side and not the
 * other is a wire mismatch the compiler cannot see: the descriptor is serialised as
 * JSON, so a `kind` the frontend union does not list arrives as a valid string and
 * fails at the switch instead of at the boundary. Change both together.
 *
 * `oauth2` redirects. `hmac`, `ed25519` and `bearer` render the generated form from
 * `authFields`. No registered provider declares `oauth2` today, so that branch is
 * unreachable until one does — see `docs/integrations/adding-a-provider.md`.
 *
 * `connector` renders NEITHER, and that is the one case worth stating explicitly
 * because the fallback is wrong rather than merely unstyled: MetaTrader has no
 * credential to collect, so `authFields` is empty, and a form generated from an empty
 * field list is a submit button that sends nothing. What belongs there is the pairing
 * panel — a short-lived code for the trader to paste into the connector they installed.
 * `bridge` was removed when MetaTrader stopped going through MetaApi.
 */
export type AuthKind = "hmac" | "ed25519" | "oauth2" | "bearer" | "connector";

/**
 * One credential input on the connect form.
 *
 * The form is generated from these, never written per provider. `type` is only
 * ever the three the wire contract allows; `password` means the browser must not
 * offer to remember it, and `select` carries its own `options` because the choice
 * is the provider's (a Coinbase portfolio, a Kraken environment) and not
 * something this app can enumerate.
 */
export interface AuthField {
  name: string;
  label: string;
  type: "text" | "password" | "select";
  required: boolean;
  /** A sentence telling the trader where on the provider's site to find this. */
  help?: string;
  options?: AuthFieldOption[];
}

export interface AuthFieldOption {
  value: string;
  label: string;
}

/**
 * Everything the connect UI knows about a provider.
 *
 * `configured: false` means this deployment has no server-side secret for the
 * provider, so a connection attempt would fail no matter what the trader typed.
 * Those providers are shown as unavailable with the reason, rather than hidden —
 * hiding them makes the absence look like the provider is unsupported, and
 * letting the trader submit makes our missing configuration look like their
 * mistake.
 *
 * `readOnly` is always true and is on the wire anyway, because it is the single
 * most important thing to be able to state on screen and a claim the UI should
 * be reading from the descriptor rather than asserting on its own authority.
 */
export interface PublicDescriptor {
  id: string;
  name: string;
  kind: ProviderKind;
  capabilities: ProviderCapability[];
  authFields: AuthField[];
  readOnly: true;
  /**
   * How far back this provider will actually serve, in days. Null when it serves
   * the full history — not when it is unknown, which would be a claim we cannot
   * make and is better expressed as a sentence in `notes`.
   */
  historyHorizonDays: number | null;
  /** Known limitations, in prose, addressed to a trader. */
  notes: string;
  configured: boolean;
  /**
   * Which auth flow the connect UI should run: a generated form, or a redirect.
   *
   * Read this rather than inferring the flow from an empty `authFields`. The absence
   * of fields is a proxy for the real answer and diverges from it the moment a
   * form-based provider legitimately declares none.
   */
  authKind: AuthKind;
  /** Where the trader creates the credential, for the link beside the form. */
  createKeyUrl: string | null;
}

/**
 * A tradable account inside a connection.
 *
 * `id` is our own row id and is what `sync({ accountId })` addresses;
 * `externalId` is the provider's handle and is shown only where it is the thing
 * the trader recognises, such as a MetaTrader account number.
 *
 * `capabilities` narrows the provider's list for this one account and is the
 * reason it exists at all: Binance as a provider supports positions, a Binance
 * *spot* account has none, and a page that offered "sync positions" for it would
 * be promising something that cannot arrive. An absent list means "whatever the
 * descriptor declares".
 */
export interface PublicAccount {
  id: string;
  externalId: string;
  label: string;
  segment: AccountSegment;
  currency: string | null;
  settleAsset: string | null;
  environment: AccountEnvironment;
  login: string | null;
  server: string | null;
  capabilities?: ProviderCapability[];
  /**
   * The last snapshot the sync stored for this account.
   *
   * Optional in TypeScript purely for resilience — the `connections` read model is
   * required to populate all three, and an older deployment that does not is
   * better rendered as "not recorded yet" than as a crash. A present-but-empty
   * `balances` means the account holds nothing, not that nothing was read.
   */
  balances?: PublicBalance[];
  positions?: PublicPosition[];
  equity?: number | null;
}

/**
 * Per-asset holdings.
 *
 * `total` is not always `free + locked`: several providers report all three
 * independently and a few include a fourth bucket in the total that they will not
 * itemise, so the provider's own figure is kept rather than recomputed.
 *
 * Only non-zero holdings are sent. A Binance spot account lists several hundred
 * assets and almost every one of them is zero, so an unfiltered list is both large
 * and a wall of noise — which means an empty list here reads as "holds nothing",
 * never as "we did not look".
 */
export interface PublicBalance {
  asset: string;
  free: number;
  locked: number;
  total: number;
}

/**
 * Open exposure.
 *
 * `side` is the direction of the exposure, not of the fill that created it. A
 * sell that closes a long leaves this "long" — recording the closing side here
 * would invert every winning long in a trader's history.
 */
export interface PublicPosition {
  symbol: string;
  providerSymbol: string;
  side: Direction;
  quantity: number;
  entryPrice: number | null;
  markPrice: number | null;
  unrealisedPnl: number | null;
  leverage: number | null;
}

/**
 * Whether a paired machine is reporting, and whether its terminal is open.
 *
 * Mirrors `ConnectorDeviceStatus` in
 * `supabase/functions/integrations/repo/connector.ts`, with the same obligation as
 * `AuthKind` above: two declarations of one contract, so a value added on one side
 * arrives here as a valid string and fails at a switch rather than at the boundary.
 *
 * Not a column. The server derives all three at read time from `lastSeenAt` against
 * its own clock, because the signal is a heartbeat that did *not* arrive — a machine
 * that has gone to sleep does not write a row saying so. That is why the browser must
 * never cache one of these values and reason about it later.
 *
 * `terminal_offline` is the state worth keeping distinct: the connector is alive and
 * reporting, but MetaTrader itself is closed on that machine. Folding it into
 * `offline` would tell a trader to go and restart software that is already running.
 */
export type ConnectorDeviceStatus = "connected" | "terminal_offline" | "offline";

/**
 * One machine paired to a connection.
 *
 * Mirrors `ConnectorDeviceRow` in `supabase/functions/integrations/repo/connector.ts`,
 * which is documented there as THE projection: it names no `token_hash`, so nothing
 * handed to a browser can carry the device's credential. Keep that true — this
 * interface is the frontend's half of that promise, and a field added here that has a
 * secret behind it would be a leak the type system had been made to permit.
 *
 * `mtLogin` and `mtServer` are what the connector found when it attached to the
 * terminal, and both are null until it has reported once. They are the only way a
 * trader with two machines can tell which is which, so they are rendered rather than
 * treated as diagnostics.
 */
export interface PublicConnectorDevice {
  id: string;
  connectionId: string;
  /** What the trader called this machine at pairing time, or null if they did not. */
  label: string | null;
  platform: "mt5";
  status: ConnectorDeviceStatus;
  /** The last heartbeat, or null on a device that paired and never reported. */
  lastSeenAt: string | null;
  mtLogin: string | null;
  mtServer: string | null;
}

/**
 * The devices attached to one connection.
 *
 * Absent rather than `{ devices: [] }` when nothing has ever been paired, which is the
 * distinction that lets a panel choose between listing devices and rendering an
 * explanation without having to know which providers can have a connector at all.
 */
export interface PublicConnectorView {
  devices: PublicConnectorDevice[];
  /** Computers whose access was withdrawn. Absent from a deployment older than this field. */
  retired?: PublicRetiredDevice[];
}

/**
 * A computer that can no longer send, and what is known about it since. Null means exactly
 * "not known to have happened": never render it as "has not stopped" or as "has stopped".
 */
export interface PublicRetiredDevice {
  id: string;
  connectionId: string;
  label: string | null;
  revokedAt: string;
  /** It called after losing access and was refused, which makes the connector stop itself. */
  refusedAt: string | null;
  /** It reported deleting its own pairing. */
  unpairedAt: string | null;
}

/**
 * One credential grant, with the accounts found inside it.
 *
 * Note what is absent: no credential, no token, not even a redacted one. This is
 * the shape the browser sees, and a four-character prefix of an API key is still
 * four characters of an API key.
 *
 * `lastError` is an empty string rather than null when nothing is wrong, matching
 * `BrokerConnection` above, so no page has to distinguish "no error" from "error
 * not recorded".
 */
export interface PublicConnection {
  id: string;
  providerId: string;
  /**
   * The provider's display name, carried on the connection so a card can render
   * before the descriptor list has loaded. Falls back to `providerId` if a
   * deployment ever drops a provider whose connections still exist.
   */
  providerName: string;
  kind: ProviderKind;
  label: string;
  status: ConnectionStatus;
  environment: AccountEnvironment;
  createdAt: string;
  /** When `verify` last succeeded. Null on a connection that has never verified. */
  lastVerifiedAt: string | null;
  lastSyncedAt: string | null;
  /** When FortaFlow stopped accepting data for it. Absent from an older deployment. */
  disconnectedAt?: string | null;
  lastError: string;
  accounts: PublicAccount[];
  /** What the last completed sync stored. Null before the first sync finishes. */
  pulled: PulledCounts | null;
  /**
   * The connector devices paired to this connection, on the providers that have them.
   *
   * PRESENT MEANS NON-EMPTY. `connectionsAction` attaches this only where at least one
   * live device was found, so `{ devices: [] }` never crosses the wire and absent covers
   * two different situations that this field cannot tell apart: a provider with no
   * connector at all, and a MetaTrader connection whose machines are all unpaired or
   * revoked. Deciding whether to offer pairing therefore needs the provider descriptor's
   * `authKind`; presence here is only ever the corroborating signal, never the whole one.
   *
   * The corollary matters when reading a revoke: the server filters `revoked_at is null`,
   * so retiring the last machine makes this field disappear rather than empty out.
   */
  connector?: PublicConnectorView;
}

/**
 * A sync job as the polling UI reads it.
 *
 * `phase` is a short label for what the worker is doing right now ("executions",
 * "balances"), written by the engine rather than enumerated here — the UI turns
 * whatever arrives into a sentence and falls back to the raw word, which is worth
 * more than a union that goes stale the moment the engine grows a pass.
 *
 * `attempts` is rendered because a job on its third attempt is a different
 * situation from a job on its first, and a trader watching a spinner deserves to
 * know which one they are looking at.
 */
export interface PublicSyncJob {
  id: string;
  /** Optional: the UI polls per connection, so it already knows. Rendered when present. */
  connectionId?: string;
  accountId: string | null;
  mode: SyncMode;
  status: SyncJobStatus;
  phase: string | null;
  progress: SyncProgress;
  startedAt: string | null;
  finishedAt: string | null;
  /** A sentence for the trader, or null. Never a status code. */
  error: string | null;
  attempts: number;
  /**
   * Whether the worker intends to try this again.
   *
   * The distinction a failed job most needs to make. "Failed, retrying in a moment"
   * and "failed, given up, this needs you" want different words and different
   * buttons, and a status string cannot carry both without doubling the union.
   * False on a job that has exhausted its attempts or failed for a reason no retry
   * can fix, such as a revoked key.
   */
  willRetry: boolean;
}

/**
 * What a reconcile pass found.
 *
 * Deliberately small, and deliberately a different shape from the engine's own
 * report: this is the wire projection, so it carries no provider payloads and no
 * per-row diffs. The useful output for a trader is a sentence, the period it
 * covers, and a short list of things worth a look.
 */
export interface ReconciliationReport {
  connectionId: string;
  accountId: string | null;
  checkedAt: string;
  /**
   * The period compared.
   *
   * Rendered rather than assumed. A clean report over the wrong three days reads
   * as reassurance and is the opposite of it, so the panel always states which
   * window was checked.
   */
  window: { from: string; to: string };
  /** True when nothing needs attention. */
  ok: boolean;
  /** One sentence summarising the pass, shown whether or not there are findings. */
  summary: string;
  findings: ReconciliationFinding[];
}

/**
 * One thing the reconcile pass compared.
 *
 * `expected` and `actual` are what make a finding actionable. "Expected 412 fills,
 * found 409" tells a trader something; "a problem was found in fills" tells them
 * only that they should worry. Both are null for a check that is a yes or no
 * rather than a count.
 */
export interface ReconciliationFinding {
  /** What was compared, in words a trader recognises: "Executions", "Balances". */
  area: string;
  severity: "info" | "warning" | "problem";
  /** A sentence. */
  detail: string;
  count?: number;
  expected: number | null;
  actual: number | null;
  /** Set when the check is about one asset rather than the account as a whole. */
  asset?: string;
}
