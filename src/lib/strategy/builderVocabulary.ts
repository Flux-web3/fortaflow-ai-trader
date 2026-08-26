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
 *   ADX(14)                    the directional-movement branch. +DI and -DI are written
 *   +DI(14)                    with the sign in front and never reversed: "20-DI" reads to
 *   -DI(14)                    the engine as "period 20 of DI" with the sign eaten as
 *                              punctuation, so it declines it rather than guess a side
 *   Stochastic(14,3,3) %K      the stochastic branch, with all three periods stated. The
 *   Stochastic(14,3,3) %D      middle number is %K's smoothing, so 1 there is the "fast"
 *                              stochastic and 3 the slow one — spelled as the number
 *                              rather than the adjective, because the branch prefers
 *                              explicit periods over the word and the label then names
 *                              which of the two actually ran
 *   Session VWAP               the VWAP branch. No parameters: the series resets at UTC
 *                              midnight, so there is no period to configure
 *   BB(20,2) bandwidth         the derived-Bollinger branch, which sits immediately before
 *   BB(20,2) %B                the band branch in the cascade. Both keep the deviation,
 *                              unlike "BB(20) middle" — it scales both readings
 *   10 pips of Session VWAP    `within` again
 *
 * UNITS, WHICH ARE THE OTHER WAY TO GET THIS WRONG
 * A spelling that resolves is only half of a rule. The engine will compare Bollinger %B,
 * which lives on 0 to 1, against the 80 a trader means for a stochastic: the condition
 * compiles, the run completes, and it is false on every bar. Nothing reports that, and
 * the exhaustive test below cannot catch it either, because such a rule is perfectly
 * testable — it just never fires. So thresholds are declared per scale rather than shared,
 * which is what `thresholdValue` is for: it takes the scale as an argument so that adding
 * an oscillator cannot quietly inherit RSI's 0-100 quick picks.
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

/**
 * Wilder's 14 and the halves and doubles of it traders actually reach for.
 *
 * Capped at 28 rather than opened up to the moving-average list, because ADX is written
 * from bar `2 * period - 1` — the smoothing runs twice — so a 200-period ADX is blank for
 * the first 399 bars. On a backtest window of a few months of daily candles that is the
 * whole window: the rule resolves, is never true, and the run reports a strategy that took
 * no trades rather than one that could not be measured. 28 needs 55 bars, which any usable
 * window has.
 */
const ADX_PERIODS = [7, 14, 21, 28];

/**
 * The stochastic's three numbers, kept short on purpose.
 *
 * Smoothing is [1, 3] and nothing else because those two are the whole choice: 1 is the
 * fast stochastic (the raw %K) and 3 is the slow one, and every charting package offers
 * exactly that pair under those two names. A 2 or a 4 is a number with no reading.
 */
const STOCH_PERIODS = [5, 9, 14, 21];
const STOCH_SMOOTHING = [1, 3];
const STOCH_D_PERIODS = [3, 5];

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

/**
 * One number on the subject's own scale — RSI's 70, ADX's 25, %B's 1.
 *
 * A factory taking the scale, rather than one shared 0-100 value, because the scale is
 * precisely the thing that goes wrong silently. Handing %B the RSI presets would offer 80
 * as a quick pick for a series whose whole range is roughly -0.3 to 1.3: it resolves, the
 * backtest completes, and the condition is false on every bar of every window. That is
 * invisible to the exhaustive compile test, because a rule that never fires is still a
 * rule the engine can measure. Making the scale an argument is what makes it impossible to
 * add an oscillator and forget.
 *
 * The id is "level" on every scale, deliberately. `alignParams` keeps a value selection
 * alive across an indicator switch, so a trader on "RSI above 70" who switches the subject
 * to the stochastic stays on the threshold row rather than being dropped back to whatever
 * value happens to be listed first — and the number itself is clamped into the new scale on
 * the way through, so the carry cannot smuggle a 70 onto a 0-1 series.
 */
const thresholdValue = (scale: {
  defaultValue: number;
  presets: readonly number[];
  min: number;
  max: number;
  step: number;
}): BuilderValue => ({
  id: "level",
  label: "A level",
  shape: "threshold",
  fields: [
    numberField(
      "level",
      "Level",
      scale.defaultValue,
      scale.presets,
      scale.min,
      scale.max,
      scale.step,
    ),
  ],
  operators: SERIES_OPERATORS,
  spell: (own) => `${read(own, "level", scale.defaultValue)}`,
});

/**
 * Two ends of a band, for the same reason and with the same scale argument.
 *
 * Both ends share one min/max, because a range whose ends live on different scales is not
 * a range. The engine sorts them itself, so an inverted pair is a harmless spelling rather
 * than a broken rule — which is why neither end constrains the other here.
 */
const rangeValue = (scale: {
  low: { defaultValue: number; presets: readonly number[] };
  high: { defaultValue: number; presets: readonly number[] };
  min: number;
  max: number;
  step: number;
}): BuilderValue => ({
  id: "band",
  label: "A band",
  shape: "range",
  fields: [
    numberField(
      "low",
      "From",
      scale.low.defaultValue,
      scale.low.presets,
      scale.min,
      scale.max,
      scale.step,
    ),
    numberField(
      "high",
      "To",
      scale.high.defaultValue,
      scale.high.presets,
      scale.min,
      scale.max,
      scale.step,
    ),
  ],
  operators: WITHIN_ONLY,
  spell: (own) =>
    `${read(own, "low", scale.low.defaultValue)}-${read(own, "high", scale.high.defaultValue)}`,
});

const rsiLevelValue = thresholdValue({
  defaultValue: 70,
  presets: [20, 30, 50, 70, 80],
  min: 0,
  max: 100,
  step: 1,
});

const rsiBandValue = rangeValue({
  low: { defaultValue: 40, presets: [30, 40, 45] },
  high: { defaultValue: 60, presets: [55, 60, 70] },
  min: 0,
  max: 100,
  step: 1,
});

/**
 * A threshold on the directional-movement scale, shared by ADX, +DI and -DI.
 *
 * One value for all three because they genuinely are one scale — all three are Wilder's
 * normalised 0-100 readings, not three coincidentally similar ranges — so a second copy
 * would be a place for them to drift apart. 25 is the default because "ADX above 25" is the
 * trend-strength filter the indicator is mostly used for; 20 is offered next to it because
 * the 20-versus-25 argument is the one real disagreement about this indicator and picking a
 * side for the trader would be pretending it is settled.
 *
 * Above 40 is offered as the far end rather than the field's max, which is 100: an ADX of
 * 100 is arithmetically reachable and never happens, and a quick pick that cannot fire is
 * worse than no quick pick.
 */
const dmiLevelValue = thresholdValue({
  defaultValue: 25,
  presets: [15, 20, 25, 30, 40],
  min: 0,
  max: 100,
  step: 1,
});

/**
 * The opposite directional line, carrying the subject's own period.
 *
 * Handed the subject's params for the reason MACD's signal line is: a +DI(14) compared
 * against a -DI smoothed over a different lookback is two indicators on one row, and it
 * would read as a crossover while measuring nothing of the kind. There is no period control
 * on the right-hand side at all, so the two cannot be set apart in the first place.
 *
 * A DI crossover is the directional half of the ADX system — ADX says a trend exists, the
 * cross says which way — so this is the one value on these entries that carries a signal
 * rather than a filter.
 */
const diValue = (side: "+" | "-"): BuilderValue => ({
  id: side === "+" ? "di-plus" : "di-minus",
  label: `${side}DI`,
  shape: "operand",
  fields: [],
  operators: SERIES_OPERATORS,
  spell: (_own, subject) => `${side}DI(${read(subject, "period", 14)})`,
});

/**
 * All three stochastic periods, stated rather than defaulted.
 *
 * The middle number is %K's smoothing, and it carries the fast/slow distinction the engine
 * would otherwise take from an adjective: 1 is the fast stochastic, 3 the slow. Spelled as
 * the number because the engine's stochastic branch prefers explicit periods over the word
 * "fast", so the number is the reading that survives either way — and because the restated
 * rule on the results screen then says which of the two ran instead of an unqualified
 * "Stochastic" that reads as whatever the reader assumes the default is.
 */
const spellStochastic = (params: ParamValues): string =>
  `Stochastic(${read(params, "period", 14)},${read(params, "smoothing", 3)},${read(params, "dperiod", 3)})`;

const stochasticDValue: BuilderValue = {
  id: "stoch-d",
  label: "%D (signal line)",
  shape: "operand",
  fields: [],
  operators: SERIES_OPERATORS,
  spell: (_own, subject) => `${spellStochastic(subject)} %D`,
};

/**
 * The stochastic's landmarks. 80 and 20 rather than RSI's 70 and 30: the two oscillators
 * are both on 0-100 but their conventional lines are not the same, and offering RSI's would
 * be a shared constant standing in for a convention it does not describe.
 */
const stochasticLevelValue = thresholdValue({
  defaultValue: 80,
  presets: [10, 20, 50, 80, 90],
  min: 0,
  max: 100,
  step: 1,
});

const stochasticBandValue = rangeValue({
  low: { defaultValue: 20, presets: [10, 20, 30] },
  high: { defaultValue: 80, presets: [70, 80, 90] },
  min: 0,
  max: 100,
  step: 1,
});

/**
 * The day's volume-weighted average price, as a right-hand side for price.
 *
 * No fields, because there is nothing to configure: the engine's series is cumulative from
 * UTC midnight and resets each day, so it has no period. "Session" is in the spelling even
 * though a bare "VWAP" resolves to the same series, because a reader of the restated rule
 * needs to know they are looking at a day's running mean rather than a rolling one.
 *
 * `operand` and not `level`, which is the one judgement here worth writing down: VWAP is a
 * price, and every other price in this catalog is a level. But a level is a boundary with a
 * side, and VWAP is a mean that price sits on both sides of by construction — "low < vwap
 * && close > vwap" is satisfied by ordinary trade around the average, not by a failed
 * break. So `sweeps` has no side to read and the engine declines it outright, which would
 * put the condition in `skipped` and run the backtest without it. The same argument the
 * Bollinger basis already makes, and `rules.ts` makes it again on the VWAP branch itself.
 */
const sessionVwapValue: BuilderValue = {
  id: "session-vwap",
  label: "Session VWAP",
  shape: "operand",
  fields: [],
  operators: SERIES_OPERATORS,
  spell: () => "Session VWAP",
};

const nearVwapValue: BuilderValue = {
  id: "near-vwap",
  label: "Session VWAP",
  shape: "distance",
  fields: [pipsField()],
  operators: WITHIN_ONLY,
  spell: (own) => `${read(own, "pips", 10)} pips of Session VWAP`,
};

/**
 * The two readings derived from the envelope rather than taken from inside it.
 *
 * Both keep the deviation, unlike "BB(20) middle" which drops it. That is not a stylistic
 * choice: bandwidth is `(upper - lower) / middle * 100` and %B is where price sits between
 * the two outer bands, so both are scaled by the deviation directly — a 3σ bandwidth is one
 * and a half times a 2σ one on the same bars. Dropping it would label two different series
 * identically.
 */
const spellBollingerDerived = (part: "bandwidth" | "%B", params: ParamValues): string =>
  `BB(${read(params, "period", 20)},${read(params, "deviation", 2)}) ${part}`;

/**
 * A squeeze threshold, in percent of the basis.
 *
 * The series is already `(upper - lower) / middle * 100`, so "bandwidth below 2" means two
 * percent and no scaling happens anywhere. The presets are single digits because that is
 * where FX lives: on the probe bars a 20/2 bandwidth runs between 0.03 and 0.63, and hourly
 * majors are of that order, while a daily major sits nearer 1-3. 5 is the top preset so an
 * index or a crypto pair has something to reach for.
 *
 * The max is 25 rather than 100. 100 is reachable in principle — it only needs the bands
 * four sigma apart to be as wide as the price itself — but nobody writes a squeeze or an
 * expansion threshold up there, and `fieldSamples` feeds the max to the guard test as a real
 * spelling, so a max nobody means is a preset nobody means.
 *
 * No band value here. "Bandwidth within 0-2" is the same rule as "bandwidth below 2",
 * because the series cannot be negative — the two ends would be a control with one live
 * half.
 */
const bandwidthLevelValue = thresholdValue({
  defaultValue: 2,
  presets: [0.5, 1, 2, 3, 5],
  min: 0,
  max: 25,
  step: 0.1,
});

/**
 * %B, which is on 0 TO 1 and not 0 to 100. This is the units trap in this file.
 *
 * 0 is the lower band, 0.5 the basis, 1 the upper. So "%B above 1" is the idiomatic "closed
 * outside the upper band" and "%B below 0" the same on the other side, which is why 1 is the
 * default. The stochastic's 80 and 20 are deliberately absent: they resolve, they compile,
 * and on a series that tops out near 1.3 they are false on every bar of every window — a
 * strategy reported as having taken no trades rather than as having been mis-stated.
 *
 * The bounds run past both ends of the band, to -0.5 and 1.5, because that is where the
 * interesting closes are: a %B of -0.2 is a bar that closed well below the lower band, and
 * a trader filtering for a deep excursion needs to be able to say so.
 */
const percentBLevelValue = thresholdValue({
  defaultValue: 1,
  presets: [0, 0.5, 0.8, 1],
  min: -0.5,
  max: 1.5,
  step: 0.1,
});

/**
 * "Inside the bands", which is the one %B rule a single threshold cannot state.
 *
 * Its ends stop at 0 rather than following the threshold down to -0.5, and the reason is
 * legibility rather than arithmetic. The range is spelled with a hyphen, so a negative end
 * comes out as "0.5--0.2"; the engine's range regex reads that correctly, but nobody else
 * does, and a band with both ends below zero names no state price is ever in for long.
 */
const percentBBandValue = rangeValue({
  low: { defaultValue: 0, presets: [0, 0.2, 0.5] },
  high: { defaultValue: 1, presets: [0.5, 0.8, 1] },
  min: 0,
  max: 1.5,
  step: 0.1,
});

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
 * is not a number. The two derived Bollinger readings are separate entries for a second
 * reason on top of that one: bandwidth and %B go on the left, and "Bollinger Bands" puts
 * Price there.
 *
 * WHAT IS NOT HERE, AND WHY IT IS NOT AN OVERSIGHT
 * There is no %D subject entry beside "Stochastic %K", and no VWAP subject entry beside
 * "Price vs session VWAP". Both are cases where the missing entry would only restate a rule
 * the catalog already has: "%D crosses above %K" is the same event as "%K crosses below %D",
 * and "Session VWAP below Price" is "Price above Session VWAP". The one thing a %D entry
 * would genuinely add is "%D below 20", and %D is a three-bar mean of %K — so that rule
 * fires later on the same move as "%K below 20", which is already offered. The MACD
 * histogram earns its entry because "histogram above zero" cannot be said from the MACD-line
 * entry at all; these two can, so they would be length in a select rather than reach.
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
    id: "vwap",
    label: "Price vs session VWAP",
    group: "Price",
    category: "indicator",
    fields: [],
    // Its own entry rather than a fifth value on "Price vs moving average", whose label and
    // hint both promise a moving average. VWAP is an average of price weighted by volume and
    // reset every day, which is a different thing to explain and a different thing to trust:
    // it is the only series in this catalog that needs the feed to carry volume, and it comes
    // back as NaN when the feed does not. A trader deserves to be told that where they pick
    // it, not to find a silent third of their rules missing.
    hint: "The bar's close against the day's volume-weighted average, which resets at UTC midnight. Needs a feed with volume.",
    spell: () => "Price",
    values: [sessionVwapValue, nearVwapValue],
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
    id: "stochastic",
    label: "Stochastic %K",
    group: "Oscillators",
    category: "indicator",
    // "period" is shared with the other oscillators on purpose, the way SMA and EMA share
    // it: a trader who set 21 means a 21-bar lookback whichever of them they switch to.
    //
    // "dperiod" deliberately is NOT called "signal", which it is tempting to call it — %D is
    // the stochastic's signal line. `alignParams` carries a shared key across an indicator
    // switch, so naming it "signal" would hand MACD's signal periods (5 and 9) to %D, whose
    // own vocabulary is 3 and 5. It would be clamped rather than accepted, so the trader's
    // number silently becomes a different one; a key of its own means the switch leaves %D at
    // its own default and says nothing it did not mean.
    fields: [
      periodField(14, STOCH_PERIODS, "period", "%K period"),
      periodField(3, STOCH_SMOOTHING, "smoothing", "%K smoothing"),
      periodField(3, STOCH_D_PERIODS, "dperiod", "%D period"),
    ],
    hint: "Where the close sits in the recent range, 0 to 100. Smoothing 1 is the fast stochastic, 3 the slow one.",
    spell: (params) => `${spellStochastic(params)} %K`,
    values: [stochasticDValue, stochasticLevelValue, stochasticBandValue],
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
    id: "adx",
    label: "ADX",
    group: "Trend strength",
    category: "indicator",
    fields: [periodField(14, ADX_PERIODS)],
    hint: "How strongly price is trending, 0 to 100, without saying which way. Above 25 is the usual filter.",
    spell: (params) => `ADX(${read(params, "period", 14)})`,
    // A threshold and nothing else. ADX has no line to cross and no band worth bounding: it
    // is a filter, and the whole of what a filter needs is a number to be over or under. The
    // two directional lines are not offered here either, because "ADX above +DI" compares a
    // trend's strength against one side of its direction and answers nothing.
    values: [dmiLevelValue],
  },
  {
    id: "di-plus",
    label: "+DI",
    group: "Trend strength",
    category: "indicator",
    fields: [periodField(14, ADX_PERIODS)],
    hint: "Upward directional movement. Crossing above -DI is the ADX system's long signal.",
    spell: (params) => `+DI(${read(params, "period", 14)})`,
    values: [diValue("-"), dmiLevelValue],
  },
  {
    id: "di-minus",
    label: "-DI",
    group: "Trend strength",
    category: "indicator",
    fields: [periodField(14, ADX_PERIODS)],
    hint: "Downward directional movement. Crossing above +DI is the ADX system's short signal.",
    spell: (params) => `-DI(${read(params, "period", 14)})`,
    // Both directions of the cross are reachable from either entry — "+DI crosses below -DI"
    // is the same event as "-DI crosses above +DI" — so this entry looks like the first one
    // written backwards. It is kept because a rule is read, not only built: a trader writing a
    // short setup writes "-DI crosses above +DI", and a builder that only offers the long
    // phrasing makes them invert the operator in their head to say the ordinary thing. The
    // same argument as EMA and SMA each listing the other.
    values: [diValue("+"), dmiLevelValue],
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
  {
    id: "bb-bandwidth",
    label: "Bollinger bandwidth",
    group: "Bollinger Bands",
    category: "indicator",
    // Its own entry rather than a value on the one above, because it goes on the LEFT. The
    // rule traders write is "bandwidth below 2" — the squeeze — and the entry above puts Price
    // on the left, where a bandwidth on the right would be a price compared against a percent.
    fields: [periodField(20, BB_PERIODS), deviationField()],
    hint: "How far apart the bands are, as a percent of the basis. Below 2 is the usual squeeze.",
    spell: (params) => spellBollingerDerived("bandwidth", params),
    values: [bandwidthLevelValue],
  },
  {
    id: "bb-percent-b",
    label: "Bollinger %B",
    group: "Bollinger Bands",
    category: "indicator",
    fields: [periodField(20, BB_PERIODS), deviationField()],
    hint: "Where the close sits between the bands: 0 is the lower band, 0.5 the basis, 1 the upper. Above 1 is a close outside the upper band.",
    spell: (params) => spellBollingerDerived("%B", params),
    values: [percentBLevelValue, percentBBandValue],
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
