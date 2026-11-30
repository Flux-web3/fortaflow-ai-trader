/**
 * The canonical, versioned strategy representation (`fortaflow.strategy/1`).
 *
 * Every creation method — the visual builder, the natural-language builder and Pine
 * Script import — produces exactly this shape, and only this shape is validated,
 * compiled and handed to the existing Quant Engine. It is declarative data: there is no
 * code in it, and nothing in it is ever evaluated as code.
 *
 * DESIGN RULES
 *  - A rule leaf is a `RuleSelection`: the builder vocabulary's fully specified row
 *    (indicator, parameters, operator, right-hand value). That vocabulary is the catalogue
 *    the engine is verified against (`tests/lib/strategy/builderVocabulary.test.ts`
 *    compiles every selection it can express), so a leaf can only name something the
 *    engine can actually test. Anything else is a `text` leaf: kept, shown, never run.
 *  - Logic is a tree (all / any / not). The engine evaluates OR-of-AND groups, so the
 *    compiler expands the tree to that form exactly, and refuses what it cannot express
 *    exactly (negation) rather than approximating it.
 *  - Every rule leaf names the timeframe context it is evaluated on. Contexts other than
 *    the execution timeframe are higher timeframes read only from completed bars.
 *  - Nothing the user did not state is presented as theirs: `origins` records where each
 *    field came from, `unresolved` lists what still needs an answer, `unsupported` lists
 *    what cannot be executed, with the source text and (for Pine) its lines.
 */
import type { BuilderSelection } from "../builderVocabulary";
import type { Session, Timeframe } from "../../types";

export const SPEC_SCHEMA = "fortaflow.strategy/1" as const;

/** Where a piece of a strategy came from. Never upgraded silently. */
export type Origin =
  /** Set by the user in the visual builder or a direct edit. */
  | "user"
  /** Stated in the user's own natural-language description. */
  | "natural-language"
  /** Translated deterministically from imported Pine Script source. */
  | "pine"
  /** Answered by the user to a clarification question. */
  | "clarified"
  /** Derived by a deterministic conversion the user can inspect (e.g. legacy adapter). */
  | "derived"
  /** Proposed by an interpreter and not yet confirmed by the user. */
  | "assumed";

export interface FieldOrigin {
  origin: Origin;
  /** Short human-readable note: the sentence, the answer, the Pine construct. */
  detail?: string;
  /** 1-based source lines (Pine import). */
  lines?: [number, number];
}

/** A leaf rule, exactly the builder vocabulary's selection without its list join. */
export type RuleSelection = Omit<BuilderSelection, "join">;

export type ConditionNode =
  | {
      kind: "rule";
      id: string;
      selection: RuleSelection;
      /** The id of the timeframe context the rule is evaluated on. */
      context: string;
    }
  | {
      /** An executable candle pattern from `patterns.ts`, on the leaf's context timeframe. */
      kind: "pattern";
      id: string;
      pattern: string;
      context: string;
    }
  | {
      /** A rule that exists only as words. Kept and reported; never executed. */
      kind: "text";
      id: string;
      text: string;
    }
  | { kind: "all"; id: string; children: ConditionNode[] }
  | { kind: "any"; id: string; children: ConditionNode[] }
  | { kind: "not"; id: string; child: ConditionNode };

/**
 * How a higher-timeframe value becomes known on the execution clock.
 *
 * `confirmed`: only completed higher-timeframe bars are visible — the value from the
 *   latest bar whose close time is at or before the execution bar's close, shifted back by
 *   `offset` further completed bars. This is the only policy the engine executes.
 * `developing`: the still-forming higher-timeframe bar. Not executed (see validation).
 */
export type AlignmentPolicy = { mode: "confirmed"; offset: number } | { mode: "developing" };

export type ContextRole = "execution" | "confirmation" | "signal" | "lower";

export interface TimeframeContext {
  id: string;
  timeframe: Timeframe;
  role: ContextRole;
  policy: AlignmentPolicy;
  /** How the series is obtained. Only aggregation from the execution dataset is executed. */
  source: "execution-dataset" | "aggregate-from-execution";
}

export type StopRule =
  | { kind: "atr"; multiple: number; period: number }
  | { kind: "pips"; pips: number }
  | { kind: "percent"; pct: number }
  | { kind: "swing"; lookback: number };

export type TargetRule =
  | { kind: "r"; multiple: number }
  | { kind: "pips"; pips: number }
  | { kind: "percent"; pct: number };

export interface RiskSpec {
  /** Percent of equity risked per trade. Null = the backtest form supplies it. */
  riskPerTradePct: number | null;
  /** Null = not specified (the engine would use 1.5x ATR(14); readiness requires a value). */
  stop: StopRule | null;
  /** Null = not specified (the engine would use 2R; readiness requires a value). */
  target: TargetRule | null;
  breakEvenAtR: number | null;
  trailAtr: number | null;
  maxBarsInTrade: number | null;
  flatAtUtcDayEnd: boolean;
  /** The engine holds one position at a time; anything else is reported unsupported. */
  maxConcurrentPositions: number;
  maxDailyLossPct: number | null;
}

export type CreationMethod = "visual" | "natural-language" | "pine" | "legacy";

export interface PineSourceRef {
  /** SHA-256 of the exact uploaded source bytes (UTF-8). */
  fingerprint: string;
  version: number | null;
  scriptType: "strategy" | "indicator" | "library" | "unknown";
  /** Id of the stored import artefact (strategy_imports), when persisted. */
  importId?: string;
}

export interface UnresolvedItem {
  path: string;
  question: string;
}

export interface UnsupportedItem {
  path: string;
  text: string;
  reason: string;
  lines?: [number, number];
}

/**
 * A staged, same-instrument top-down workflow (AC-002.21/22/23). Every stage names the
 * timeframe context it reads; every leaf inside a stage must use that same context.
 *
 * `null` always means "not stated yet" and is reported as a question, never filled in:
 * the confirmation policy, the invalidation, the expiry and the confluence logic are the
 * trader's decisions. "None" is a distinct, explicit choice (`{ kind: "none" }`,
 * `invalidation.none`, `confluence.none`).
 */
export interface WorkflowSpec {
  /** The pair as the trader stated it for the stages, when stated; checked against instruments. */
  instrument: string | null;
  setup: {
    label: string;
    context: string;
    condition: ConditionNode | null;
    confirmation:
      | { mode: "on-close" }
      | { mode: "next-bars"; condition: ConditionNode | null; withinBars: number | null }
      | null;
  };
  confluence: {
    none: boolean;
    mode: "all" | "any" | "min-count" | null;
    minCount: number | null;
    ordered: boolean;
    items: { id: string; label: string; context: string; condition: ConditionNode | null }[];
  };
  entry: { label: string; context: string; condition: ConditionNode | null };
  invalidation: {
    none: boolean;
    price: { basis: "close" | "wick" } | null;
    rule: { context: string; condition: ConditionNode | null } | null;
  } | null;
  expiry: { kind: "bars"; context: string; bars: number | null } | { kind: "none" } | null;
}

export interface StrategySpec {
  schema: typeof SPEC_SCHEMA;
  name: string;
  description: string;
  market: string;
  instruments: string[];
  /** Null until stated. The engine trades one direction per strategy. */
  direction: "long" | "short" | null;
  sessions: Session[];
  /** contexts[0] is the execution timeframe; the others are referenced contexts. */
  contexts: TimeframeContext[];
  entry: ConditionNode | null;
  exit: ConditionNode | null;
  /**
   * When present, entries come from this staged lifecycle and `entry` must be null: a staged
   * strategy cannot be reduced to a flat list of timeframe-tagged predicates (AC-002.22).
   */
  workflow?: WorkflowSpec | null;
  risk: RiskSpec;
  creation: { method: CreationMethod; methodsUsed: CreationMethod[]; pine?: PineSourceRef };
  /** Keyed by a dotted path ("entry", "entry.<nodeId>", "risk.stop", "contexts.<id>"). */
  origins: Record<string, FieldOrigin>;
  unresolved: UnresolvedItem[];
  unsupported: UnsupportedItem[];
}

export const EXECUTION_CONTEXT_ID = "exec";

export function emptyRisk(): RiskSpec {
  return {
    riskPerTradePct: null,
    stop: null,
    target: null,
    breakEvenAtR: null,
    trailAtr: null,
    maxBarsInTrade: null,
    flatAtUtcDayEnd: false,
    maxConcurrentPositions: 1,
    maxDailyLossPct: null,
  };
}

export function emptySpec(
  method: CreationMethod,
  timeframe: Timeframe | null = null,
): StrategySpec {
  return {
    schema: SPEC_SCHEMA,
    name: "",
    description: "",
    market: "",
    instruments: [],
    direction: null,
    sessions: [],
    contexts: timeframe
      ? [
          {
            id: EXECUTION_CONTEXT_ID,
            timeframe,
            role: "execution",
            policy: { mode: "confirmed", offset: 0 },
            source: "execution-dataset",
          },
        ]
      : [],
    entry: null,
    exit: null,
    risk: emptyRisk(),
    creation: { method, methodsUsed: [method] },
    origins: {},
    unresolved: [],
    unsupported: [],
  };
}

export function executionContext(spec: StrategySpec): TimeframeContext | null {
  return spec.contexts.find((c) => c.role === "execution") ?? null;
}

/** An empty staged workflow on the given contexts, with every decision left open. */
export function emptyWorkflow(
  setupContext: string,
  entryContext = EXECUTION_CONTEXT_ID,
): WorkflowSpec {
  return {
    instrument: null,
    setup: { label: "Setup", context: setupContext, condition: null, confirmation: null },
    confluence: { none: false, mode: null, minCount: null, ordered: false, items: [] },
    entry: { label: "Entry trigger", context: entryContext, condition: null },
    invalidation: null,
    expiry: null,
  };
}
