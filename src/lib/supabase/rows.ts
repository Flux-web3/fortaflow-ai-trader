import { canonicalVersion } from "../strategy/versionLabel";
import type { StrategySpec } from "../strategy/spec/types";
import type {
  StagedWorkflowRules,
  Alert,
  AlertConditionState,
  AlertStatus,
  Backtest,
  BacktestDiagnostics,
  BacktestMetrics,
  BacktestStatus,
  BacktestTrade,
  BrokerConnection,
  BrokerConnectionStatus,
  BrokerPlatform,
  BrokerTrade,
  DefinitionSource,
  Direction,
  EquityPoint,
  JournalEntry,
  JournalEntryImage,
  JournalEntrySource,
  RBucket,
  RiskRules,
  Session,
  Strategy,
  StrategyAction,
  StrategyCondition,
  StrategyDefinition,
  StrategyStatus,
  StrategyVersion,
  Timeframe,
  TradeOutcome,
} from "../types";
import { summariseStoredFailure } from "../services/brokerFailure";
import type { Disposition } from "../strategy/confirmation";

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
  /** Migration 0024. Null on every strategy without a V1 spec / staged workflow. */
  spec?: StrategySpec | null;
  workflow?: StagedWorkflowRules | null;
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
  definition: StrategyDefinition;
  definition_source: DefinitionSource;
  /** Selected by STRATEGY_VERSION_COLUMNS; absent from narrower reads. */
  id?: string;
  authoring?: StrategyVersion["authoring"] | null;
  /** Migration 0023. lineage NULL = saved before lineage was recorded. */
  parent_version_id?: string | null;
  lineage?: "root" | "child" | null;
  definition_md5?: string | null;
  strategy_version_confirmations?:
    StrategyVersionConfirmationRow | StrategyVersionConfirmationRow[] | null;
}

/** The columns every strategy read needs. Spelled out so a later `select("*")` */
/** cannot start shipping columns the mapper does not know about. */
export const STRATEGY_COLUMNS =
  "id, user_id, name, description, market, instruments, timeframe, sessions, status, tags, " +
  "entry_conditions, exit_conditions, actions, risk, spec, workflow, version, stats, created_at, " +
  "updated_at";

export const STRATEGY_VERSION_COLUMNS =
  "id, version, change_summary, win_rate_snapshot, net_return_snapshot, created_at, " +
  "definition, definition_source, authoring, parent_version_id, lineage, definition_md5, " +
  "strategy_version_confirmations ( id, confirmed_at, definition_md5, dispositions )";

/** One confirmation row as PostgREST returns it (migration 0022). */
export interface StrategyVersionConfirmationRow {
  id: string;
  confirmed_at: string;
  definition_md5: string;
  dispositions: Disposition[] | null;
}

/**
 * The frozen definition to store on a version row.
 *
 * Built from the row as the database returned it, not from the patch that produced
 * it, so anything a trigger or a column default changed on the way in is inside the
 * snapshot. The snapshot is the only account of events a later backtest can be
 * checked against, so it has to describe the row that exists rather than the row
 * that was requested.
 *
 * Mirrors the `jsonb_build_object` in migration 0009 key for key. Two copies is one
 * more than ideal; the alternative was building the snapshot in SQL from the patch,
 * which would have made the merge logic a second source of truth free to drift from
 * `toStrategyPatch`. Keeping the shape in one TypeScript type (StrategyDefinition)
 * and asserting it in a test is the cheaper guard.
 */
export function toStrategyDefinition(row: Omit<StrategyRow, "id">): StrategyDefinition {
  return {
    name: row.name,
    description: row.description,
    market: row.market,
    instruments: row.instruments,
    timeframe: row.timeframe,
    sessions: row.sessions,
    entryConditions: row.entry_conditions,
    exitConditions: row.exit_conditions,
    actions: row.actions,
    risk: row.risk,
    // Exactly as strategy_definition_of (0024): each key only when the column is set,
    // so a legacy definition is unchanged.
    ...(row.workflow ? { workflow: row.workflow } : {}),
    ...(row.spec ? { spec: row.spec } : {}),
  };
}

export function toStrategyVersion(row: StrategyVersionRow): StrategyVersion {
  // Both snapshots are nullable in the database and optional in TypeScript. With
  // exactOptionalPropertyTypes on, `winRateSnapshot: undefined` is a type error —
  // the key has to be absent, hence the conditional spreads.
  return {
    // Canonical label (versionLabel.ts): a legacy "v1.0" reads as "1.0"; a malformed
    // label is kept as stored so it is visible, never silently turned into a valid one.
    version: canonicalVersion(row.version) ?? row.version,
    createdAt: row.created_at,
    changeSummary: row.change_summary,
    ...(row.win_rate_snapshot === null ? {} : { winRateSnapshot: num(row.win_rate_snapshot) }),
    ...(row.net_return_snapshot === null
      ? {}
      : { netReturnSnapshot: num(row.net_return_snapshot) }),
    // `definition` is `not null` in the schema, so a nullish value here means the
    // caller selected a narrower column list — not that the version has no rules.
    // Left absent in that case rather than defaulted, because an empty definition
    // would render as "this version had no conditions", which is a different and
    // false claim.
    ...(row.definition ? { definition: row.definition } : {}),
    ...(row.definition_source ? { definitionSource: row.definition_source } : {}),
    ...(row.id ? { id: row.id } : {}),
    ...(row.authoring ? { authoring: row.authoring } : {}),
    ...(row.parent_version_id ? { parentVersionId: row.parent_version_id } : {}),
    ...(row.lineage ? { lineage: row.lineage } : {}),
    ...(row.definition_md5 ? { definitionMd5: row.definition_md5 } : {}),
    ...confirmationOf(row.strategy_version_confirmations),
  };
}

/**
 * PostgREST may embed the confirmation as an object (one-to-one) or as a one-element
 * array, depending on how it reads the composite key. Either way there is at most one.
 */
function confirmationOf(
  embedded: StrategyVersionConfirmationRow | StrategyVersionConfirmationRow[] | null | undefined,
): Pick<StrategyVersion, "confirmation"> {
  const row = Array.isArray(embedded) ? embedded[0] : embedded;
  if (!row) return {};
  return {
    confirmation: {
      id: row.id,
      confirmedAt: row.confirmed_at,
      definitionMd5: row.definition_md5,
      dispositions: row.dispositions ?? [],
    },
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
    ...(row.spec ? { spec: row.spec } : {}),
    ...(row.workflow ? { workflow: row.workflow } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: canonicalVersion(row.version) ?? row.version,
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
    spec: strategy.spec ?? null,
    workflow: strategy.workflow ?? null,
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
  /**
   * Added by 0011 and nullable there, so every one of these is genuinely absent on any
   * trade stored before it — not merely unset in TypeScript. There is no `entry_time`
   * because `traded_at` is the entry time.
   */
  exit_time?: string | null;
  stop_price?: number | string | null;
  target_price?: number | string | null;
  units?: number | string | null;
}

export interface BacktestRow {
  id: string;
  user_id: string;
  strategy_id: string;
  strategy_version: string;
  strategy_version_id: string | null;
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
  diagnostics: BacktestDiagnostics | null;
  /**
   * Populated by PostgREST's embedding syntax, not a column. Backtest.strategyName
   * is denormalised in TypeScript but normalised in the database, so every read
   * joins the parent row to fill it in.
   */
  strategies?: { name: string } | null;
  backtest_trades?: BacktestTradeRow[] | null;
}

export const BACKTEST_TRADE_COLUMNS =
  "id, traded_at, instrument, direction, entry_price, exit_price, r_multiple, pnl, session, " +
  "exit_time, stop_price, target_price, units";

export const BACKTEST_COLUMNS =
  "id, user_id, strategy_id, strategy_version, strategy_version_id, instrument, timeframe, " +
  "period_start, period_end, initial_capital, risk_per_trade_pct, status, run_at, metrics, " +
  "equity_curve, r_distribution, " +
  `session_breakdown, ai_summary, diagnostics, strategies (name), backtest_trades (${BACKTEST_TRADE_COLUMNS})`;

export function toBacktestTrade(row: BacktestTradeRow): BacktestTrade {
  // Spread in rather than assigned, because `exactOptionalPropertyTypes` makes
  // `{ stopPrice: undefined }` a different type from `{}`. That distinction is the
  // useful one here: a trade stored before 0011 has no stop on record, and a 0 would
  // read as "the stop was at zero" everywhere downstream — including on the chart,
  // which would draw the line.
  const stop = row.stop_price ?? undefined;
  const target = row.target_price ?? undefined;
  const units = row.units ?? undefined;
  const exitTime = row.exit_time ?? undefined;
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
    // Filled from `traded_at` rather than from a column of its own: they are the same
    // instant by construction, and 0011 deliberately adds no `entry_time` to drift.
    entryTime: row.traded_at,
    ...(exitTime !== undefined ? { exitTime } : {}),
    ...(stop !== undefined ? { stopPrice: num(stop) } : {}),
    ...(target !== undefined ? { targetPrice: num(target) } : {}),
    ...(units !== undefined ? { units: num(units) } : {}),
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
    strategyVersion: canonicalVersion(row.strategy_version) ?? row.strategy_version,
    // `?? null` rather than trusting the type: a caller selecting a narrower column
    // list gets undefined here, and the domain type promises null for "no version
    // row on file". Collapsing both to null keeps the UI's one check honest.
    strategyVersionId: row.strategy_version_id ?? null,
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
      // Runs written before these existed read back as 0, which is the honest
      // answer — the ratio was never computed for them, and 0 renders as "flat"
      // rather than as a claim about risk-adjusted return.
      sharpe: num(metrics.sharpe),
      sortino: num(metrics.sortino),
      calmar: num(metrics.calmar),
      cagr: num(metrics.cagr),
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
    // The column defaults to '{}', so a run predating migration 0007 arrives as an
    // empty object rather than null. Normalised to null here so the UI has one
    // "no provenance recorded" case to handle instead of two.
    diagnostics: row.diagnostics && Object.keys(row.diagnostics).length ? row.diagnostics : null,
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
    strategy_version_id: backtest.strategyVersionId,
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
    diagnostics: backtest.diagnostics,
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
    // Explicit null rather than omitted, unlike the read side. These are nullable
    // columns, so null is the value the database has for "this run did not record it",
    // and writing it keeps every inserted row the same shape. A trade the engine
    // produced always carries all four; one reconstructed from an older stored run
    // carries none, and that difference is worth being able to see in the table.
    exit_time: trade.exitTime ?? null,
    stop_price: trade.stopPrice ?? null,
    target_price: trade.targetPrice ?? null,
    units: trade.units ?? null,
  }));
}

/* ------------------------------------------------------------------ */
/* strategy names on child records                                     */
/* ------------------------------------------------------------------ */

/**
 * Which strategy name to show on an alert or a journal entry.
 *
 * Both tables reference strategies with `on delete set null` and also keep a
 * `strategy_name` snapshot (migration 0004). The live joined name wins so that
 * renaming a strategy updates every record that points at it; the snapshot is
 * the fallback for a strategy that has since been deleted, which is the case
 * the join cannot cover.
 *
 * @returns undefined when neither is available — the record never had a strategy.
 */
function strategyNameOf(row: {
  strategy_name?: string | null;
  strategies?: { name: string } | null;
}): string | undefined {
  return row.strategies?.name || row.strategy_name || undefined;
}

/* ------------------------------------------------------------------ */
/* alerts                                                              */
/* ------------------------------------------------------------------ */

export interface AlertRow {
  id: string;
  user_id: string;
  strategy_id: string | null;
  strategy_name: string;
  name: string;
  instrument: string;
  timeframe: Timeframe;
  status: AlertStatus;
  natural_language: string;
  conditions: AlertConditionState[];
  channels: Alert["channels"];
  created_at: string;
  last_checked_at: string | null;
  triggered_at: string | null;
  strategies?: { name: string } | null;
}

export const ALERT_COLUMNS =
  "id, user_id, strategy_id, strategy_name, name, instrument, timeframe, status, " +
  "natural_language, conditions, channels, created_at, last_checked_at, triggered_at, " +
  "strategies (name)";

export function toAlert(row: AlertRow): Alert {
  const strategyName = strategyNameOf(row);
  return {
    id: row.id,
    name: row.name,
    // strategyId is dropped when the strategy is gone rather than kept as null:
    // the pages render the "view strategy" link off its presence, and a link to
    // a deleted row is worse than no link.
    ...(row.strategy_id === null ? {} : { strategyId: row.strategy_id }),
    ...(strategyName === undefined ? {} : { strategyName }),
    instrument: row.instrument,
    timeframe: row.timeframe,
    status: row.status,
    createdAt: row.created_at,
    // Omitted while null rather than backfilled from created_at. Nothing evaluates alerts
    // yet, so this column is null on every row, and substituting the creation time made
    // both screens print "Last checked <the moment you saved it>". The domain type now
    // allows the absence, which is the only value a trader cannot mistake for a check.
    ...(row.last_checked_at === null ? {} : { lastCheckedAt: row.last_checked_at }),
    ...(row.triggered_at === null ? {} : { triggeredAt: row.triggered_at }),
    naturalLanguage: row.natural_language,
    conditions: row.conditions ?? [],
    channels: row.channels ?? ["in-app"],
  };
}

/** Column payload for inserting an alert. `id` and `created_at` are the database's. */
export function toAlertInsert(
  alert: Omit<Alert, "id" | "createdAt" | "lastCheckedAt" | "triggeredAt">,
  userId: string,
): Record<string, unknown> {
  return {
    user_id: userId,
    strategy_id: alert.strategyId ?? null,
    strategy_name: alert.strategyName ?? "",
    name: alert.name,
    instrument: alert.instrument,
    timeframe: alert.timeframe,
    status: alert.status,
    natural_language: alert.naturalLanguage,
    conditions: alert.conditions,
    channels: alert.channels,
  };
}

/* ------------------------------------------------------------------ */
/* journal_entries                                                     */
/* ------------------------------------------------------------------ */

export interface JournalEntryRow {
  id: string;
  user_id: string;
  strategy_id: string | null;
  strategy_name: string;
  traded_at: string;
  instrument: string;
  direction: Direction;
  entry_price: number | string;
  exit_price: number | string;
  position_size: number | string;
  risk_pct: number | string;
  r_multiple: number | string;
  pnl: number | string;
  outcome: TradeOutcome;
  session: Session;
  adherence_score: number;
  rules_followed: JournalEntry["rulesFollowed"];
  notes: string;
  market_conditions: string;
  ai_review: string;
  screenshot_path: string | null;
  source: JournalEntrySource;
  provider_account_id: string | null;
  provider_position_external_id: string | null;
  created_at: string;
  strategies?: { name: string } | null;
  /**
   * Embedded child rows from the PostgREST resource embedding in
   * JOURNAL_ENTRY_COLUMNS. Optional because a bare `select("*")` would not
   * include them, and null-tolerant because an entry with no pictures embeds
   * as an empty array on some PostgREST versions and as null on others.
   */
  journal_entry_images?: JournalEntryImageRow[] | null;
}

/**
 * A row of journal_entry_images. `width`/`height` are carried so the column
 * list matches the table, but they are not surfaced on the domain
 * {@link JournalEntryImage} — nothing renders raw dimensions, and a decode can
 * legitimately leave them null (migration 0015 §5). The mapper drops them.
 */
export interface JournalEntryImageRow {
  id: string;
  storage_path: string;
  caption: string | null;
  position: number;
  width: number | null;
  height: number | null;
  byte_size: number | string;
  content_type: string;
  created_at: string;
}

/**
 * Columns for journal_entry_images, used both as the embedded selection inside
 * JOURNAL_ENTRY_COLUMNS and when the image service reads rows back after an
 * insert. One definition so the two cannot drift.
 */
export const JOURNAL_ENTRY_IMAGE_COLUMNS =
  "id, storage_path, caption, position, width, height, byte_size, content_type, created_at";

export function toJournalEntryImage(row: JournalEntryImageRow): JournalEntryImage {
  return {
    id: row.id,
    storagePath: row.storage_path,
    caption: row.caption ?? "",
    position: num(row.position),
    byteSize: num(row.byte_size),
    contentType: row.content_type,
    createdAt: row.created_at,
  };
}

export const JOURNAL_ENTRY_COLUMNS =
  "id, user_id, strategy_id, strategy_name, traded_at, instrument, direction, entry_price, " +
  "exit_price, position_size, risk_pct, r_multiple, pnl, outcome, session, adherence_score, " +
  "rules_followed, notes, market_conditions, ai_review, screenshot_path, source, " +
  "provider_account_id, provider_position_external_id, created_at, strategies (name), " +
  `journal_entry_images ( ${JOURNAL_ENTRY_IMAGE_COLUMNS} )`;

/** A trade taken without a strategy attached. Matches what the log-trade form sends. */
export const DISCRETIONARY = "Discretionary";

export function toJournalEntry(row: JournalEntryRow): JournalEntry {
  return {
    id: row.id,
    date: row.traded_at,
    instrument: row.instrument,
    direction: row.direction,
    ...(row.strategy_id === null ? {} : { strategyId: row.strategy_id }),
    // Required by the domain type, unlike on Alert — a trade always happened
    // under *something*, and "Discretionary" is what the form calls no strategy.
    strategyName: strategyNameOf(row) ?? DISCRETIONARY,
    entry: num(row.entry_price),
    exit: num(row.exit_price),
    positionSize: num(row.position_size),
    riskPct: num(row.risk_pct),
    rMultiple: num(row.r_multiple),
    pnl: num(row.pnl),
    outcome: row.outcome,
    session: row.session,
    adherenceScore: num(row.adherence_score),
    rulesFollowed: row.rules_followed ?? [],
    notes: row.notes,
    marketConditions: row.market_conditions,
    aiReview: row.ai_review,
    // Pre-0015 rows have no source column value only in theory — the migration
    // backfilled `'manual'` and made it NOT NULL — but the coalesce keeps the
    // mapper honest against a row read before that column exists in a cache.
    source: row.source ?? "manual",
    // Dropped rather than set to undefined when null: exactOptionalPropertyTypes
    // means `providerAccountId: undefined` is not the same as the key being
    // absent, and JournalEntry marks both provider ids optional.
    ...(row.provider_account_id === null ? {} : { providerAccountId: row.provider_account_id }),
    ...(row.provider_position_external_id === null
      ? {}
      : { providerPositionExternalId: row.provider_position_external_id }),
    // Sorted here rather than trusting embed order: PostgREST honours the inner
    // order-by only if asked, and position is the trader's chosen sequence.
    // created_at then id break ties so two images written in one insert cannot
    // reshuffle between renders.
    images: (row.journal_entry_images ?? [])
      .map(toJournalEntryImage)
      .sort(
        (a, b) =>
          a.position - b.position ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      ),
  };
}

/** Column payload for inserting a journal entry. `id` is left to the database. */
export function toJournalEntryInsert(
  entry: Omit<JournalEntry, "id">,
  userId: string,
): Record<string, unknown> {
  return {
    user_id: userId,
    strategy_id: entry.strategyId ?? null,
    // Not snapshotted when it is only the "no strategy" placeholder — an empty
    // column means the same thing and keeps the fallback logic in one place.
    strategy_name: entry.strategyName === DISCRETIONARY ? "" : entry.strategyName,
    traded_at: entry.date,
    instrument: entry.instrument,
    direction: entry.direction,
    entry_price: entry.entry,
    exit_price: entry.exit,
    position_size: entry.positionSize,
    risk_pct: entry.riskPct,
    r_multiple: entry.rMultiple,
    pnl: entry.pnl,
    outcome: entry.outcome,
    session: entry.session,
    adherence_score: entry.adherenceScore,
    rules_followed: entry.rulesFollowed,
    notes: entry.notes,
    market_conditions: entry.marketConditions,
    ai_review: entry.aiReview,
    source: entry.source,
    // Null, not omitted: these are real nullable columns and a manual entry
    // must write NULL so the partial unique index in 0015 §3 does not treat it
    // as part of a provider round turn.
    provider_account_id: entry.providerAccountId ?? null,
    provider_position_external_id: entry.providerPositionExternalId ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* broker_connections / broker_trades                                  */
/* ------------------------------------------------------------------ */

export interface BrokerConnectionRow {
  id: string;
  platform: BrokerPlatform;
  label: string;
  account_login: string;
  server: string;
  is_live: boolean;
  status: BrokerConnectionStatus;
  broker_name: string;
  currency: string;
  balance: number | string | null;
  equity: number | string | null;
  leverage: number | null;
  last_synced_at: string | null;
  last_error: string;
  synced_trades: number;
  created_at: string;
}

export interface BrokerTradeRow {
  id: string;
  connection_id: string;
  symbol: string;
  direction: Direction | null;
  volume: number | string;
  entry_price: number | string | null;
  exit_price: number | string | null;
  opened_at: string | null;
  closed_at: string;
  profit: number | string;
  commission: number | string;
  swap: number | string;
  net_pnl: number | string;
  comment: string;
}

/**
 * external_account_id is deliberately absent. It is the provider's handle for the
 * account and only the Edge Function ever needs it; shipping it to the browser
 * would put an identifier for someone's live trading account into a page that has
 * no use for it.
 */
export const BROKER_CONNECTION_COLUMNS =
  "id, platform, label, account_login, server, is_live, status, broker_name, currency, " +
  "balance, equity, leverage, last_synced_at, last_error, synced_trades, created_at";

export const BROKER_TRADE_COLUMNS =
  "id, connection_id, symbol, direction, volume, entry_price, exit_price, opened_at, " +
  "closed_at, profit, commission, swap, net_pnl, comment";

/** null money stays null: "not reported" and "zero" are different on a balance. */
const money = (value: number | string | null): number | null =>
  value === null ? null : Number(value);

export function toBrokerConnection(row: BrokerConnectionRow): BrokerConnection {
  return {
    id: row.id,
    platform: row.platform,
    label: row.label,
    accountLogin: row.account_login,
    server: row.server,
    isLive: row.is_live,
    status: row.status,
    brokerName: row.broker_name,
    currency: row.currency,
    balance: money(row.balance),
    equity: money(row.equity),
    leverage: row.leverage,
    lastSyncedAt: row.last_synced_at,
    // Phrased here rather than at each place it is drawn, because `lastError` is typed as
    // "a sentence for the user" and arrives as whatever the provider said. Two things are
    // wrong with that text and only one of them is obvious: MetaApi quotes our own account
    // id and a transaction id back inside it, and — on a billing refusal against *our*
    // balance — it also says "please top up your account". Three surfaces render this
    // string; none of them scrubbed the ids, and none of them could have known to distrust
    // the wording. Doing both at the point the row becomes a domain object means a fourth
    // cannot reintroduce either problem. The column keeps the unedited text for debugging.
    lastError: summariseStoredFailure(row.last_error, row.platform),
    syncedTrades: num(row.synced_trades),
    createdAt: row.created_at,
  };
}

export function toBrokerTrade(row: BrokerTradeRow): BrokerTrade {
  return {
    id: row.id,
    connectionId: row.connection_id,
    symbol: row.symbol,
    direction: row.direction,
    volume: num(row.volume),
    entryPrice: money(row.entry_price),
    exitPrice: money(row.exit_price),
    openedAt: row.opened_at,
    closedAt: row.closed_at,
    profit: num(row.profit),
    commission: num(row.commission),
    swap: num(row.swap),
    netPnl: num(row.net_pnl),
    comment: row.comment,
  };
}
