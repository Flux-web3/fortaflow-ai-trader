/**
 * `src/lib/strategy/builderVocabulary.ts` — every condition the visual builder is
 * allowed to offer, and the exact words it says them in.
 *
 * WHY THIS IS A DATA MODULE AND NOT PART OF THE COMPONENT
 * A condition the engine cannot read does not fail loudly. `compileRules` puts it in
 * `skipped` and runs the strategy without it, so a trader who built five rules gets a
 * win rate for four, reported under the name of five. And `resolveOperand` in
 * `src/lib/backtest/rules.ts` is a cascade of regexes over whatever text it is handed,
 * so "Bollinger centre line" and "BB(20,2) middle" are the difference between a rule
 * and a silent omission — with nothing on screen to say which one happened.
 *
 * So the vocabulary lives here, as data, with no React in the file. A test can then
 * enumerate every selection the catalog can express, compile all of them, and fail if
 * even one is skipped; `tests/lib/strategy/builderVocabulary.test.ts` is that test and
 * it is the actual guarantee. Everything below is shaped to be enumerable for its sake:
 * finite preset lists rather than free text, and spelling as a pure function of the
 * numbers the trader picked.
 *
 * THE SPELLINGS, AND WHERE EACH ONE LANDS
 *   SMA(50) EMA(200) RSI(14)   the indicator cascade, `(rsi|ema|sma|ma|atr)\(?n\)?`
 *   MACD(12,26,9)              the macd branch, periods stated rather than assumed
 *   MACD(12,26,9) signal       same branch, trailing part
 *   MACD(12,26,9) histogram    same
 *   BB(20,2) upper             the bollinger branch; the second number is the deviation
 *   BB(20,2) lower             same
 *   BB(20) middle              same branch, deviation omitted because the middle band is
 *                              the basis SMA and does not use one — and "middle", which
 *                              the branch matches, rather than "basis" or "centre"
 *   Previous day high          the calendar branch, not a bar offset — so it is the same
 *   Previous day low           price on the 5-minute chart as on the 1-hour
 *   20-bar high                the swing branch. The number is required, not decoration:
 *   20-bar low                 a bare "high" is caught earlier in the cascade as the
 *                              CURRENT bar's high, a different series entirely
 *   Price                      the price-reference branch, which the engine labels Close
 *   70  0                      the bare-number branch
 *   40-60                      not `resolveOperand` at all: the `within` operator parses
 *                              its own right-hand side, and a range never reaches the
 *                              cascade
 *   10 pips of EMA(200)        `within` again, its tolerance form — only the text after
 *                              "of" goes through the cascade
 *   10 pips of BB(20) middle   same
 *
 * WHAT IS DELIBERATELY NOT OFFERED
 * `is_true` resolves its subject through `resolveShape`, not `resolveOperand`, so no
 * indicator can satisfy it and offering it would guarantee a skipped rule. That is now
 * the only operator withheld over what the engine does with it.
 *
 * `breaks` and `sweeps` were withheld for the same kind of reason and no longer are. Both
 * used to take their direction from the words in the value (`/high|resistance/`), so
 * "sweeps BB upper" compiled and then tested the lower side — a wrong answer, reported as
 * a completed run. The engine now reads a level's side from the operand that produced the
 * series, so both are offered here, but only on a value whose `shape` is "level", because
 * that is the only kind of right-hand side with a side to read. See `LEVEL_OPERATORS`.
 */

// Relative rather than `@/`, for the reason given at the top of `ambiguity.ts`:
// `tsconfig.tests.json` declares no `paths`.
import type { ConditionCategory, ConditionOperator, StrategyCondition } from "../types";
import { OPERATOR_PHRASES } from "./ruleLanguage";

/* -------------------------------------------------------------------------- */
/* Shapes                                                                      */
/* -------------------------------------------------------------------------- */

/** The numbers a trader picked, by field key. */
export type ParamValues = Readonly<Record<string, number>>;

/** One number in a selection — an indicator period, a threshold, a tolerance. */
export interface BuilderField {
  key: string;
  label: string;
  defaultValue: number;
  /**
   * Quick picks, and the set the guard test enumerates. Never empty: a field the test
   * cannot enumerate is a spelling nothing checks.
   */
  presets: readonly number[];
  /** True when any number in range is allowed and the presets are only shortcuts. */
  free: boolean;
  /**
   * True when only whole numbers resolve, which is not cosmetic: `resolveOperand` matches
   * a period with `(\d+)`, so "EMA(20.5)" matches nothing and the rule is skipped, while
   * "20.5 pips" and a 2.5 deviation both resolve fine. Enforced in `alignParams` rather
   * than left to the input's `step`, which a browser treats as advice.
   */
  integer: boolean;
  min: number;
  max: number;
  step: number;
}

/**
 * What a right-hand side is, which decides both how it is spelled and which operators
 * can read it.
 *
 * "operand"   another series — the ordinary comparison, resolved by `resolveOperand`.
 * "threshold" a bare number, e.g. RSI above 70 or MACD above 0.
 * "range"     two ends of a band, spelled "40-60". Only `within` parses this.
 * "distance"  a tolerance around a series, spelled "10 pips of EMA(200)". Also only
 *             `within`, and note the pips are scaled by the instrument's pip size while
 *             a bare number is taken as raw price — so the unit word is load-bearing.
 * "level"     a series that is also a boundary price sits under or over — a swing high,
 *             the previous day's low, an outer Bollinger band. Distinct from "operand"
 *             because of what the engine can do with it rather than for the phrasing:
 *             only a level carries a side, and `breaks` and `sweeps` need one. An EMA is
 *             a series price crosses; it is not a level price gets rejected from.
 */
export type BuilderValueShape = "operand" | "threshold" | "range" | "distance" | "level";

/**
 * How to explain a right-hand side to the trader, per shape rather than per value.
 *
 * Here rather than in the component because the phrasing is a property of what the
 * engine does with the number — "within 40-60" bounding a value and "within 10 pips of"
 * measuring a distance are two different tests, and a component writing that prose
 * itself would be restating engine behaviour it cannot see.
 */
export const SHAPE_HINTS: Record<BuilderValueShape, string> = {
  operand: "Compared against another line on the chart.",
  threshold: "Compared against a fixed number.",
  range: "True while the value sits between the two ends, inclusive.",
  distance: "True while the two are closer together than this, measured in pips.",
  level: "A price level with a side, so it can be broken through or swept and rejected.",
};

export interface BuilderValue {
  id: string;
  label: string;
  shape: BuilderValueShape;
  fields: readonly BuilderField[];
  operators: readonly ConditionOperator[];
  /**
   * `subject` is handed in because MACD's signal line and histogram have to carry the
   * periods the MACD itself was configured with. Comparing a MACD(8,21,5) against a
   * signal line smoothed from the default 12/26/9 is two different indicators.
   */
  spell: (own: ParamValues, subject: ParamValues) => string;
}

export interface BuilderIndicator {
  id: string;
  label: string;
  /** Section heading in the indicator select. */
  group: string;
  /**
   * Feeds `StrategyCondition.category`. Always "indicator": `compileCondition` diverts
   * "structure" and "confirmation" into the candle-shape branch before it ever looks at
   * the operands, so either of those would strand every rule built here.
   */
  category: ConditionCategory;
  fields: readonly BuilderField[];
  /** One line of help, shown under the row, explaining what the subject actually is. */
  hint: string;
  spell: (params: ParamValues) => string;
  values: readonly BuilderValue[];
}

/** A row in the builder, fully specified — no field is optional, so no state is implied. */
export interface BuilderSelection {
  indicatorId: string;
  params: ParamValues;
  operator: ConditionOperator;
  valueId: string;
  valueParams: ParamValues;
  join: StrategyCondition["join"];
}

/* -------------------------------------------------------------------------- */
/* Operators                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Trader wording for each operator — imported from `ruleLanguage.ts`, which owns it.
 *
 * This was a second copy, and it had already drifted from the one in `LogicTree.tsx` on two
 * of the nine operators (`equals` said "is at" here and "is" there; `is_true` said "is true"
 * here and "shows" there). The same rule therefore read differently in the editor and in the
 * read-only tree. The name is kept because `ConditionBuilder.tsx` and this file's tests are
 * already on it, but the values now come from the single owner and cannot diverge again.
 *
 * Re-exported via a local binding rather than `export { x as y } from`, because the row
 * model below reads it too and a bare re-export would not put it in local scope.
 */
export const OPERATOR_LABELS = OPERATOR_PHRASES;

/**
 * Display order, most used first. Kept separate from `OPERATOR_LABELS` because the
 * order a trader wants to read is not the order the union is declared in — crossings
 * are what most rules are, so they go at the top of every select.
 */
const OPERATOR_ORDER: readonly ConditionOperator[] = [
  "crosses_above",
  "crosses_below",
  "above",
  "below",
  "equals",
  "within",
  "breaks",
  "sweeps",
  "is_true",
];

/** Operators any two resolvable series support. */
const SERIES_OPERATORS: readonly ConditionOperator[] = [
  "crosses_above",
  "crosses_below",
  "above",
  "below",
  "equals",
];

const WITHIN_ONLY: readonly ConditionOperator[] = ["within"];

/**
 * Operators offered on a right-hand side that is a level rather than a plain series.
 *
 * `breaks` and `sweeps` both read `Operand.levelSide` in the engine, and handing either an
 * unsided right-hand side is not a near miss. `sweeps` declines outright — the condition
 * lands in `skipped` and the backtest silently runs without it. `breaks` degrades to a
 * two-way cross that casts no vote on direction, which is `crosses_above` with less
 * information. So neither belongs on a moving average or a bare number, and because
 * operators are declared per *value* rather than per indicator, saying so here is all that
 * is needed: `valuesFor` then narrows the right-hand select to exactly the levels, with no
 * new machinery.
 *
 * The crossing operators stay, which is worth stating because leaving them off looks
 * tidier. `breaks` reads like `crosses_above` with a bias attached, so the two seem to be
 * one rule listed twice — but they take their direction from different places. A crossing
 * takes it from the operator word and always votes the same way; `breaks` takes it from the
 * level's side. On a high the two agree. On a low they are opposites: `crosses_above
 * Previous day low` votes long, `breaks Previous day low` votes short. Dropping the
 * crossings would remove rules, not duplicates.
 *
 * The two directions are not symmetric either. Adding an operator only lengthens a select;
 * removing one changes what the builder can read back, because `parseSelection` recovers a
 * saved condition by looking up its exact spelling in this catalog. The London template's
 * exit is `Price crosses above Previous day high`, noted "a close back above the swept
 * level means the sweep failed" — so dropping a crossing would leave a strategy we ship
 * with a row a trader cannot edit.
 */
const LEVEL_OPERATORS: readonly ConditionOperator[] = [...SERIES_OPERATORS, "breaks", "sweeps"];

/* -------------------------------------------------------------------------- */
/* Fields                                                                      */
/* -------------------------------------------------------------------------- */

const MA_PERIODS = [9, 20, 21, 50, 100, 200];
const RSI_PERIODS = [2, 7, 9, 14, 21];
const BB_PERIODS = [10, 20, 50];
const BB_DEVIATIONS = [1, 1.5, 2, 2.5, 3];
const SWING_LOOKBACKS = [10, 20, 50];

/** A period the trader chooses from a list — any integer resolves, but 37 is a typo. */
const periodField = (
  defaultValue: number,
  presets: readonly number[] = MA_PERIODS,
  key = "period",
  label = "Period",
): BuilderField => ({
  key,
  label,
  defaultValue,
  presets,
  free: false,
  integer: true,
  min: Math.min(...presets),
  max: Math.max(...presets),
  step: 1,
});

/** A number the trader may type, with the common answers offered as shortcuts. */
const numberField = (
  key: string,
  label: string,
  defaultValue: number,
  presets: readonly number[],
  min: number,
  max: number,
  step = 1,
): BuilderField => ({
  key,
  label,
  defaultValue,
  presets,
  free: true,
  integer: false,
  min,
  max,
  step,
});

const deviationField = (): BuilderField => ({
  key: "deviation",
  label: "Deviation",
  defaultValue: 2,
  presets: BB_DEVIATIONS,
  free: false,
  integer: false,
  min: 1,
  max: 3,
  step: 0.5,
});

const pipsField = (): BuilderField => numberField("pips", "Pips", 10, [5, 10, 20, 50], 1, 500);

const read = (params: ParamValues, key: string, fallback: number): number =>
  params[key] ?? fallback;

/* -------------------------------------------------------------------------- */
/* Right-hand values                                                           */
/* -------------------------------------------------------------------------- */

const priceValue: BuilderValue = {
  id: "price",
  label: "Price",
  shape: "operand",
  fields: [],
  operators: SERIES_OPERATORS,
  spell: () => "Price",
};

const maValue = (kind: "SMA" | "EMA", defaultPeriod: number): BuilderValue => ({
  id: kind.toLowerCase(),
  label: kind,
  shape: "operand",
  fields: [periodField(defaultPeriod)],
  operators: SERIES_OPERATORS,
  spell: (own) => `${kind}(${read(own, "period", defaultPeriod)})`,
});

/**
 * One band. The middle band takes no deviation, and that is not an oversight: it is the
 * basis SMA, and `resolveOperand` computes it from the period alone. A deviation select
 * sitting next to it would be a control that changes the label and nothing else.
 *
 * Only the outer two are levels. The basis is a mean and price sits on both sides of it
 * by construction, so "sweeps the basis" names no event — the engine declines it rather
 * than picking a side, so the catalog does not offer it in the first place.
 */
const bandValue = (side: "upper" | "middle" | "lower"): BuilderValue => ({
  id: `bb-${side}`,
  label:
    side === "middle" ? "Middle band (basis)" : `${side[0]!.toUpperCase()}${side.slice(1)} band`,
  shape: side === "middle" ? "operand" : "level",
  fields:
    side === "middle"
      ? [periodField(20, BB_PERIODS)]
      : [periodField(20, BB_PERIODS), deviationField()],
  operators: side === "middle" ? SERIES_OPERATORS : LEVEL_OPERATORS,
  spell: (own) =>
    side === "middle"
      ? `BB(${read(own, "period", 20)}) middle`
      : `BB(${read(own, "period", 20)},${read(own, "deviation", 2)}) ${side}`,
});

/**
 * Yesterday's extremes — the levels traders most often mean when they say "sweep".
 *
 * A calendar lookup in the engine rather than a bar offset, so it does not move with the
 * chart's timeframe: the previous day's high is the same price on the 5-minute as on the
 * 1-hour. No fields, because there is nothing to configure about yesterday.
 *
 * The spelling matches the one `src/lib/templates/strategies.ts` already ships in its
 * London and breakout templates, which is what lets `parseSelection` recover those rows
 * into editable selections instead of returning null and leaving them read-only.
 */
const previousDayValue = (side: "high" | "low"): BuilderValue => ({
  id: `prev-day-${side}`,
  label: `Previous day's ${side}`,
  shape: "level",
  fields: [],
  operators: LEVEL_OPERATORS,
  spell: () => `Previous day ${side}`,
});

/**
 * The highest high or lowest low of the last n bars.
 *
 * The lookback is spelled out rather than left to the engine's 20-bar default, because
 * that default is a choice and a rule that hides it reads as a definition. The field key
 * is "lookback" and not "period" on purpose: `alignParams` deliberately carries a shared
 * key across a value switch, so reusing "period" would turn a trader's 200-period EMA
 * into a 200-bar swing high — a level almost nobody means — the moment they switched the
 * right-hand side.
 */
const swingValue = (side: "high" | "low"): BuilderValue => ({
  id: `swing-${side}`,
  label: `Swing ${side}`,
  shape: "level",
  fields: [periodField(20, SWING_LOOKBACKS, "lookback", "Lookback")],
  operators: LEVEL_OPERATORS,
  // "20-bar high". A bare "high" would resolve to the CURRENT bar's high, which the
  // engine's cascade checks before the swing branch — so the number is load-bearing.
  spell: (own) => `${read(own, "lookback", 20)}-bar ${side}`,
});

/**
 * A tolerance rather than a comparison. Spelled with the unit word because `within`
 * reads "10 pips" as ten pips and a bare "10" as ten in price — off by four orders of
 * magnitude on a currency pair, which is the kind of mistake that still backtests.
 */
const nearMaValue = (kind: "SMA" | "EMA", defaultPeriod: number): BuilderValue => ({
  id: `near-${kind.toLowerCase()}`,
  label: kind,
  shape: "distance",
  fields: [pipsField(), periodField(defaultPeriod)],
  operators: WITHIN_ONLY,
  spell: (own) => `${read(own, "pips", 10)} pips of ${kind}(${read(own, "period", defaultPeriod)})`,
});

const nearBasisValue: BuilderValue = {
  id: "near-bb-middle",
  label: "Middle band (basis)",
  shape: "distance",
  fields: [pipsField(), periodField(20, BB_PERIODS)],
  operators: WITHIN_ONLY,
  spell: (own) => `${read(own, "pips", 10)} pips of BB(${read(own, "period", 20)}) middle`,
};

const spellMacd = (params: ParamValues): string =>
  `MACD(${read(params, "fast", 12)},${read(params, "slow", 26)},${read(params, "signal", 9)})`;

const macdSignalValue: BuilderValue = {
  id: "macd-signal",
  label: "Signal line",
  shape: "operand",
  fields: [],
  operators: SERIES_OPERATORS,
  spell: (_own, subject) => `${spellMacd(subject)} signal`,
};

const macdHistogramValue: BuilderValue = {
  id: "macd-histogram",
  label: "Histogram",
  shape: "operand",
  fields: [],
  operators: SERIES_OPERATORS,
  spell: (_own, subject) => `${spellMacd(subject)} histogram`,
};

/** Zero, spelled as a number, because the engine has no notion of a named zero line. */
const zeroValue: BuilderValue = {
  id: "zero",
  label: "Zero line",
  shape: "threshold",
  fields: [],
  operators: SERIES_OPERATORS,
  spell: () => "0",
};

const rsiLevelValue: BuilderValue = {
  id: "level",
  label: "A level",
  shape: "threshold",
  fields: [numberField("level", "Level", 70, [20, 30, 50, 70, 80], 0, 100)],
  operators: SERIES_OPERATORS,
  spell: (own) => `${read(own, "level", 70)}`,
};

const rsiBandValue: BuilderValue = {
  id: "band",
  label: "A band",
  shape: "range",
  fields: [
    numberField("low", "From", 40, [30, 40, 45], 0, 100),
    numberField("high", "To", 60, [55, 60, 70], 0, 100),
  ],
  operators: WITHIN_ONLY,
  spell: (own) => `${read(own, "low", 40)}-${read(own, "high", 60)}`,
};

/* -------------------------------------------------------------------------- */
/* The catalog                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The indicators, in the order the select shows them.
 *
 * "Price" and "Bollinger Bands" both put Price on the left, because that is the side a
 * trader writes it on: "price crosses above the 200 EMA", "price closes outside the
 * upper band". Nothing stops the engine reading it the other way round — but
 * "EMA(200) crosses below Price" is the same rule stated backwards, and a builder that
 * only offers the backwards phrasing gets used wrong.
 *
 * The MACD histogram is its own entry rather than a mode of the MACD one, because the
 * only thing that varies about a subject here is its numbers, and "line vs histogram"
 * is not a number.
 */
export const BUILDER_INDICATORS: readonly BuilderIndicator[] = [
  {
    id: "price",
    label: "Price vs moving average",
    group: "Price",
    category: "indicator",
    fields: [],
    hint: "The bar's close, compared against a moving average.",
    spell: () => "Price",
    values: [
      maValue("EMA", 200),
      maValue("SMA", 50),
      nearMaValue("EMA", 200),
      nearMaValue("SMA", 50),
    ],
  },
  {
    id: "levels",
    label: "Price vs a level",
    group: "Price",
    category: "indicator",
    fields: [],
    // The whole bar rather than its close, because `sweeps` reads the high and low too — a
    // rejection is an intrabar event. The level itself is described by the value's own hint,
    // which `ConditionBuilder` shows joined onto this one, so this half does not repeat it.
    hint: "The whole bar, high and low included, not only where it closed.",
    spell: () => "Price",
    values: [
      previousDayValue("high"),
      previousDayValue("low"),
      swingValue("high"),
      swingValue("low"),
    ],
  },
  {
    id: "ema",
    label: "EMA",
    group: "Moving averages",
    category: "indicator",
    fields: [periodField(50)],
    hint: "Exponential moving average of the close.",
    spell: (params) => `EMA(${read(params, "period", 50)})`,
    values: [maValue("EMA", 200), maValue("SMA", 200), priceValue],
  },
  {
    id: "sma",
    label: "SMA",
    group: "Moving averages",
    category: "indicator",
    fields: [periodField(50)],
    hint: "Simple moving average of the close.",
    spell: (params) => `SMA(${read(params, "period", 50)})`,
    values: [maValue("SMA", 200), maValue("EMA", 200), priceValue],
  },
  {
    id: "rsi",
    label: "RSI",
    group: "Oscillators",
    category: "indicator",
    fields: [periodField(14, RSI_PERIODS)],
    hint: "Relative strength index, 0 to 100.",
    spell: (params) => `RSI(${read(params, "period", 14)})`,
    values: [rsiLevelValue, rsiBandValue],
  },
  {
    id: "macd",
    label: "MACD line",
    group: "Oscillators",
    category: "indicator",
    fields: [
      periodField(12, [5, 8, 12], "fast", "Fast"),
      periodField(26, [21, 26, 34], "slow", "Slow"),
      periodField(9, [5, 9], "signal", "Signal"),
    ],
    hint: "Fast EMA minus slow EMA. Its signal line and histogram follow these periods.",
    spell: spellMacd,
    values: [macdSignalValue, macdHistogramValue, zeroValue],
  },
  {
    id: "macd-histogram",
    label: "MACD histogram",
    group: "Oscillators",
    category: "indicator",
    fields: [
      periodField(12, [5, 8, 12], "fast", "Fast"),
      periodField(26, [21, 26, 34], "slow", "Slow"),
      periodField(9, [5, 9], "signal", "Signal"),
    ],
    hint: "MACD line minus its signal line — momentum, not level.",
    spell: (params) => `${spellMacd(params)} histogram`,
    values: [zeroValue],
  },
  {
    id: "bollinger",
    label: "Bollinger Bands",
    group: "Bollinger Bands",
    category: "indicator",
    fields: [],
    hint: "Price against a band. The band's own period and deviation are set on the right.",
    spell: () => "Price",
    values: [bandValue("upper"), bandValue("middle"), bandValue("lower"), nearBasisValue],
  },
];

/* -------------------------------------------------------------------------- */
/* Lookups                                                                     */
/* -------------------------------------------------------------------------- */

export function findIndicator(id: string): BuilderIndicator | undefined {
  return BUILDER_INDICATORS.find((indicator) => indicator.id === id);
}

export function findValue(indicator: BuilderIndicator, id: string): BuilderValue | undefined {
  return indicator.values.find((value) => value.id === id);
}

/**
 * Operators this indicator can actually complete, in reading order.
 *
 * Derived from its values rather than declared, so an operator can never be offered
 * with nothing to compare against — the empty right-hand select that would follow is
 * exactly the dead end this builder replaces.
 */
export function operatorsFor(indicator: BuilderIndicator): readonly ConditionOperator[] {
  const offered = new Set(indicator.values.flatMap((value) => value.operators));
  return OPERATOR_ORDER.filter((operator) => offered.has(operator));
}

export function valuesFor(
  indicator: BuilderIndicator,
  operator: ConditionOperator,
): readonly BuilderValue[] {
  return indicator.values.filter((value) => value.operators.includes(operator));
}

/** Indicators grouped for a sectioned select. */
export interface BuilderIndicatorGroup {
  group: string;
  indicators: readonly BuilderIndicator[];
}

/**
 * The catalog split into select option groups, in catalog order.
 *
 * Computed once and frozen rather than rebuilt per call, because a component renders this
 * on every keystroke and a fresh array each time is a new identity for every memo and key
 * that depends on it. The catalog is static data, so there is nothing to recompute.
 */
export const INDICATOR_GROUPS: readonly BuilderIndicatorGroup[] = (() => {
  const groups: { group: string; indicators: BuilderIndicator[] }[] = [];
  for (const indicator of BUILDER_INDICATORS) {
    const existing = groups.find((entry) => entry.group === indicator.group);
    if (existing) existing.indicators.push(indicator);
    else groups.push({ group: indicator.group, indicators: [indicator] });
  }
  return Object.freeze(
    groups.map((entry) =>
      Object.freeze({ group: entry.group, indicators: Object.freeze(entry.indicators) }),
    ),
  );
})();

/** The option groups. A function too, since that is how call sites already read it. */
export function indicatorGroups(): readonly BuilderIndicatorGroup[] {
  return INDICATOR_GROUPS;
}

/* -------------------------------------------------------------------------- */
/* The rendering contract                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Everything needed to draw one row's controls, resolved for a given selection.
 *
 * The point of this type is what a component does *not* have to do: no looking up an
 * indicator, no deciding which operators are legal, no working out whether a right-hand
 * side takes a number or another line, and above all no branching on an indicator's id.
 * A row that has to special-case "bollinger" or "macd" by name means this type did not
 * carry enough, so any such branch downstream is a bug in this file rather than in the
 * component.
 *
 * Each field arrives paired with its current number so the component never has to reach
 * back into the selection to render an input, and `BuilderField.presets`/`.free` say
 * which control to draw: a select of the presets, or a bounded number input with the
 * presets offered as shortcuts.
 */
export interface BuilderRowModel {
  indicator: BuilderIndicator;
  /** Every indicator, grouped — the subject select's options. */
  indicatorOptions: readonly BuilderIndicatorGroup[];
  subjectFields: { field: BuilderField; value: number }[];
  /** Legal for this indicator, in reading order, already labelled. */
  operatorOptions: { operator: ConditionOperator; label: string }[];
  operator: ConditionOperator;
  /** Legal for this indicator *and* this operator — never empty. */
  valueOptions: readonly BuilderValue[];
  value: BuilderValue;
  valueFields: { field: BuilderField; value: number }[];
  /** What the engine will be handed, for a live preview of the row. */
  condition: StrategyCondition;
  /** Help for the subject, and for the right-hand side as its shape reads. */
  hint: string;
  valueHint: string;
}

const pairFields = (
  fields: readonly BuilderField[],
  params: ParamValues,
): { field: BuilderField; value: number }[] =>
  fields.map((field) => ({ field, value: readField(params, field) }));

/**
 * The selection with the indicator and value it names, or null if it names neither.
 *
 * Returned together because resolving them is the same lookup the caller would otherwise
 * repeat, and because handing back only ids forces a consumer to write `| undefined`
 * guards for a case that cannot happen after reconciliation.
 */
export function resolveSelection(
  selection: BuilderSelection,
): { selection: BuilderSelection; indicator: BuilderIndicator; value: BuilderValue } | null {
  const indicator = findIndicator(selection.indicatorId);
  if (!indicator) return null;
  const value = findValue(indicator, selection.valueId);
  if (!value) return null;
  return { selection, indicator, value };
}

/**
 * Resolve a selection into everything one row needs to render itself.
 *
 * Takes the raw selection and repairs it on the way through, so a component can hand
 * over whatever its last edit produced: changing the indicator select leaves behind an
 * operator and a value belonging to the previous indicator, and this is where that stops
 * being the component's problem.
 */
export function describeRow(selection: BuilderSelection, id: string): BuilderRowModel {
  const fixed = reconcileSelection(selection);
  // Non-null by construction: `reconcileSelection` only ever returns an indicator and
  // value that exist, and `buildCondition` is null only when they do not.
  const { indicator, value } = resolveSelection(fixed)!;
  return {
    indicator,
    indicatorOptions: INDICATOR_GROUPS,
    subjectFields: pairFields(indicator.fields, fixed.params),
    operatorOptions: operatorsFor(indicator).map((operator) => ({
      operator,
      label: OPERATOR_LABELS[operator],
    })),
    operator: fixed.operator,
    valueOptions: valuesFor(indicator, fixed.operator),
    value,
    valueFields: pairFields(value.fields, fixed.valueParams),
    condition: buildCondition(fixed, id)!,
    hint: indicator.hint,
    valueHint: SHAPE_HINTS[value.shape],
  };
}

/* -------------------------------------------------------------------------- */
/* Selections                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Fill in the fields a selection is missing and drop the ones it should not have.
 *
 * Dropping matters: switching from Bollinger to SMA must not leave a stale "deviation"
 * behind, or the next switch back would silently reuse a number the trader set for a
 * different indicator. Keeping a shared key is the opposite case and is deliberate —
 * a trader who set period 50 on the SMA means 50 when they switch to the EMA.
 *
 * It is also the one place every number passes through on its way to a spelling, so it is
 * where the field's own bounds are made true rather than decorative. `buildCondition` and
 * `reconcileSelection` both go through here, which is what lets the exhaustive test speak
 * for arbitrary input and not only for the presets it enumerates.
 */
function alignParams(fields: readonly BuilderField[], given: ParamValues): ParamValues {
  const aligned: Record<string, number> = {};
  for (const field of fields) {
    aligned[field.key] = sanitiseField(field, given[field.key]);
  }
  return aligned;
}

/**
 * Force one number into the range the field claims, because every way out of that range
 * is a rule that reads as valid and is not.
 *
 * NaN and a fractional period both spell something `resolveOperand` cannot match, so the
 * rule lands in `skipped` and the backtest runs without it. A period of 0 is the quieter
 * version: it resolves, so nothing is reported, and the series it names is meaningless.
 */
function sanitiseField(field: BuilderField, raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return field.defaultValue;
  const clamped = Math.min(field.max, Math.max(field.min, raw));
  return field.integer ? Math.round(clamped) : clamped;
}

/** The value of one field, sanitised — the read a consumer should use over indexing. */
export function readField(params: ParamValues, field: BuilderField): number {
  return sanitiseField(field, params[field.key]);
}

export function defaultFieldValues(fields: readonly BuilderField[]): ParamValues {
  return alignParams(fields, {});
}

/**
 * Repair a selection after any one field changed.
 *
 * The UI edits a single select at a time, and changing the indicator invalidates the
 * operator, which invalidates the value, which invalidates its numbers. Rather than
 * four cascading handlers that each have to remember the others, every change goes
 * through here and the invalid parts fall back to defaults.
 */
export function reconcileSelection(selection: BuilderSelection): BuilderSelection {
  const indicator = findIndicator(selection.indicatorId) ?? BUILDER_INDICATORS[0]!;
  const operators = operatorsFor(indicator);
  const operator = operators.includes(selection.operator) ? selection.operator : operators[0]!;
  const candidates = valuesFor(indicator, operator);
  // Non-null because `operatorsFor` is the union over the values, so an offered
  // operator always has at least one value that offers it.
  const value = candidates.find((entry) => entry.id === selection.valueId) ?? candidates[0]!;
  return {
    indicatorId: indicator.id,
    params: alignParams(indicator.fields, selection.params),
    operator,
    valueId: value.id,
    valueParams: alignParams(value.fields, selection.valueParams),
    join: selection.join,
  };
}

/** A fresh row, at every default. `join` is the caller's business — it depends on position. */
export function defaultSelection(
  join: StrategyCondition["join"] = "IF",
  indicatorId = BUILDER_INDICATORS[0]!.id,
): BuilderSelection {
  return reconcileSelection({
    indicatorId,
    params: {},
    operator: "crosses_above",
    valueId: "",
    valueParams: {},
    join,
  });
}

/**
 * The selection, as the condition the engine will be handed.
 *
 * The one function in this module the backtest depends on, and the reason everything
 * above is data: the strings it returns are the strings `resolveOperand` has to match.
 */
export function buildCondition(selection: BuilderSelection, id: string): StrategyCondition | null {
  const indicator = findIndicator(selection.indicatorId);
  if (!indicator) return null;
  const value = findValue(indicator, selection.valueId);
  if (!value) return null;
  const params = alignParams(indicator.fields, selection.params);
  return {
    id,
    category: indicator.category,
    subject: indicator.spell(params),
    operator: selection.operator,
    value: value.spell(alignParams(value.fields, selection.valueParams), params),
    join: selection.join,
  };
}

/* -------------------------------------------------------------------------- */
/* Enumeration and the reverse lookup                                          */
/* -------------------------------------------------------------------------- */

/**
 * The numbers the guard test substitutes for one field.
 *
 * A free field adds its two bounds, because a trader who drags an input to its limit
 * reaches those spellings too and "0" and "100" have to resolve like any other number.
 */
function fieldSamples(field: BuilderField): number[] {
  const values = field.free ? [...field.presets, field.min, field.max] : [...field.presets];
  return [...new Set(values)];
}

function paramCombinations(fields: readonly BuilderField[]): ParamValues[] {
  let combinations: ParamValues[] = [{}];
  for (const field of fields) {
    const next: ParamValues[] = [];
    for (const partial of combinations) {
      for (const sample of fieldSamples(field)) {
        next.push({ ...partial, [field.key]: sample });
      }
    }
    combinations = next;
  }
  return combinations;
}

/**
 * Every selection the catalog can express.
 *
 * Exported for the test rather than for the UI. It is the whole reason the catalog is
 * finite: a builder whose output cannot be listed cannot be checked against the engine,
 * and an unchecked builder is one silent rename away from dropping rules.
 */
export function enumerateSelections(): BuilderSelection[] {
  const selections: BuilderSelection[] = [];
  for (const indicator of BUILDER_INDICATORS) {
    for (const params of paramCombinations(indicator.fields)) {
      for (const operator of operatorsFor(indicator)) {
        for (const value of valuesFor(indicator, operator)) {
          for (const valueParams of paramCombinations(value.fields)) {
            selections.push({
              indicatorId: indicator.id,
              params,
              operator,
              valueId: value.id,
              valueParams,
              join: "IF",
            });
          }
        }
      }
    }
  }
  return selections;
}

/** The engine's own normalisation, so a lookup is as forgiving as a resolution. */
const normalise = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");

// The delimiter is NUL because every spelling is printable ASCII, making it the one
// character that cannot appear inside a field and so collide two rows onto one key. Written
// as an escape rather than a literal control character, so the file stays plain text.
const spellingKey = (subject: string, operator: ConditionOperator, value: string) =>
  `${normalise(subject)}\u0000${operator}\u0000${normalise(value)}`;

let spellingIndex: Map<string, BuilderSelection> | null = null;

/**
 * Recover the selection behind a condition, or null if the builder could not have made
 * it.
 *
 * Built by spelling out the whole catalog and indexing the result rather than by parsing
 * the strings back, which matters more than it looks: a parser would be a second
 * implementation of the same regexes, free to drift from `spell` and from
 * `resolveOperand` both. This cannot drift — if a spelling is not in here, the builder
 * cannot produce it either.
 *
 * The null case is the AI parser's output in wording the catalog does not use. That is a
 * row the trader can reorder, rejoin and delete but not re-pick, which is honest: the
 * alternative is a select that silently rewrites their rule into the nearest thing it
 * knows.
 */
export function parseSelection(condition: StrategyCondition): BuilderSelection | null {
  if (!spellingIndex) {
    spellingIndex = new Map();
    for (const selection of enumerateSelections()) {
      const built = buildCondition(selection, "probe");
      if (!built) continue;
      const key = spellingKey(built.subject, built.operator, built.value);
      if (!spellingIndex.has(key)) spellingIndex.set(key, selection);
    }
  }
  const hit = spellingIndex.get(
    spellingKey(condition.subject, condition.operator, condition.value),
  );
  return hit ? { ...hit, join: condition.join } : null;
}
