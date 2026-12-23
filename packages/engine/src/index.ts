/**
 * @fortaflow/engine: the one calculation engine FortaFlow and SPATIUM share.
 *
 * The source of truth stays in FortaFlow's src/lib (the spec forbids a second engine);
 * this file is the stable public surface other products build against. Anything not
 * exported here is internal and may change without a version bump.
 *
 * Three jobs:
 *   1. Plain language -> rules: `interpret` (one model call, caller supplies the API key
 *      and fetch), then `fromParsed` -> `startInterview` / `openQuestions` / `applyAnswer`
 *      for the gaps, then `toStrategyInput` for an engine-ready strategy. Or author a
 *      structured `StrategySpec` and `compileSpec` it.
 *   2. Rules on closed bars across timeframes -> signals: `evaluateSignals`.
 *   3. Backtests: `runBacktest`, the same engine FortaFlow runs.
 */

// Versions
export { ENGINE_VERSION } from "../../../src/lib/backtest/engine";
export { SIGNALS_VERSION } from "../../../src/lib/signals/evaluate";
export { INSTRUMENT_REGISTRY_VERSION } from "../../../src/lib/backtest/instruments";
export { PVA_VERSION } from "../../../src/lib/journalAttribution/plannedVsActual";

// 2. Live signals on closed bars
export {
  evaluateSignals,
  closedBarsOnly,
  SignalError,
  type Signal,
  type SignalEvaluationInput,
  type SignalEvaluationResult,
} from "../../../src/lib/signals/evaluate";

// 3. Backtests
export {
  runBacktest,
  BacktestError,
  declaredDirection,
  type StrategyRules,
  type BacktestRunInput,
  type BacktestRunResult,
  type TradeDetail,
  type ExitReason,
} from "../../../src/lib/backtest/engine";
export {
  TIMEFRAMES,
  TIMEFRAME_ORDER,
  timeframeFromMs,
  calendarFor,
  type MarketCalendar,
} from "../../../src/lib/backtest/calendar";
export { aggregate, alignAsOf, MtfError, type HtfBar } from "../../../src/lib/backtest/mtf";
export { inspectCandles } from "../../../src/lib/backtest/dataQuality";
export type { Candle } from "../../../src/lib/marketData/types";

// 1a. Structured strategy specs (multi-timeframe contexts, staged workflows)
export * from "../../../src/lib/strategy/spec";

// 1b. Plain-language capture: model reading, draft, gap interview
export {
  interpret,
  asInput as asInterpretInput,
  asInterpretation,
  renderPrompt as renderInterpretPrompt,
  SYSTEM_PROMPT as INTERPRET_SYSTEM_PROMPT,
  INTERPRET_TOOL,
  InterpretError,
  LIMITS as INTERPRET_LIMITS,
  type InterpretInput,
  type InterpretResult,
  type ModelQuestion,
} from "../../../supabase/functions/strategy-interpret/shared";
export {
  emptyDraft,
  fromParsed,
  setInstrument,
  setTimeframe,
  reviewFor,
  toStrategyInput,
  type StrategyDraft,
  type AuthoringMode,
} from "../../../src/lib/strategy/draft";
export {
  startInterview,
  openQuestions,
  applyAnswer,
  readFreeText,
  readyForReview,
  modelQuestionsFrom,
  type InterviewState,
  type Question,
  type Answer,
} from "../../../src/lib/strategy/interview";
export { detectAmbiguity, type AmbiguityReport } from "../../../src/lib/strategy/ambiguity";
export { phraseCondition, phraseConditionGroup } from "../../../src/lib/strategy/ruleLanguage";
export {
  convertPine,
  type ConvertResult as PineConvertResult,
} from "../../../src/lib/strategy/pine/convert";

// 4. Planned versus actual: one journalled trade against the exact confirmed version
export {
  plannedVsActual,
  tallyChecks,
  NOT_CHECKED as PVA_NOT_CHECKED,
  CHECK_LABELS as PVA_CHECK_LABELS,
  type PvaTrade,
  type PvaResult,
  type CheckResult as PvaCheckResult,
  type CheckId as PvaCheckId,
  type CheckStatus as PvaCheckStatus,
} from "../../../src/lib/journalAttribution/plannedVsActual";

// Shared domain types
export type {
  StrategyCondition,
  StrategyAction,
  RiskRules,
  Session,
  Timeframe,
  SkippedCondition,
} from "../../../src/lib/types";
