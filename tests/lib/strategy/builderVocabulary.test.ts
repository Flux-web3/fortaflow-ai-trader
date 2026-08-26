/**
 * `src/lib/strategy/builderVocabulary.ts` — the guarantee that the builder cannot offer
 * a rule the backtest quietly ignores.
 *
 * WHY THIS NEEDS TESTS
 * `compileRules` does not throw on a rule it cannot read. It puts the rule in `skipped`
 * and returns the rest, and the run proceeds — so a trader who assembled five
 * conditions in the visual builder gets a win rate computed from four, reported under
 * the name of five. Nothing on screen distinguishes that from a working backtest.
 *
 * The subject and value strings are the whole surface where this can go wrong.
 * `resolveOperand` matches them with regexes, so "BB(20,2) middle" resolves and
 * "Bollinger centre (20,2)" does not, and the difference is invisible until a number is
 * wrong. Both files are edited by hand and neither imports the other's strings.
 *
 * So the load-bearing test is the exhaustive one: enumerate every selection the catalog
 * can express, spell each into a condition, compile all of them, and fail if a single
 * one is skipped. It is a real guarantee rather than a sample because the catalog is
 * finite by construction — presets, not free text — which is why it is finite.
 */

import { describe, expect, test } from "bun:test";

import { compileRules, SeriesCache } from "../../../src/lib/backtest/rules.ts";
import { probeBars } from "../../../src/lib/strategy/ambiguity.ts";
import {
  BUILDER_INDICATORS,
  buildCondition,
  defaultFieldValues,
  defaultSelection,
  describeRow,
  enumerateSelections,
  findIndicator,
  INDICATOR_GROUPS,
  indicatorGroups,
  OPERATOR_LABELS,
  operatorsFor,
  parseSelection,
  readField,
  reconcileSelection,
  valuesFor,
  type BuilderSelection,
} from "../../../src/lib/strategy/builderVocabulary.ts";
import { starterStrategies } from "../../../src/lib/templates/strategies.ts";
import type { StrategyCondition } from "../../../src/lib/types/index.ts";

const cache = () => new SeriesCache(probeBars());

/** One condition, compiled alone, so a failure names the rule that caused it. */
function compileOne(condition: StrategyCondition) {
  return compileRules([condition], cache());
}

/**
 * A condition built the way the builder builds it, with `join` filled in.
 *
 * Non-null asserted because every call site names an indicator and a value the catalog has —
 * `buildCondition` returns null only when it does not, which is its own test below.
 */
function catalogCondition(selection: Omit<BuilderSelection, "join">, id: string) {
  return buildCondition({ ...selection, join: "IF" }, id)!;
}

/** How many of the probe bars a compiled rule is true on. */
function hitCount(rule: { test: (i: number) => boolean }) {
  return Array.from({ length: 600 }, (_, i) => i).filter((i) => rule.test(i)).length;
}

describe("every condition the catalog can build", () => {
  const selections = enumerateSelections();
  const conditions = selections.map((selection, index) =>
    buildCondition(selection, `builder-${index}`),
  );

  test("the enumeration is broad enough to be a guarantee", () => {
    // A floor rather than an exact count, so adding an indicator does not fail this —
    // but a catalog that collapsed to a handful of rows would stop being a check.
    expect(selections.length).toBeGreaterThan(200);
    expect(conditions.every((condition) => condition !== null)).toBe(true);
  });

  test("no selection is skipped by the backtest engine", () => {
    const shared = cache();
    const skipped: string[] = [];
    let testable = 0;

    for (const condition of conditions) {
      if (!condition) continue;
      const compiled = compileRules([condition], shared);
      testable += compiled.groups.reduce((n, group) => n + group.length, 0);
      for (const entry of compiled.skipped) skipped.push(`${entry.label} — ${entry.reason}`);
    }

    // Listed rather than counted: the message is what a maintainer who renamed a
    // spelling reads, and "3 skipped" would send them back to enumerate by hand.
    expect(skipped).toEqual([]);
    expect(testable).toBe(conditions.length);
  });

  test("each compiles into exactly one testable rule with a restated label", () => {
    for (const condition of conditions) {
      if (!condition) continue;
      const compiled = compileOne(condition);
      expect(compiled.groups).toHaveLength(1);
      expect(compiled.groups[0]).toHaveLength(1);
      // The label is the engine's own restatement, which is what the results screen
      // shows. Empty would mean a rule ran under no name at all.
      expect(compiled.groups[0]![0]!.label.length).toBeGreaterThan(0);
      expect(compiled.groups[0]![0]!.id).toBe(condition.id);
    }
  });

  test("the engine reads back the numbers that were chosen", () => {
    // Spot check rather than a sweep: the exhaustive test above proves everything
    // resolves, this proves it resolves to the *right* series. A typo that swapped the
    // Bollinger period and deviation would pass the first test and fail this one.
    const bollinger = findIndicator("bollinger")!;
    const condition = buildCondition(
      {
        indicatorId: bollinger.id,
        params: {},
        operator: "crosses_above",
        valueId: "bb-upper",
        valueParams: { period: 50, deviation: 3 },
        join: "IF",
      },
      "bb-check",
    )!;
    expect(condition.value).toBe("BB(50,3) upper");
    expect(compileOne(condition).groups[0]![0]!.label).toContain("Bollinger upper (50, 3σ)");

    // The middle band takes no deviation because it is the basis SMA and the engine
    // computes it from the period alone. The spelling is the only place that is stated,
    // so it is pinned here.
    const basis = buildCondition(
      {
        indicatorId: "bollinger",
        params: {},
        operator: "above",
        valueId: "bb-middle",
        valueParams: { period: 50 },
        join: "IF",
      },
      "basis-check",
    )!;
    expect(basis.value).toBe("BB(50) middle");
    expect(compileOne(basis).groups[0]![0]!.label).toContain("Bollinger middle (50, 2σ)");

    const macd = buildCondition(
      {
        indicatorId: "macd",
        params: { fast: 8, slow: 21, signal: 5 },
        operator: "crosses_above",
        valueId: "macd-signal",
        valueParams: {},
        join: "IF",
      },
      "macd-check",
    )!;
    // The signal line has to carry the MACD's own periods; a default-smoothed signal
    // compared against an 8/21 MACD is two different indicators on one row.
    expect(macd.subject).toBe("MACD(8,21,5)");
    expect(macd.value).toBe("MACD(8,21,5) signal");
    expect(compileOne(macd).groups[0]![0]!.label).toBe(
      "MACD(8,21,5) crosses above MACD signal(8,21,5)",
    );
  });

  test("`within` ranges and pip tolerances reach the engine as ranges, not comparisons", () => {
    const band = buildCondition(
      {
        indicatorId: "rsi",
        params: { period: 14 },
        operator: "within",
        valueId: "band",
        valueParams: { low: 40, high: 60 },
        join: "IF",
      },
      "rsi-band",
    )!;
    expect(band.value).toBe("40-60");
    expect(compileOne(band).groups[0]![0]!.label).toBe("RSI(14) between 40 and 60");

    const near = buildCondition(
      {
        indicatorId: "price",
        params: {},
        operator: "within",
        valueId: "near-ema",
        valueParams: { pips: 20, period: 200 },
        join: "IF",
      },
      "near-ema",
    )!;
    // The unit word is load-bearing: without "pips" the engine reads 20 as raw price,
    // which on a currency pair is a tolerance four orders of magnitude too wide.
    expect(near.value).toBe("20 pips of EMA(200)");
    expect(compileOne(near).groups[0]![0]!.label).toBe("Close within 20 pips of EMA(200)");
  });

  test("a rule actually fires on the probe bars", () => {
    // Resolving is not the same as being testable. A condition that resolves to NaN on
    // every bar would pass every assertion above and still never signal, so at least
    // one of the plainest rules has to come out true somewhere.
    const condition = buildCondition(
      {
        indicatorId: "price",
        params: {},
        operator: "crosses_above",
        valueId: "ema",
        valueParams: { period: 20 },
        join: "IF",
      },
      "fires",
    )!;
    const compiled = compileOne(condition);
    const rule = compiled.groups[0]![0]!;
    const hits = Array.from({ length: 600 }, (_, i) => i).filter((i) => rule.test(i));
    expect(hits.length).toBeGreaterThan(0);
  });

  test("the newer series carry their own parameters into the spelling", () => {
    // The same job as the Bollinger and MACD checks above, for the indicators added after
    // them. Each has a way to resolve and still be the wrong series: a stochastic whose %D is
    // smoothed over different periods than its %K, a DI cross between two different lookbacks,
    // a bandwidth spelled without the deviation that scales it.
    const stochastic = catalogCondition(
      {
        indicatorId: "stochastic",
        params: { period: 21, smoothing: 1, dperiod: 5 },
        operator: "crosses_above",
        valueId: "stoch-d",
        valueParams: {},
      },
      "stoch-check",
    );
    // All three numbers on both sides. The middle one is the fast/slow distinction — 1 here
    // is the unsmoothed %K — and it has to reach the engine as a number, because a spelling
    // that omitted it would be read as the slow default and tested a different line.
    expect(stochastic.subject).toBe("Stochastic(21,1,5) %K");
    expect(stochastic.value).toBe("Stochastic(21,1,5) %D");
    expect(compileOne(stochastic).groups[0]![0]!.label).toBe(
      "Stochastic %K(21,1,5) crosses above Stochastic %D(21,1,5)",
    );

    const di = catalogCondition(
      {
        indicatorId: "di-plus",
        params: { period: 28 },
        operator: "crosses_above",
        valueId: "di-minus",
        valueParams: {},
      },
      "di-check",
    );
    expect(di.subject).toBe("+DI(28)");
    expect(di.value).toBe("-DI(28)");
    expect(compileOne(di).groups[0]![0]!.label).toBe("+DI(28) crosses above -DI(28)");

    // Signed, and never reversed. "28-DI" reads to the engine as period 28 of DI with the
    // hyphen eaten as punctuation, which is indistinguishable from -DI at period 28 — so it
    // declines it, and a catalog that spelled it that way would produce a skipped rule.
    expect(compileOne({ ...di, value: "28-DI" }).skipped).toHaveLength(1);

    const vwap = catalogCondition(
      {
        indicatorId: "vwap",
        params: {},
        operator: "crosses_above",
        valueId: "session-vwap",
        valueParams: {},
      },
      "vwap-check",
    );
    expect(vwap.value).toBe("Session VWAP");
    expect(compileOne(vwap).groups[0]![0]!.label).toBe("Close crosses above Session VWAP");

    const bandwidth = catalogCondition(
      {
        indicatorId: "bb-bandwidth",
        params: { period: 50, deviation: 1.5 },
        operator: "below",
        valueId: "level",
        valueParams: { level: 0.5 },
      },
      "bandwidth-check",
    );
    // The deviation is kept, unlike the basis's "BB(50) middle": it scales the reading, so a
    // 3σ bandwidth is half again a 2σ one on the same bars and dropping it would label two
    // different series identically.
    expect(bandwidth.subject).toBe("BB(50,1.5) bandwidth");
    expect(compileOne(bandwidth).groups[0]![0]!.label).toBe(
      "Bollinger bandwidth (50, 1.5σ) below 0.5",
    );

    const percentB = catalogCondition(
      {
        indicatorId: "bb-percent-b",
        params: {},
        operator: "above",
        valueId: "level",
        valueParams: { level: 1 },
      },
      "percent-b-check",
    );
    expect(percentB.subject).toBe("BB(20,2) %B");
    expect(compileOne(percentB).groups[0]![0]!.label).toBe("Bollinger %B (20, 2σ) above 1");
  });

  test("the rules these indicators were added for fire on the probe bars", () => {
    // The one failure nothing else in this file can see. A threshold on the wrong scale
    // resolves, compiles, produces a label and is perfectly testable — it is just false on
    // every bar, so the backtest completes and reports a strategy that took no trades rather
    // than one that was mis-stated. %B is the live example: it runs from about -0.24 to 1.26
    // on these bars, so an RSI-shaped preset list offering 80 and 20 would pass every other
    // assertion here and never once be true.
    //
    // So each row is a rule its indicator exists for, built through the catalog rather than
    // written out as a string — which makes this a check on the presets and the units, not on
    // the spellings the tests above already cover.
    const rules: [string, Omit<BuilderSelection, "join">][] = [
      [
        "ADX above 25",
        {
          indicatorId: "adx",
          params: {},
          operator: "above",
          valueId: "level",
          valueParams: { level: 25 },
        },
      ],
      [
        "+DI crosses above -DI",
        {
          indicatorId: "di-plus",
          params: {},
          operator: "crosses_above",
          valueId: "di-minus",
          valueParams: {},
        },
      ],
      [
        "-DI crosses above +DI",
        {
          indicatorId: "di-minus",
          params: {},
          operator: "crosses_above",
          valueId: "di-plus",
          valueParams: {},
        },
      ],
      [
        "%K crosses above %D",
        {
          indicatorId: "stochastic",
          params: {},
          operator: "crosses_above",
          valueId: "stoch-d",
          valueParams: {},
        },
      ],
      [
        "%K below 20",
        {
          indicatorId: "stochastic",
          params: {},
          operator: "below",
          valueId: "level",
          valueParams: { level: 20 },
        },
      ],
      [
        "%K above 80",
        {
          indicatorId: "stochastic",
          params: {},
          operator: "above",
          valueId: "level",
          valueParams: { level: 80 },
        },
      ],
      [
        "Price crosses above Session VWAP",
        {
          indicatorId: "vwap",
          params: {},
          operator: "crosses_above",
          valueId: "session-vwap",
          valueParams: {},
        },
      ],
      [
        "Price below Session VWAP",
        {
          indicatorId: "vwap",
          params: {},
          operator: "below",
          valueId: "session-vwap",
          valueParams: {},
        },
      ],
      [
        "bandwidth below 2",
        {
          indicatorId: "bb-bandwidth",
          params: {},
          operator: "below",
          valueId: "level",
          valueParams: { level: 2 },
        },
      ],
      [
        "%B above 1",
        {
          indicatorId: "bb-percent-b",
          params: {},
          operator: "above",
          valueId: "level",
          valueParams: { level: 1 },
        },
      ],
      [
        "%B below 0",
        {
          indicatorId: "bb-percent-b",
          params: {},
          operator: "below",
          valueId: "level",
          valueParams: { level: 0 },
        },
      ],
    ];

    for (const [name, selection] of rules) {
      // Every number these rules need has to be one of the field's own quick picks, not just
      // a legal value in its range. That is what ties this test to the presets: swap %B's
      // list for the stochastic's 80 and 20 and this fails here, on the missing pick, rather
      // than quietly leaving a trader to type 1 by hand on a select that suggests 80.
      const indicator = findIndicator(selection.indicatorId)!;
      const value = indicator.values.find((entry) => entry.id === selection.valueId)!;
      for (const [key, number] of Object.entries(selection.valueParams)) {
        const field = value.fields.find((entry) => entry.key === key)!;
        expect([...field.presets], `${name} — ${key}`).toContain(number);
      }

      const compiled = compileOne(catalogCondition(selection, name));
      expect(compiled.skipped, name).toEqual([]);
      const rule = compiled.groups[0]![0]!;
      expect(hitCount(rule), `${name} — ${rule.label}`).toBeGreaterThan(0);
    }
  });
});

describe("catalog integrity", () => {
  test("indicator ids are unique", () => {
    const ids = BUILDER_INDICATORS.map((indicator) => indicator.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("value ids are unique within an indicator, and field keys within a value", () => {
    for (const indicator of BUILDER_INDICATORS) {
      const valueIds = indicator.values.map((value) => value.id);
      expect(new Set(valueIds).size).toBe(valueIds.length);

      const indicatorKeys = indicator.fields.map((field) => field.key);
      expect(new Set(indicatorKeys).size).toBe(indicatorKeys.length);

      for (const value of indicator.values) {
        const keys = value.fields.map((field) => field.key);
        expect(new Set(keys).size).toBe(keys.length);
      }
    }
  });

  test("every indicator the engine can read is reachable from the catalog", () => {
    // §18 names the first five by name. A refactor that dropped one would otherwise leave
    // every other test green.
    //
    // The second list is the newer half, and it exists for a different failure. Those series
    // were added to `indicators.ts` and wired into `resolveOperand` before the catalog knew
    // about them, so they resolved from free text and from the AI parser while the builder's
    // select could not offer them — reachable by typing, unreachable by picking. Nothing
    // failed; the indicators were simply invisible to the one surface most traders use. So
    // each new spelling is pinned here, on the exact token the engine's regex keys on.
    const spelled = enumerateSelections()
      .map((selection) => buildCondition(selection, "x"))
      .flatMap((condition) => (condition ? [condition.subject, condition.value] : []));
    for (const token of ["SMA(", "EMA(", "RSI(", "MACD(", "BB("]) {
      expect(spelled.some((text) => text.includes(token))).toBe(true);
    }
    for (const token of [
      "ADX(",
      "+DI(",
      "-DI(",
      "Stochastic(",
      "%K",
      "%D",
      "Session VWAP",
      "bandwidth",
      "%B",
    ]) {
      expect(
        spelled.some((text) => text.includes(token)),
        token,
      ).toBe(true);
    }
  });

  test("every indicator offers at least one operator and one value per operator", () => {
    for (const indicator of BUILDER_INDICATORS) {
      const operators = operatorsFor(indicator);
      expect(operators.length).toBeGreaterThan(0);
      for (const operator of operators) {
        expect(valuesFor(indicator, operator).length).toBeGreaterThan(0);
      }
    }
  });

  test("no field offers an empty preset list", () => {
    // An unenumerable field is a spelling the exhaustive test above never reaches, so
    // this is what keeps that test honest as the catalog grows.
    for (const indicator of BUILDER_INDICATORS) {
      const fields = [...indicator.fields, ...indicator.values.flatMap((value) => value.fields)];
      for (const field of fields) {
        expect(field.presets.length).toBeGreaterThan(0);
        expect(field.min).toBeLessThanOrEqual(field.max);
        expect(field.defaultValue).toBeGreaterThanOrEqual(field.min);
        expect(field.defaultValue).toBeLessThanOrEqual(field.max);
        // And every quick pick is inside those bounds. A preset outside them is the quietest
        // possible bug in this file: `sanitiseField` clamps it, so the select offers 80 and
        // the rule is spelled with 1.5 — a control that shows one number and sends another,
        // with nothing anywhere reporting the substitution. It is also exactly the mistake a
        // copied preset list makes, which is how %B would end up carrying RSI's 0-100 picks.
        for (const preset of field.presets) {
          expect(preset, `${indicator.id}/${field.key}`).toBeGreaterThanOrEqual(field.min);
          expect(preset, `${indicator.id}/${field.key}`).toBeLessThanOrEqual(field.max);
        }
      }
    }
  });

  test("every operator has a trader-readable label", () => {
    for (const label of Object.values(OPERATOR_LABELS)) {
      expect(label.length).toBeGreaterThan(0);
      // Underscores are the wire spelling; a select showing "crosses_above" is the
      // internal name leaking onto the screen. "breaks" and "sweeps" read the same
      // either way, which is why the check is on the underscore and not on equality.
      //
      // There is deliberately no "an underscored key must produce a multi-word label"
      // rule. That held only by coincidence, for the two crossings. `is_true` reads best
      // as the single word "shows" — "Structure shows opposing structure break" against
      // "Structure is true opposing structure break" — and one word leaks nothing. The
      // underscore is the leak; word count is not.
      expect(label).not.toContain("_");
    }
  });

  test("grouping keeps every indicator exactly once", () => {
    const grouped = indicatorGroups().flatMap((entry) => entry.indicators);
    expect(grouped).toHaveLength(BUILDER_INDICATORS.length);
    expect(new Set(indicatorGroups().map((entry) => entry.group)).size).toBe(
      indicatorGroups().length,
    );
  });
});

describe("defaults and reconciliation", () => {
  test("the default row is a valid, testable condition", () => {
    const condition = buildCondition(defaultSelection(), "default")!;
    expect(condition.join).toBe("IF");
    expect(compileOne(condition).skipped).toEqual([]);
  });

  test("every indicator's defaults compile", () => {
    for (const indicator of BUILDER_INDICATORS) {
      const condition = buildCondition(defaultSelection("AND", indicator.id), indicator.id)!;
      expect(condition.category).toBe("indicator");
      const compiled = compileRules([condition], cache());
      expect(compiled.skipped).toEqual([]);
      expect(compiled.groups[0]).toHaveLength(1);
    }
  });

  test("defaultFieldValues fills exactly the declared keys", () => {
    for (const indicator of BUILDER_INDICATORS) {
      const params = defaultFieldValues(indicator.fields);
      expect(Object.keys(params).sort()).toEqual(indicator.fields.map((f) => f.key).sort());
    }
  });

  test("switching indicator repairs an operator and value that no longer apply", () => {
    // The UI changes one select at a time, so this is the state it actually produces:
    // RSI's `within` band, still selected, on an indicator that has no band.
    const stale: BuilderSelection = {
      indicatorId: "macd",
      params: {},
      operator: "within",
      valueId: "band",
      valueParams: { low: 40, high: 60 },
      join: "AND",
    };
    const fixed = reconcileSelection(stale);
    expect(operatorsFor(findIndicator("macd")!)).toContain(fixed.operator);
    expect(fixed.operator).not.toBe("within");
    expect(fixed.valueId).not.toBe("band");
    expect(fixed.join).toBe("AND");
    expect(compileOne(buildCondition(fixed, "fixed")!).skipped).toEqual([]);
  });

  test("reconciliation drops stale numbers but keeps ones the new shape shares", () => {
    const fixed = reconcileSelection({
      indicatorId: "sma",
      params: { period: 100, deviation: 2.5 },
      operator: "crosses_above",
      valueId: "sma",
      valueParams: {},
      join: "IF",
    });
    expect(fixed.params).toEqual({ period: 100 });
    expect(buildCondition(fixed, "kept")!.subject).toBe("SMA(100)");
  });

  test("an unknown indicator falls back rather than producing a dead row", () => {
    const fixed = reconcileSelection({
      indicatorId: "does-not-exist",
      params: {},
      operator: "above",
      valueId: "nope",
      valueParams: {},
      join: "OR",
    });
    expect(findIndicator(fixed.indicatorId)).toBeDefined();
    expect(compileOne(buildCondition(fixed, "fallback")!).skipped).toEqual([]);
  });

  test("buildCondition returns null for a selection nothing backs", () => {
    // Null rather than a guessed row: the caller renders the condition read-only, which
    // is honest about not knowing, where a guess would rewrite the trader's rule.
    expect(buildCondition({ ...defaultSelection(), indicatorId: "ghost" }, "x")).toBeNull();
    expect(buildCondition({ ...defaultSelection(), valueId: "ghost" }, "x")).toBeNull();
  });
});

describe("numbers that were never offered", () => {
  // The exhaustive test enumerates presets, so on its own it only proves the catalog is
  // safe when used as intended. These cover the rest of the input space, which is what a
  // free-typed field, a stored strategy and the AI parser can all deliver.

  test("a fractional period would be skipped by the engine, and cannot be produced", () => {
    // First half of the point: this really is a silent failure and not a hypothetical.
    const handWritten: StrategyCondition = {
      id: "frac",
      category: "indicator",
      subject: "Price",
      operator: "crosses_above",
      value: "EMA(20.5)",
      join: "IF",
    };
    expect(compileOne(handWritten).skipped).toHaveLength(1);

    // Second half: the same number routed through the catalog comes out whole.
    const built = buildCondition(
      {
        indicatorId: "price",
        params: {},
        operator: "crosses_above",
        valueId: "ema",
        valueParams: { period: 20.5 },
        join: "IF",
      },
      "frac-built",
    )!;
    expect(built.value).toBe("EMA(21)");
    expect(compileOne(built).skipped).toEqual([]);
  });

  test("out-of-range and non-finite numbers are pulled back to the declared bounds", () => {
    const wild = buildCondition(
      {
        indicatorId: "price",
        params: {},
        operator: "within",
        valueId: "near-ema",
        valueParams: { pips: 9000, period: Number.NaN },
        join: "IF",
      },
      "wild",
    )!;
    // 500 is the pips field's max and 200 the period field's default, so neither the
    // absurd tolerance nor the missing period reaches the engine.
    expect(wild.value).toBe("500 pips of EMA(200)");
    expect(compileOne(wild).skipped).toEqual([]);
  });

  test("every field's own bounds hold for every indicator, by construction", () => {
    // Rather than enumerate hostile values per field, push the same three past every
    // field the catalog has and assert the result is inside the bounds it advertises.
    for (const indicator of BUILDER_INDICATORS) {
      const fields = [...indicator.fields, ...indicator.values.flatMap((value) => value.fields)];
      for (const field of fields) {
        for (const hostile of [Number.NaN, -1e6, 1e6, field.max + 0.5]) {
          const value = readField({ [field.key]: hostile }, field);
          expect(Number.isFinite(value)).toBe(true);
          expect(value).toBeGreaterThanOrEqual(field.min);
          expect(value).toBeLessThanOrEqual(field.max);
          if (field.integer) expect(Number.isInteger(value)).toBe(true);
        }
      }
    }
  });
});

describe("level operators, and the one still withheld", () => {
  // Recorded here rather than left as an unexplained absence. `is_true` is the only one
  // left, and the test states what the engine actually does with it — so when that gap
  // closes, the test fails and points at the catalog entry to add.
  //
  // `breaks` and `sweeps` used to be listed here too. They are offered now, so what these
  // tests guard has inverted: not that the catalog withholds them, but that it only ever
  // hands them a right-hand side with a side to read. The unsided spellings below are the
  // ones a trader could reach if that restriction were ever dropped, and they are checked
  // against what the engine does with them so the reason stays legible.

  const offered = new Set(BUILDER_INDICATORS.flatMap((indicator) => operatorsFor(indicator)));

  /** Every value in the catalog that offers `operator`, paired with its indicator. */
  const valuesOffering = (operator: "breaks" | "sweeps") =>
    BUILDER_INDICATORS.flatMap((indicator) =>
      indicator.values
        .filter((value) => value.operators.includes(operator))
        .map((value) => ({ indicator, value })),
    );

  test("`is_true` is offered by nothing, because no indicator can satisfy it", () => {
    expect(offered.has("is_true")).toBe(false);
    // It resolves candle shapes only, so any indicator subject is skipped — an "RSI is
    // true" row would have looked reasonable in a select and silently never run.
    for (const subject of ["RSI(14)", "Price", "MACD(12,26,9)"]) {
      const compiled = compileOne({
        id: "t",
        category: "indicator",
        subject,
        operator: "is_true",
        value: "70",
        join: "IF",
      });
      expect(compiled.skipped).toHaveLength(1);
    }
  });

  test("`sweeps` is offered, and only ever on a level", () => {
    expect(offered.has("sweeps")).toBe(true);

    // The whole safety argument in one assertion. `sweeps` needs a right-hand side that
    // carries a side, the "level" shape is what records that, and operators are declared
    // per value — so this is the invariant that keeps an unsided sweep out of the builder
    // without any downstream branch having to check for one.
    const sources = valuesOffering("sweeps");
    expect(sources.length).toBeGreaterThan(0);
    for (const { indicator, value } of sources) {
      expect(value.shape).toBe("level");
      // And on the price side, because the engine's sweep reads the bar's own high and low
      // and ignores the left operand entirely. Offering it on an RSI subject would compile
      // and then answer a question nobody asked.
      expect(indicator.spell(defaultFieldValues(indicator.fields))).toBe("Price");
    }

    const compiled = (value: string) =>
      compileOne({
        id: "s",
        category: "indicator",
        subject: "Price",
        operator: "sweeps",
        value,
        join: "IF",
      });

    // The engine takes the side from the operand that produced the series, so the two
    // bands are opposite votes rather than the same one. A swept high traps buyers and
    // resolves down; a swept low resolves up.
    expect(compiled("BB(20,2) upper").groups[0]![0]!.bias).toBe(-1);
    expect(compiled("BB(20,2) lower").groups[0]![0]!.bias).toBe(1);
    expect(compiled("Previous day high").groups[0]![0]!.bias).toBe(-1);
    expect(compiled("20-bar low").groups[0]![0]!.bias).toBe(1);

    // What the restriction above buys. A number, a moving average and the Bollinger basis
    // have no side, and the engine declines them rather than guessing — correct, but a
    // skipped condition means the backtest silently runs without the rule. So none of
    // these is reachable from the catalog, and this is the failure it avoids.
    const unsided = ["70", "EMA(20)", "BB(20,2) middle"];
    for (const value of unsided) {
      const result = compiled(value);
      expect(result.groups).toEqual([]);
      expect(result.skipped[0]!.reason).toContain("not a level with a side");
    }
    const spellings = new Set(
      sources.map(({ indicator, value }) =>
        value.spell(defaultFieldValues(value.fields), defaultFieldValues(indicator.fields)),
      ),
    );
    for (const value of unsided) expect(spellings.has(value)).toBe(false);
  });

  test("`breaks` is offered on the same values, for the direction it gains there", () => {
    expect(offered.has("breaks")).toBe(true);
    expect(valuesOffering("breaks").map(({ value }) => value.id)).toEqual(
      valuesOffering("sweeps").map(({ value }) => value.id),
    );

    const bias = (value: string, operator: "breaks" | "crosses_above" = "breaks") =>
      compileOne({
        id: "b",
        category: "indicator",
        subject: "Price",
        operator,
        value,
        join: "IF",
      }).groups[0]![0]!.bias;

    // Symmetric, and in the direction each level implies: up through a high, down through
    // a low.
    expect(bias("BB(20,2) upper")).toBe(1);
    expect(bias("BB(20,2) lower")).toBe(-1);
    expect(bias("Previous day high")).toBe(1);
    expect(bias("20-bar low")).toBe(-1);

    // Why the crossings are offered alongside it rather than treated as duplicates. Both
    // fire on the same tick, but a crossing takes its direction from the operator word and
    // `breaks` takes it from the level, so on a *low* they are opposite votes. Agreeing on
    // a high is what makes them look interchangeable; this is the case that proves they are
    // not, and the reason `LEVEL_OPERATORS` keeps both.
    expect(bias("Previous day low", "crosses_above")).toBe(1);
    expect(bias("Previous day low")).toBe(-1);

    // On something with no side a break is still a meaningful cross, so the engine runs it
    // — it just casts no directional vote, which makes it a weaker `crosses_above`. That is
    // why the catalog restricts it to levels anyway: not to avoid a skip, but because the
    // unsided form is a worse spelling of a rule already offered.
    expect(bias("70")).toBe(0);
    expect(bias("EMA(20)")).toBe(0);
  });

  test("withheld operators still have labels, for rows the AI produced", () => {
    // `is_true` is the only one the builder cannot create, but LogicTree and the read-only
    // row still have to name it, so the label map covers the whole union rather than only
    // what is offered.
    for (const operator of ["is_true", "sweeps", "breaks"] as const) {
      expect(OPERATOR_LABELS[operator].length).toBeGreaterThan(0);
    }
  });
});

describe("the rendering contract", () => {
  test("a row model arrives complete for every selection the catalog can make", () => {
    for (const [index, selection] of enumerateSelections().entries()) {
      const row = describeRow(selection, `row-${index}`);
      expect(row.indicatorOptions.length).toBeGreaterThan(0);
      expect(row.operatorOptions.length).toBeGreaterThan(0);
      expect(row.valueOptions.length).toBeGreaterThan(0);
      // Every control the component draws is present with a number already in it, so
      // there is nothing left for it to infer.
      expect(row.subjectFields).toHaveLength(row.indicator.fields.length);
      expect(row.valueFields).toHaveLength(row.value.fields.length);
      expect(row.hint.length).toBeGreaterThan(0);
      expect(row.valueHint.length).toBeGreaterThan(0);
      // The currently selected value must be among the offered ones, or the select would
      // render with nothing chosen.
      expect(row.valueOptions.map((value) => value.id)).toContain(row.value.id);
      expect(row.condition.id).toBe(`row-${index}`);
    }
  });

  test("a row model repairs the half-changed selection the UI actually produces", () => {
    // What one click on the indicator select leaves behind: RSI's band, on MACD.
    const row = describeRow(
      {
        indicatorId: "macd",
        params: {},
        operator: "within",
        valueId: "band",
        valueParams: { low: 40, high: 60 },
        join: "AND",
      },
      "repaired",
    );
    expect(row.indicator.id).toBe("macd");
    expect(row.operatorOptions.map((entry) => entry.operator)).toContain(row.operator);
    expect(row.condition.join).toBe("AND");
    expect(compileOne(row.condition).skipped).toEqual([]);
  });

  test("the option groups are one shared frozen value, not a fresh array per call", () => {
    // A new array each render is a new identity for every memo downstream, and a frozen
    // one cannot be mutated by a consumer that sorts it in place.
    expect(indicatorGroups()).toBe(INDICATOR_GROUPS);
    expect(Object.isFrozen(INDICATOR_GROUPS)).toBe(true);
  });

  test("no indicator needs to be special-cased by name to render it", () => {
    // The design smell this contract exists to prevent: a component branching on an id.
    // If a subject's controls cannot be drawn from `fields` + `presets` + `free` alone,
    // that is missing information here, not a missing branch there.
    for (const indicator of BUILDER_INDICATORS) {
      const row = describeRow(defaultSelection("IF", indicator.id), "smell");
      for (const { field, value } of [...row.subjectFields, ...row.valueFields]) {
        expect(field.label.length).toBeGreaterThan(0);
        expect(field.presets.length).toBeGreaterThan(0);
        expect(typeof field.free).toBe("boolean");
        expect(value).toBeGreaterThanOrEqual(field.min);
      }
    }
  });
});

describe("reading a condition back into the builder", () => {
  test("every catalog condition round-trips to a selection that rebuilds it", () => {
    for (const [index, selection] of enumerateSelections().entries()) {
      const condition = buildCondition(selection, `rt-${index}`)!;
      const parsed = parseSelection(condition);
      expect(parsed).not.toBeNull();
      const rebuilt = buildCondition(parsed!, `rt-${index}`)!;
      expect(rebuilt.subject).toBe(condition.subject);
      expect(rebuilt.value).toBe(condition.value);
      expect(rebuilt.operator).toBe(condition.operator);
    }
  });

  test("the shipped templates' level rows are editable, not read-only", () => {
    // The point of offering the level operators at all. Three starter strategies already
    // ship rules spelled "Price sweeps Previous day high" and "Price breaks 20-bar high";
    // before the catalog could name a level, `parseSelection` returned null for them and
    // the builder showed those rows greyed out — a template a trader could run but not
    // adjust. This asserts the spellings still agree, because the catalog and the templates
    // hold them independently and a rename on either side re-breaks it silently.
    //
    // Selected by value rather than by operator, deliberately. Filtering to `sweeps` and
    // `breaks` was the first version of this test and it missed the row that mattered: the
    // London template's exit is `Price crosses above Previous day high`, which names a
    // level the catalog now knows and so has to be editable too. Anything whose value the
    // catalog can spell is in scope; the operator it was written with is not the test's
    // business.
    const spellable = new Set(
      BUILDER_INDICATORS.flatMap((indicator) =>
        indicator.values.map((value) =>
          value.spell(defaultFieldValues(value.fields), defaultFieldValues(indicator.fields)),
        ),
      ),
    );
    const levelRows = starterStrategies.flatMap((template) =>
      [...template.entryConditions, ...template.exitConditions].filter(
        (condition) => condition.subject === "Price" && spellable.has(condition.value),
      ),
    );
    // Note this only reaches values spelled at their default numbers — a template written
    // against "BB(50,3) upper" would fall out of the filter rather than fail. Widening it
    // means enumerating every preset combination, which the exhaustive test above already
    // does from the catalog side; this one exists to catch the templates drifting.
    expect(levelRows.length).toBeGreaterThan(3);
    expect(levelRows.map((row) => row.operator)).toContain("sweeps");
    expect(levelRows.map((row) => row.operator)).toContain("crosses_above");

    for (const condition of levelRows) {
      const parsed = parseSelection(condition);
      expect(
        parsed,
        `${condition.subject} ${condition.operator} ${condition.value}`,
      ).not.toBeNull();
      const rebuilt = buildCondition(parsed!, condition.id)!;
      expect(rebuilt.subject).toBe(condition.subject);
      expect(rebuilt.operator).toBe(condition.operator);
      expect(rebuilt.value).toBe(condition.value);
      expect(compileOne(condition).skipped).toEqual([]);
    }

    // The sided read is what makes the two level operators mean what the templates' notes
    // say they mean, so those rows specifically must cast a directional vote.
    for (const condition of levelRows) {
      if (condition.operator !== "sweeps" && condition.operator !== "breaks") continue;
      expect(
        compileOne(condition).groups[0]![0]!.bias,
        `${condition.operator} ${condition.value}`,
      ).not.toBe(0);
    }
  });

  test("a round trip rewrites the category, and that is inert", () => {
    // `parseSelection` reconstructs the category from the catalog entry rather than
    // preserving the stored one, so the London template's "liquidity" row comes back as
    // "indicator". Recorded rather than fixed: `compileCondition` diverts on `instrument`,
    // `session`, `structure`, `confirmation` and `is_true` only, so neither value changes
    // how the rule compiles. If a future category ever becomes load-bearing, this test is
    // where the assumption is written down.
    const liquidity = starterStrategies
      .flatMap((template) => template.entryConditions)
      .find((condition) => condition.category === "liquidity" && condition.operator === "sweeps");
    expect(liquidity).toBeDefined();
    const rebuilt = buildCondition(parseSelection(liquidity!)!, liquidity!.id)!;
    expect(rebuilt.category).toBe("indicator");
    expect(compileOne(rebuilt).groups[0]![0]!.bias).toBe(
      compileOne(liquidity!).groups[0]![0]!.bias,
    );
  });

  test("the join survives the round trip", () => {
    const condition = buildCondition(defaultSelection("OR"), "join")!;
    expect(parseSelection(condition)?.join).toBe("OR");
  });

  test("wording the catalog does not use returns null", () => {
    // The AI parser's output, and the reason `parseSelection` is nullable at all:
    // "20 EMA" resolves in the engine but is not a spelling this builder emits.
    const foreign: StrategyCondition = {
      id: "ai",
      category: "indicator",
      subject: "20 EMA",
      operator: "crosses_above",
      value: "50 EMA",
      join: "IF",
    };
    expect(parseSelection(foreign)).toBeNull();
    // It still compiles — untouchable in the builder is not the same as untestable.
    expect(compileOne(foreign).skipped).toEqual([]);
  });

  test("case and spacing differences still match", () => {
    const condition = buildCondition(defaultSelection(), "case")!;
    expect(
      parseSelection({
        ...condition,
        subject: condition.subject.toUpperCase(),
        value: `  ${condition.value.toLowerCase()}  `,
      }),
    ).not.toBeNull();
  });
});
