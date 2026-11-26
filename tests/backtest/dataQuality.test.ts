/**
 * The data-quality gate — spec §13/§41, "do not silently fix bad historical data".
 *
 * WHY THIS FILE EXISTS
 * `inspectCandles` is the only thing standing between a malformed price feed and a confident
 * number on a trader's screen, and the property that matters about it is not "it finds faults"
 * but "it finds faults and changes nothing". Those are different assertions and both are here:
 * every fatal case checks that the candle array is byte-identical afterwards, because the
 * tempting bug in a function like this is a helpful in-place sort.
 *
 * The tests are organised by what a reader would want to know:
 *   1. A sound series is silent. Without this, every other test could pass on a gate that
 *      fires on everything.
 *   2. Each fatal fault is caught, names the offending bar, and repairs nothing.
 *   3. Normal market data — weekends, quiet bars, a forex feed with no volume — is not
 *      mistaken for a fault, because a gate that cries wolf gets ignored.
 *   4. The engine actually refuses the run, and the advisory notes reach `diagnostics.notes`
 *      ahead of the strategy notes.
 */

import { describe, expect, test } from "bun:test";
import {
  describeFatalFindings,
  inspectCandles,
  type DataQualityKind,
} from "../../src/lib/backtest/dataQuality.ts";
import { BacktestError, runBacktest } from "../../src/lib/backtest/engine.ts";
import {
  CLOSE,
  HIGH,
  LOW,
  OPEN,
  OPEN_TIME,
  VOLUME,
  type Candle,
} from "../../src/lib/marketData/types.ts";
import {
  BASE,
  TRIGGER,
  WARMUP,
  crossBar,
  crossUp,
  flat,
  longStrategy,
  padTo,
  riskRules,
  runInput,
  toCandles,
} from "./fixtures.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** 2024-01-01 00:00 UTC. A Monday, which is what makes the weekend arithmetic below land. */
const MONDAY = Date.UTC(2024, 0, 1);

const SATURDAY = 6;
const SUNDAY = 0;

/**
 * Hourly bars over `days` calendar days with Saturday and Sunday absent — the shape a real
 * forex feed arrives in.
 *
 * Built rather than borrowed from `fixtures.ts` because the shared helpers produce a
 * contiguous series on purpose, and the whole question here is what happens to a series with
 * holes in it. Prices step by a hundredth so no two bars are identical and the stale-bar
 * check stays out of the way of the gap tests.
 */
function forexHours(days: number, volume = 1_000): Candle[] {
  const out: Candle[] = [];
  for (let day = 0; day < days; day += 1) {
    const dayStart = MONDAY + day * DAY_MS;
    const weekday = new Date(dayStart).getUTCDay();
    if (weekday === SATURDAY || weekday === SUNDAY) continue;
    for (let hour = 0; hour < 24; hour += 1) {
      const open = 100 + out.length * 0.01;
      out.push([dayStart + hour * HOUR_MS, open, open + 0.05, open - 0.05, open + 0.02, volume]);
    }
  }
  return out;
}

const kinds = (findings: { kind: DataQualityKind }[]) => findings.map((finding) => finding.kind);

/**
 * Runs `inspect` and asserts the series came back exactly as it went in.
 *
 * The §13 property, checked on every fatal case rather than once: the gate reports and
 * refuses, it does not sort, de-duplicate, drop or clamp. A single `candles.sort()` added for
 * convenience would turn the unsorted test green while breaking the product's promise that
 * the numbers on the screen came from the data the trader can go and look at.
 */
function inspectWithoutMutating(candles: Candle[]) {
  const before = JSON.stringify(candles);
  const report = inspectCandles(candles);
  expect(JSON.stringify(candles)).toBe(before);
  return report;
}

/** A copy with one bar replaced, so a test never edits a fixture another test reads. */
function withBar(candles: Candle[], index: number, replacement: Candle): Candle[] {
  const copy = candles.map((candle) => [...candle] as Candle);
  copy[index] = replacement;
  return copy;
}

describe("a sound series is silent", () => {
  test("contiguous weekday hours with volume produce no findings at all", () => {
    // The premise of every other test in this file. A gate that reported something here
    // would make the rest of these assertions meaningless.
    const report = inspectWithoutMutating(forexHours(5));
    expect(report.fatal).toEqual([]);
    expect(report.advisory).toEqual([]);
  });

  test("and so does the series the rest of the engine suite is built on", () => {
    // Guards against this gate breaking the existing 1,100-test suite by rejecting its
    // fixtures. `flat` carries a wick, so its bars are quiet but not stale.
    const report = inspectWithoutMutating(
      toCandles(padTo([...flat(BASE, WARMUP), crossBar()], 80, BASE)),
    );
    expect(report.fatal).toEqual([]);
    expect(kinds(report.advisory)).toEqual([]);
  });
});

describe("bars that make the arithmetic meaningless are fatal", () => {
  const sound = forexHours(5);

  test("a high below the low is impossible and is refused, not corrected", () => {
    const broken = withBar(sound, 30, [sound[30]![OPEN_TIME], 100, 99, 101, 100.5, 1_000]);
    const report = inspectWithoutMutating(broken);
    expect(kinds(report.fatal)).toEqual(["invalid-ohlc"]);
    expect(report.fatal[0]?.firstIndex).toBe(30);
    expect(report.fatal[0]?.count).toBe(1);
  });

  test("a high below the close is caught too, which is the case that fakes a fill", () => {
    // The subtle one. A high of 100 with a close of 105 means the bar closed above its own
    // high, so a 2R target sitting at 103 would be recorded as hit at a price never traded.
    const broken = withBar(sound, 30, [sound[30]![OPEN_TIME], 100, 100, 99, 105, 1_000]);
    expect(kinds(inspectWithoutMutating(broken).fatal)).toEqual(["invalid-ohlc"]);
  });

  test("a low above the open is caught, the mirror of the same fault", () => {
    const broken = withBar(sound, 30, [sound[30]![OPEN_TIME], 95, 101, 99, 100, 1_000]);
    expect(kinds(inspectWithoutMutating(broken).fatal)).toEqual(["invalid-ohlc"]);
  });

  test("a bar whose high equals its close is fine, because that is an ordinary close-on-high", () => {
    // The boundary. Strict comparison rather than a tolerance is deliberate: provider prices
    // are exact decimals, and a bar closing exactly on its high happens every day.
    const closeOnHigh = withBar(sound, 30, [sound[30]![OPEN_TIME], 99, 101, 98.9, 101, 1_000]);
    expect(inspectWithoutMutating(closeOnHigh).fatal).toEqual([]);
  });

  test("a price of zero is refused, because position size divides by a price distance", () => {
    const broken = withBar(sound, 12, [sound[12]![OPEN_TIME], 0, 0, 0, 0, 1_000]);
    const report = inspectWithoutMutating(broken);
    expect(kinds(report.fatal)).toEqual(["non-positive-price"]);
    expect(report.fatal[0]?.firstIndex).toBe(12);
  });

  test("a NaN price is refused, and reports itself once rather than four times", () => {
    // A NaN bar would otherwise trip the OHLC, non-positive and ordering checks as well,
    // burying the actual fault under three consequences of it. NaN comparisons are false,
    // so without the early exit the report would be both noisy and wrong.
    const broken = withBar(sound, 7, [sound[7]![OPEN_TIME], 100, Number.NaN, 99, 100, 1_000]);
    const report = inspectWithoutMutating(broken);
    expect(kinds(report.fatal)).toEqual(["non-finite-value"]);
    expect(report.fatal[0]?.firstIndex).toBe(7);
  });

  test("an Infinity price is treated the same way as NaN", () => {
    const broken = withBar(sound, 7, [
      sound[7]![OPEN_TIME],
      100,
      Number.POSITIVE_INFINITY,
      99,
      100,
      1_000,
    ]);
    expect(kinds(inspectWithoutMutating(broken).fatal)).toEqual(["non-finite-value"]);
  });

  test("bars out of chronological order are refused rather than sorted", () => {
    const broken = sound.map((candle) => [...candle] as Candle);
    const a = broken[40]!;
    const b = broken[41]!;
    [a[OPEN_TIME], b[OPEN_TIME]] = [b[OPEN_TIME], a[OPEN_TIME]];
    const report = inspectWithoutMutating(broken);
    expect(kinds(report.fatal)).toEqual(["unsorted"]);
    // Bar 41 is the one dated before its predecessor once the two are swapped.
    expect(report.fatal[0]?.firstIndex).toBe(41);
  });

  test("a repeated timestamp is refused rather than de-duplicated", () => {
    const broken = sound.map((candle) => [...candle] as Candle);
    broken[41]![OPEN_TIME] = broken[40]![OPEN_TIME];
    const report = inspectWithoutMutating(broken);
    expect(kinds(report.fatal)).toEqual(["duplicate-timestamp"]);
    expect(report.fatal[0]?.firstIndex).toBe(41);
    expect(report.fatal[0]?.count).toBe(1);
  });

  test("every fault names the bar and its time, because 'bad data' is not actionable", () => {
    const broken = withBar(sound, 30, [sound[30]![OPEN_TIME], 100, 99, 101, 100.5, 1_000]);
    const finding = inspectCandles(broken).fatal[0];
    // Bar numbers are one-based on screen; index 30 is bar 31.
    expect(finding?.message).toContain("Bar 31");
    expect(finding?.firstTime).toBe("2024-01-02 06:00 UTC");
    expect(finding?.message).toContain("2024-01-02 06:00 UTC");
  });

  test("several faults are all reported, in the order they appear in the series", () => {
    // A trader who fixes the first and re-runs into the second was told half of what was
    // known. The ordering is what makes the first sentence point at the first bad bar.
    let broken = withBar(sound, 50, [sound[50]![OPEN_TIME], 100, 99, 101, 100.5, 1_000]);
    broken = withBar(broken, 20, [sound[20]![OPEN_TIME], -1, -1, -1, -1, 1_000]);
    expect(kinds(inspectWithoutMutating(broken).fatal)).toEqual([
      "non-positive-price",
      "invalid-ohlc",
    ]);
  });

  test("gaps are not reported alongside a fatal fault", () => {
    // On an unsorted series every interval is an artefact of the ordering fault, so a gap
    // finding would send the trader looking at the wrong bar.
    const broken = sound.map((candle) => [...candle] as Candle);
    broken[41]![OPEN_TIME] = broken[10]![OPEN_TIME];
    const report = inspectWithoutMutating(broken);
    expect(report.fatal.length).toBeGreaterThan(0);
    expect(report.advisory).toEqual([]);
  });
});

describe("normal market data is not mistaken for a fault", () => {
  test("a weekend is a gap and is not reported as one", () => {
    // The check this gate would be useless without. A forex series has a 49-hour hole every
    // Friday night, and a gate that flagged it would be dismissed by the second run.
    const twoWeeks = forexHours(12);
    const report = inspectWithoutMutating(twoWeeks);
    expect(report.fatal).toEqual([]);
    expect(kinds(report.advisory)).toEqual([]);
  });

  test("the fixture really does contain a weekend, or the test above proves nothing", () => {
    // Non-vacuity: if `forexHours` produced a contiguous series there would be no gap to
    // classify and the assertion above would pass for the wrong reason.
    const twoWeeks = forexHours(12);
    const deltas = twoWeeks.slice(1).map((c, i) => c[OPEN_TIME] - twoWeeks[i]![OPEN_TIME]);
    expect(deltas.filter((d) => d > 2 * HOUR_MS)).toHaveLength(1);
  });

  test("a midweek hole is reported, with the bar that follows it", () => {
    const week = forexHours(5);
    // Wednesday is day index 2, so its 10:00 through 13:00 bars are 58 through 61.
    const holed = [...week.slice(0, 58), ...week.slice(62)];
    const report = inspectWithoutMutating(holed);
    expect(report.fatal).toEqual([]);
    expect(kinds(report.advisory)).toEqual(["gap"]);
    expect(report.advisory[0]?.count).toBe(1);
    expect(report.advisory[0]?.firstIndex).toBe(58);
    expect(report.advisory[0]?.message).toContain("5.0 hours");
  });

  test("a weekend hole and a midweek hole in one series report only the midweek one", () => {
    // The two paths meeting. The weekend is counted and then set aside, and the note says
    // so rather than pretending the series was clean.
    const twoWeeks = forexHours(12);
    const holed = [...twoWeeks.slice(0, 58), ...twoWeeks.slice(62)];
    const report = inspectWithoutMutating(holed);
    expect(kinds(report.advisory)).toEqual(["gap"]);
    expect(report.advisory[0]?.count).toBe(1);
    expect(report.advisory[0]?.message).toContain("1 gaps are weekends");
  });

  test("a single missing bar counts as a gap, which is why the multiple is 1.5 and not 2", () => {
    // One missing hour is exactly a 2x interval, and it is the case worth catching: a rule
    // reading "the previous bar" silently reads the bar before that instead.
    const week = forexHours(5);
    const holed = [...week.slice(0, 58), ...week.slice(59)];
    expect(kinds(inspectWithoutMutating(holed).advisory)).toEqual(["gap"]);
  });

  test("the interval is taken from the mode, so a series starting on a Friday is still hourly", () => {
    // The mean gap of a weekday-only hourly series is about 1.4 hours, and against that a
    // real three-hour hole would not register. Starting on a Friday also makes the first
    // interval a weekend, which is why the first gap cannot be used either.
    const friday = MONDAY + 4 * DAY_MS;
    const fromFriday = forexHours(12).filter((candle) => candle[OPEN_TIME] >= friday);
    const holed = [...fromFriday.slice(0, 30), ...fromFriday.slice(33)];
    const report = inspectWithoutMutating(holed);
    expect(kinds(report.advisory)).toEqual(["gap"]);
    // Three bars removed leaves a four-interval hole, which is what gets measured.
    expect(report.advisory[0]?.message).toContain("4.0 hours");
  });

  test("a handful of quiet bars is ordinary and gets no note", () => {
    const week = forexHours(5);
    const quiet = week.map((candle, i) =>
      i >= 10 && i < 13 ? ([candle[OPEN_TIME], 100, 100, 100, 100, 1_000] as Candle) : candle,
    );
    // Three flat bars in 120 is below both the 5% share and the absolute floor.
    expect(kinds(inspectWithoutMutating(quiet).advisory)).toEqual([]);
  });

  test("a run of carried-forward bars gets a note naming the ATR consequence", () => {
    // The reason this is worth a note at all: flat bars read as zero volatility, ATR falls,
    // and position size is risk divided by an ATR-derived stop distance — so a quiet-looking
    // data fault raises every position the run took.
    const week = forexHours(5);
    const stale = week.map((candle, i) =>
      i >= 10 && i < 40 ? ([candle[OPEN_TIME], 100, 100, 100, 100, 1_000] as Candle) : candle,
    );
    const report = inspectWithoutMutating(stale);
    expect(kinds(report.advisory)).toEqual(["stale-bars"]);
    expect(report.advisory[0]?.count).toBe(30);
    expect(report.advisory[0]?.firstIndex).toBe(10);
    expect(report.advisory[0]?.message).toContain("25.0%");
    expect(report.advisory[0]?.message).toContain("ATR");
  });

  test("a feed with no volume gets a note rather than a refusal", () => {
    // Spot forex and gold have no central exchange to report volume, and `yahoo.ts` fills
    // the field with 0. That is not corrupt data; it is a rule about volume being untestable.
    const report = inspectWithoutMutating(forexHours(5, 0));
    expect(report.fatal).toEqual([]);
    expect(kinds(report.advisory)).toEqual(["no-volume"]);
  });

  test("volume on even one bar is enough to stay quiet", () => {
    // The boundary: a crypto series with one zero-volume bar is not a volume-less feed.
    const week = forexHours(5, 0);
    week[63]![VOLUME] = 5;
    expect(kinds(inspectWithoutMutating(week).advisory)).toEqual([]);
  });

  test("an empty series produces nothing rather than throwing", () => {
    // The engine rejects a short series before it gets here, but the gate is exported and
    // a zero-length array must not divide by its own length.
    expect(inspectCandles([])).toEqual({
      fatal: [],
      advisory: [],
      stats: {
        intervalMs: 0,
        expectedClosureGaps: 0,
        unexplainedGaps: 0,
        flatBars: 0,
        volumeReported: false,
      },
    });
  });
});

describe("the message handed to the trader", () => {
  test("one fault is reported in its own words, unwrapped", () => {
    const finding = {
      kind: "unsorted" as const,
      message: "Bar 41 is dated before the bar in front of it.",
      count: 1,
      firstIndex: 40,
      firstTime: "2024-01-02 16:00 UTC",
    };
    expect(describeFatalFindings([finding])).toBe(finding.message);
  });

  test("several faults are numbered under a sentence saying nothing was run", () => {
    const finding = (message: string) => ({
      kind: "unsorted" as const,
      message,
      count: 1,
      firstIndex: 0,
      firstTime: "2024-01-01 00:00 UTC",
    });
    const text = describeFatalFindings([finding("First fault."), finding("Second fault.")]);
    expect(text).toContain("2 faults");
    expect(text).toContain("nothing was run");
    expect(text).toContain("1. First fault.");
    expect(text).toContain("2. Second fault.");
  });

  test("an empty list does not produce the sentence 'has 0 faults'", () => {
    // Not reachable from the engine, which checks first. Asserted because the natural
    // implementation of the branch above produces exactly that sentence.
    expect(describeFatalFindings([])).not.toContain("0 faults");
  });
});

describe("the engine refuses a run rather than reporting one", () => {
  /**
   * A series the engine is known to handle, taken from the shared fixtures so a failure here
   * is about the gate and not about the strategy. `maxConcurrentPositions` is 3 so the run
   * produces a strategy note, which is what makes the ordering assertion below mean something.
   */
  const runnable = () =>
    runInput(
      longStrategy([crossUp()], riskRules({ maxConcurrentPositions: 3 })),
      toCandles(
        padTo(
          [...flat(BASE, WARMUP), crossBar(), ...flat(TRIGGER + 1, 4), ...flat(BASE, 4)],
          80,
          BASE,
        ),
      ),
    );

  test("the fixture runs and reports a strategy note, or the tests below prove nothing", () => {
    const result = runBacktest(runnable());
    expect(result.diagnostics.notes.length).toBeGreaterThan(0);
    expect(result.diagnostics.notes.join(" ")).toContain("positions at once");
  });

  test("a duplicated bar throws a BacktestError naming the bar", () => {
    const input = runnable();
    const candles = input.candles.map((candle) => [...candle] as Candle);
    candles[60]![OPEN_TIME] = candles[59]![OPEN_TIME];
    expect(() => runBacktest({ ...input, candles })).toThrow(BacktestError);
    expect(() => runBacktest({ ...input, candles })).toThrow(/bar 61/);
  });

  test("and the refused candles are left exactly as the provider sent them", () => {
    // The §13 promise at the engine boundary: a refused run does not leave behind a
    // quietly-corrected series that a retry would then succeed on.
    const input = runnable();
    const candles = input.candles.map((candle) => [...candle] as Candle);
    candles[60]![OPEN_TIME] = candles[59]![OPEN_TIME];
    const before = JSON.stringify(candles);
    expect(() => runBacktest({ ...input, candles })).toThrow(BacktestError);
    expect(JSON.stringify(candles)).toBe(before);
  });

  test("an impossible bar throws rather than being clamped into shape", () => {
    const input = runnable();
    const candles = input.candles.map((candle) => [...candle] as Candle);
    const bar = candles[60]!;
    bar[HIGH] = bar[LOW] - 1;
    expect(() => runBacktest({ ...input, candles })).toThrow(/impossible/);
  });

  test("too few bars still wins over a data fault, because it is the more useful message", () => {
    // Ordering inside `runBacktest`. A 12-bar series is usually both short and malformed,
    // and "try a longer date range" is the sentence that gets the trader to a working run.
    const input = runnable();
    const candles = input.candles.slice(0, 12).map((candle) => [...candle] as Candle);
    candles[5]![OPEN_TIME] = candles[4]![OPEN_TIME];
    expect(() => runBacktest({ ...input, candles })).toThrow(/too few/);
  });

  test("advisory findings reach diagnostics.notes ahead of the strategy notes", () => {
    // Data caveats lead because they change how everything below them reads. A note about
    // an untestable rule means edit the strategy; a note about carried-forward bars means
    // the whole result is soft, and a trader who reads that second has already formed a view.
    const input = runnable();
    const candles = input.candles.map((candle, i) =>
      i >= 5 && i < 20 ? ([candle[OPEN_TIME], BASE, BASE, BASE, BASE, 1_000] as Candle) : candle,
    );
    const { notes } = runBacktest({ ...input, candles }).diagnostics;
    expect(notes[0]).toContain("identical open");
    expect(notes.join(" ")).toContain("positions at once");
    expect(notes.findIndex((note) => note.includes("identical open"))).toBeLessThan(
      notes.findIndex((note) => note.includes("positions at once")),
    );
  });

  test("a sound run gains no data notes, so the gate is not chatter", () => {
    const notes = runBacktest(runnable()).diagnostics.notes;
    expect(notes.some((note) => note.includes("identical open"))).toBe(false);
    expect(notes.some((note) => note.includes("cannot be explained by a weekend"))).toBe(false);
  });

  test("the run is still reproducible with the gate in front of it", () => {
    // The gate reads the candles before the engine does. If it mutated them — or cached
    // anything — the second run would be measuring a different series.
    const input = runnable();
    expect(runBacktest(input)).toEqual(runBacktest(input));
  });
});

describe("the tuple layout this gate reads", () => {
  test("is the one marketData/types declares, checked here so a reorder fails loudly", () => {
    // This file hand-builds candles by position rather than by name. If the tuple order ever
    // changes, every fixture above would silently start describing a different bar.
    expect([OPEN_TIME, OPEN, HIGH, LOW, CLOSE, VOLUME]).toEqual([0, 1, 2, 3, 4, 5]);
  });
});
