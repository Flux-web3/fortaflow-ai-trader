/**
 * The supported indicator and operator registry, derived from the engine-verified builder
 * vocabulary. Nothing here adds a capability: every indicator listed is a
 * `BUILDER_INDICATORS` entry (a test asserts the two sets are identical), and the metadata
 * only describes what the engine already does.
 */
import { BUILDER_INDICATORS, findIndicator, findValue, operatorsFor } from "../builderVocabulary";
import { OPERATOR_PHRASES } from "../ruleLanguage";
import type { ConditionOperator } from "../../types";
import type { RuleSelection } from "./types";

export type IndicatorCategory = "Trend" | "Momentum" | "Volatility" | "Price action";
export type OutputKind = "price" | "oscillator-0-100" | "oscillator-unbounded" | "ratio";

export interface IndicatorMeta {
  category: IndicatorCategory;
  output: OutputKind;
  /** Needs traded volume in the dataset (refused on FX quoted-size / tick / no-volume data). */
  needsTradedVolume: boolean;
  limitations: string[];
}

const META: Record<string, IndicatorMeta> = {
  price: { category: "Price action", output: "price", needsTradedVolume: false, limitations: [] },
  levels: {
    category: "Price action",
    output: "price",
    needsTradedVolume: false,
    limitations: ["Previous-day levels use the UTC calendar day."],
  },
  vwap: {
    category: "Price action",
    output: "price",
    needsTradedVolume: true,
    limitations: [
      "Resets at 00:00 UTC.",
      "Undefined without traded volume (FX quotes carry none).",
    ],
  },
  ema: {
    category: "Trend",
    output: "price",
    needsTradedVolume: false,
    limitations: ["Seeded with the SMA of the first period bars."],
  },
  sma: { category: "Trend", output: "price", needsTradedVolume: false, limitations: [] },
  rsi: {
    category: "Momentum",
    output: "oscillator-0-100",
    needsTradedVolume: false,
    limitations: ["Wilder smoothing, seeded with a simple average."],
  },
  stochastic: {
    category: "Momentum",
    output: "oscillator-0-100",
    needsTradedVolume: false,
    limitations: [],
  },
  macd: {
    category: "Momentum",
    output: "oscillator-unbounded",
    needsTradedVolume: false,
    limitations: [],
  },
  "macd-histogram": {
    category: "Momentum",
    output: "oscillator-unbounded",
    needsTradedVolume: false,
    limitations: [],
  },
  adx: {
    category: "Trend",
    output: "oscillator-0-100",
    needsTradedVolume: false,
    limitations: ["Needs about 2x period bars before its first value."],
  },
  "di-plus": {
    category: "Trend",
    output: "oscillator-0-100",
    needsTradedVolume: false,
    limitations: [],
  },
  "di-minus": {
    category: "Trend",
    output: "oscillator-0-100",
    needsTradedVolume: false,
    limitations: [],
  },
  bollinger: { category: "Volatility", output: "price", needsTradedVolume: false, limitations: [] },
  "bb-bandwidth": {
    category: "Volatility",
    output: "ratio",
    needsTradedVolume: false,
    limitations: [],
  },
  "bb-percent-b": {
    category: "Volatility",
    output: "ratio",
    needsTradedVolume: false,
    limitations: [],
  },
};

export interface IndicatorEntry {
  id: string;
  name: string;
  description: string;
  category: IndicatorCategory;
  output: OutputKind;
  parameters: {
    key: string;
    label: string;
    default: number;
    min: number;
    max: number;
    integer: boolean;
  }[];
  operators: { op: ConditionOperator; phrase: string }[];
  /** Crypto and FX both, unless the indicator needs traded volume (crypto only). */
  markets: ("crypto" | "fx")[];
  /** Every timeframe the engine has: indicators are computed on whatever bars they are given. */
  timeframes: "all";
  limitations: string[];
}

export function indicatorRegistry(): IndicatorEntry[] {
  return BUILDER_INDICATORS.map((ind) => {
    const meta = META[ind.id];
    if (!meta) throw new Error(`No registry metadata for engine indicator ${ind.id}`);
    return {
      id: ind.id,
      name: ind.label,
      description: ind.hint,
      category: meta.category,
      output: meta.output,
      parameters: ind.fields.map((f) => ({
        key: f.key,
        label: f.label,
        default: f.defaultValue,
        min: f.min,
        max: f.max,
        integer: f.integer,
      })),
      operators: operatorsFor(ind).map((op) => ({ op, phrase: OPERATOR_PHRASES[op] })),
      markets: meta.needsTradedVolume ? ["crypto"] : ["crypto", "fx"],
      timeframes: "all",
      limitations: meta.limitations,
    };
  });
}

export function indicatorMeta(id: string): IndicatorMeta | null {
  return META[id] ?? null;
}

/** True when the selection reads volume anywhere (indicator or right-hand value). */
export function selectionNeedsTradedVolume(selection: RuleSelection): boolean {
  if (META[selection.indicatorId]?.needsTradedVolume) return true;
  return /vwap/i.test(selection.valueId);
}

export interface SelectionProblem {
  code:
    | "UNKNOWN_INDICATOR"
    | "UNKNOWN_VALUE"
    | "OPERATOR_NOT_SUPPORTED"
    | "PARAM_MISSING"
    | "PARAM_OUT_OF_RANGE"
    | "PARAM_NOT_INTEGER";
  message: string;
}

/**
 * Checks a selection against the engine-verified catalogue WITHOUT the silent clamping
 * `buildCondition` applies: a period outside the verified range is reported, never moved.
 */
export function checkSelection(selection: RuleSelection): SelectionProblem[] {
  const ind = findIndicator(selection.indicatorId);
  if (!ind)
    return [
      {
        code: "UNKNOWN_INDICATOR",
        message: `"${selection.indicatorId}" is not an indicator the engine supports.`,
      },
    ];
  const value = findValue(ind, selection.valueId);
  if (!value) {
    return [
      {
        code: "UNKNOWN_VALUE",
        message: `"${selection.valueId}" cannot be compared with ${ind.label}.`,
      },
    ];
  }
  const problems: SelectionProblem[] = [];
  if (!value.operators.includes(selection.operator)) {
    problems.push({
      code: "OPERATOR_NOT_SUPPORTED",
      message: `"${OPERATOR_PHRASES[selection.operator] ?? selection.operator}" is not supported between ${ind.label} and ${value.label}.`,
    });
  }
  const check = (
    fields: typeof ind.fields,
    params: Readonly<Record<string, number>>,
    owner: string,
  ) => {
    for (const f of fields) {
      const v = params[f.key];
      if (v === undefined || !Number.isFinite(v)) {
        problems.push({ code: "PARAM_MISSING", message: `${owner}: ${f.label} is not set.` });
        continue;
      }
      if (f.integer && !Number.isInteger(v)) {
        problems.push({
          code: "PARAM_NOT_INTEGER",
          message: `${owner}: ${f.label} must be a whole number (got ${v}).`,
        });
      }
      if (v < f.min || v > f.max) {
        problems.push({
          code: "PARAM_OUT_OF_RANGE",
          message: `${owner}: ${f.label} ${v} is outside the verified range ${f.min}–${f.max}.`,
        });
      }
    }
  };
  check(ind.fields, selection.params, ind.label);
  check(value.fields, selection.valueParams, value.label);
  return problems;
}
