/**
 * The chart adapter, tested where it can lie without failing.
 *
 * Three of these assertions exist because the wrong behaviour is INVISIBLE rather than
 * loud, and a chart that draws something plausible is worse than one that draws nothing:
 *
 *   1. Milliseconds where seconds belong. Nothing throws — the bars land in 1970 or around
 *      the year 51,000, the axis still looks like an axis, and the pane is simply empty.
 *   2. A stop of 0 standing in for a stop that was never recorded. It draws as a real price
 *      level the trade supposedly risked down to, and there is no error anywhere.
 *   3. A trade whose bar is not in the re-fetched series being nudged onto the nearest one.
 *      The marker appears, on the wrong bar, and reads as fact.
 *
 * The alignment expectations are derived from the bar grid the test builds rather than from
 * indices read off a previous run, so an off-by-one in the search cannot agree with an
 * off-by-one in the expectation.
 */

import { describe, expect, test } from "bun:test";

import {
  barsToSeries,
  candlesToSeries,
  describeChartCoverage,
  findBarIndexAt,
  inferBarSeconds,
  isoToChartTime,
  placeTradesByIndex,
  placeTradesByTime,
  toChartTime,
  tradeMarkers,
  tradeOutcome,
  tradePriceLines,
} from "../../src/lib/backtest/chart.ts";
import type { ChartCandle } from "../../src/lib/backtest/chart.ts";
import { HOUR_MS, START_MS, toCandles } from "./fixtures.ts";
import type { BarSpec } from "./fixtures.ts";
import type { BacktestBar, BacktestTrade } from "../../src/lib/types/index.ts";

const MINUTE_MS = 60_000;

/** Six hourly bars with distinct, asymmetric OHLC so a swapped field cannot pass. */
const SPECS: BarSpec[] = [
  { open: 100, high: 104, low: 99, close: 103 },
  { open: 103, high: 107, low: 102, close: 101 },
  { open: 101, high: 102, low: 96, close: 97 },
  { open: 97, high: 99, low: 95, close: 98.5 },
  { open: 98.5, high: 105, low: 98, close: 104.25 },
  { open: 104.25, high: 106, low: 103, close: 105 },
];

/**
 * The same bars as `toCandles` produces, built independently from the specs.
 *
 * Deliberately not derived from the candle tuples: the point of the equivalence test below
 * is that the two converters agree, and reading one input out of the other would make that
 * test pass by construction even if both were wrong in the same way.
 */
function toBars(specs: BarSpec[], startMs = START_MS, stepMs = HOUR_MS): BacktestBar[] {
  return specs.map((spec, i) => ({
    time: startMs + i * stepMs,
    open: spec.open,
    high: spec.high,
    low: spec.low,
    close: spec.close,
  }));
}

const SERIES: ChartCandle[] = barsToSeries(toBars(SPECS));

/** Open time of bar `i` of `SERIES`, in the units each layer speaks. */
const barMs = (i: number): number => START_MS + i * HOUR_MS;
const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * A closed trade with only the nine fields that predate the chart work.
 *
 * Every optional field is absent, not undefined — the same shape `toBacktestTrade` produces
 * for a run stored before migration 0011. Tests that need `stopPrice`, `entryIndex` or
 * `exitTime` add them by spreading, so no test can accidentally rely on a key being present
 * and set to undefined, which is a state this codebase never produces.
 */
function trade(
  fields: Partial<Pick<BacktestTrade, "id" | "date" | "direction" | "entry" | "exit" | "pnl">> & {
    rMultiple?: number;
  } = {},
): BacktestTrade {
  return {
    id: "t1",
    date: iso(barMs(1)),
    instrument: "EURUSD",
    direction: "long",
    entry: 103,
    exit: 105,
    rMultiple: 2,
    pnl: 200,
    session: "London",
    ...fields,
  };
}

describe("toChartTime", () => {
  test("converts epoch milliseconds to epoch seconds", () => {
    // 2024-01-01T00:00:00Z is 1_704_067_200 seconds, a value that is trivially checkable
    // by hand and would be 1000x off in either direction if the unit were wrong.
    expect(toChartTime(Date.UTC(2024, 0, 1))).toBe(1_704_067_200);
    expect(toChartTime(0)).toBe(0);
  });

  test("always yields an integer, because a fractional timestamp is not a valid one", () => {
    const t = toChartTime(Date.UTC(2024, 0, 1) + 999);
    expect(Number.isInteger(t)).toBe(true);
    // Floored, not rounded: 999ms into the second still belongs to that second, and
    // rounding up would move a fill on a bar boundary onto the following bar.
    expect(t).toBe(1_704_067_200);
  });

  test("isoToChartTime agrees with toChartTime, and reports a non-date as null", () => {
    expect(isoToChartTime(iso(barMs(3)))).toBe(toChartTime(barMs(3)));
    expect(isoToChartTime("not a date")).toBeNull();
  });
});

describe("bars and candles produce one series", () => {
  test("both sources give byte-identical points for equivalent input", () => {
    const fromBars = barsToSeries(toBars(SPECS));
    const fromCandles = candlesToSeries(toCandles(SPECS));
    expect(fromCandles).toEqual(fromBars);
  });

  test("the series carries seconds and preserves order and OHLC", () => {
    const first = SERIES[0];
    expect(first).toEqual({
      time: toChartTime(START_MS),
      open: 100,
      high: 104,
      low: 99,
      close: 103,
    });
    // Ascending and index-aligned with the input: `placeTradesByIndex` resolves a trade's
    // `entryIndex` against this array, so any reordering here would silently move markers.
    expect(SERIES.map((c) => c.time)).toEqual(SPECS.map((_, i) => toChartTime(barMs(i))));
  });
});

describe("tradePriceLines", () => {
  test("a trade with no stopPrice gets NO stop line, and no line at zero", () => {
    const noStop = trade();
    // The fixture models absence the way the mapper does. `not.toHaveProperty` is the
    // assertion that can tell an absent key from one present and set to undefined;
    // `expect(noStop.stopPrice).toBeUndefined()` would pass for both.
    expect(noStop).not.toHaveProperty("stopPrice");
    expect(noStop).not.toHaveProperty("targetPrice");

    const lines = tradePriceLines(noStop);

    // Asserting an ABSENCE is the fragile direction, and that is the point. A future
    // "helpful" default — `stopPrice ?? 0`, or a placeholder line at the entry — would
    // break no assertion phrased as "the stop line has the right price", because there
    // would be a stop line and its price would match whatever the default was. So this
    // states the shape exhaustively and separately forbids a level at zero, which is how
    // a missing stop would actually reach the screen.
    expect(lines.map((l) => l.kind)).toEqual(["entry"]);
    expect(lines.map((l) => l.price)).not.toContain(0);
    expect(lines.find((l) => l.kind === "stop")).toBeUndefined();
  });

  test("a trade with both levels gets all three lines", () => {
    const lines = tradePriceLines({ ...trade(), stopPrice: 101.5, targetPrice: 108 });
    expect(lines).toEqual([
      { kind: "entry", price: 103, label: "Entry" },
      { kind: "stop", price: 101.5, label: "Stop at entry" },
      { kind: "target", price: 108, label: "Target" },
    ]);
  });

  test("a stop that survived a trailing rule is still drawn where it stood at entry", () => {
    // A stopped-out long exiting ABOVE its original stop is what a break-even or trailing
    // rule does, and `rMultiple` stays anchored to the entry stop. The line must report the
    // entry stop rather than being reconciled with the exit.
    const trailed = { ...trade({ exit: 102.5, pnl: -50, rMultiple: -0.4 }), stopPrice: 101.5 };
    expect(tradePriceLines(trailed).find((l) => l.kind === "stop")?.price).toBe(101.5);
  });

  test("a non-finite level is dropped, since it cannot be drawn at all", () => {
    const broken = { ...trade(), stopPrice: Number.NaN, targetPrice: Number.POSITIVE_INFINITY };
    expect(tradePriceLines(broken).map((l) => l.kind)).toEqual(["entry"]);
  });
});

describe("findBarIndexAt", () => {
  test("resolves the boundaries of a full series", () => {
    expect(findBarIndexAt(SERIES, toChartTime(barMs(0)))).toBe(0);
    expect(findBarIndexAt(SERIES, toChartTime(barMs(5)))).toBe(5);
    expect(findBarIndexAt(SERIES, toChartTime(barMs(3)))).toBe(3);
  });

  test("a time inside a bar resolves to that bar, not the next one", () => {
    expect(findBarIndexAt(SERIES, toChartTime(barMs(2) + 37 * MINUTE_MS))).toBe(2);
    // One second short of bar 3 is still bar 2. This is the off-by-one that would put every
    // intrabar exit one bar late.
    expect(findBarIndexAt(SERIES, toChartTime(barMs(3)) - 1)).toBe(2);
  });

  test("returns -1 before the first bar, and the last index past the end", () => {
    expect(findBarIndexAt(SERIES, toChartTime(barMs(0)) - 1)).toBe(-1);
    // No upper bound here by design: bounding the final bar needs the bar length, which is
    // the placement function's job.
    expect(findBarIndexAt(SERIES, toChartTime(barMs(500)))).toBe(5);
  });

  test("handles a single-bar and an empty series without a special case", () => {
    const one = SERIES.slice(0, 1);
    expect(findBarIndexAt(one, one[0]!.time)).toBe(0);
    expect(findBarIndexAt(one, one[0]!.time - 1)).toBe(-1);
    expect(findBarIndexAt(one, one[0]!.time + 10_000)).toBe(0);
    expect(findBarIndexAt([], 1_704_067_200)).toBe(-1);
  });
});

describe("inferBarSeconds", () => {
  test("takes the smallest gap, so a weekend does not inflate the bar length", () => {
    const gappy: ChartCandle[] = barsToSeries([
      ...toBars(SPECS.slice(0, 3)),
      ...toBars(SPECS.slice(0, 1), START_MS + 48 * HOUR_MS),
    ]);
    // The mean gap here is over 16 hours. An inflated bar length would widen the bound in
    // `placeTradesByTime` and accept a trade a day past the end of the data.
    expect(inferBarSeconds(gappy)).toBe(3600);
    expect(inferBarSeconds(SERIES)).toBe(3600);
  });

  test("cannot infer anything from fewer than two bars", () => {
    expect(inferBarSeconds(SERIES.slice(0, 1))).toBeNull();
    expect(inferBarSeconds([])).toBeNull();
  });
});

describe("placeTradesByTime", () => {
  test("an exact bar-open timestamp places on that bar", () => {
    const t = trade({ date: iso(barMs(1)) });
    const { placed, unplaceable } = placeTradesByTime([{ ...t, exitTime: iso(barMs(4)) }], SERIES);
    expect(unplaceable).toEqual([]);
    expect(placed[0]?.entryIndex).toBe(1);
    expect(placed[0]?.exitIndex).toBe(4);
    expect(placed[0]?.entryTime).toBe(toChartTime(barMs(1)));
  });

  test("a mid-bar timestamp places on the bar containing it", () => {
    // An intrabar stop-out does not land on a bar open, and this is the case a
    // nearest-bar search would round forward onto a bar the price had not reached yet.
    const t = trade({ date: iso(barMs(2) + 41 * MINUTE_MS) });
    const { placed } = placeTradesByTime(
      [{ ...t, exitTime: iso(barMs(4) + 59 * MINUTE_MS) }],
      SERIES,
    );
    expect(placed[0]?.entryIndex).toBe(2);
    expect(placed[0]?.exitIndex).toBe(4);
  });

  test("a timestamp before the first bar is unplaceable, with a trader-readable reason", () => {
    const t = trade({ date: iso(barMs(0) - HOUR_MS) });
    const { placed, unplaceable } = placeTradesByTime([t], SERIES);
    expect(placed).toEqual([]);
    expect(unplaceable).toHaveLength(1);
    expect(unplaceable[0]?.trade.id).toBe("t1");
    // The reason names both instants, because "not on the chart" alone tells the trader
    // nothing about whether the feed is short or the trade is wrong.
    expect(unplaceable[0]?.reason).toContain("earlier than the first bar");
    expect(unplaceable[0]?.reason).toContain("2024-01-01 00:00 UTC");
  });

  test("a timestamp past the last bar's interval is unplaceable", () => {
    const lastOpen = barMs(5);
    // One hour past the last open is the first instant NOT covered by it.
    const after = trade({ id: "after", date: iso(lastOpen + HOUR_MS) });
    const inside = trade({ id: "inside", date: iso(lastOpen + 59 * MINUTE_MS) });

    expect(placeTradesByTime([after], SERIES).unplaceable[0]?.reason).toContain(
      "later than the last bar",
    );
    expect(placeTradesByTime([inside], SERIES).placed[0]?.entryIndex).toBe(5);
  });

  test("a partially placeable set returns both lists populated", () => {
    const good = trade({ id: "good", date: iso(barMs(2)) });
    const early = trade({ id: "early", date: iso(barMs(0) - HOUR_MS) });
    const late = trade({ id: "late", date: iso(barMs(5) + 4 * HOUR_MS) });

    const { placed, unplaceable } = placeTradesByTime([good, early, late], SERIES);
    // Neither dropped nor thrown: a chart of one placeable trade plus a disclosure of two
    // missing ones is the honest render, and both halves have to survive the call.
    expect(placed.map((p) => p.trade.id)).toEqual(["good"]);
    expect(unplaceable.map((u) => u.trade.id)).toEqual(["early", "late"]);
    expect(unplaceable.every((u) => u.reason.length > 0)).toBe(true);
  });

  test("a pre-0011 trade with no exitTime places its entry and gains no exit key", () => {
    const t = trade({ date: iso(barMs(1)) });
    expect(t).not.toHaveProperty("exitTime");

    const { placed } = placeTradesByTime([t], SERIES);
    expect(placed[0]?.entryIndex).toBe(1);
    // Absent, not undefined and not fabricated from the entry bar or the last bar.
    expect(placed[0]).not.toHaveProperty("exitTime");
    expect(placed[0]).not.toHaveProperty("exitIndex");
  });

  test("an out-of-range exit keeps the entry and explains the missing marker", () => {
    const t = { ...trade({ date: iso(barMs(4)) }), exitTime: iso(barMs(5) + 6 * HOUR_MS) };
    const { placed, unplaceable } = placeTradesByTime([t], SERIES);
    expect(unplaceable).toEqual([]);
    expect(placed[0]?.entryIndex).toBe(4);
    expect(placed[0]).not.toHaveProperty("exitTime");
    expect(placed[0]?.exitUnplaceableReason).toContain("later than the last bar");
  });

  test("an unreadable timestamp is disclosed rather than resolved to a plausible bar", () => {
    const { placed, unplaceable } = placeTradesByTime([trade({ date: "" })], SERIES);
    expect(placed).toEqual([]);
    expect(unplaceable[0]?.reason).toContain("could not be read as a date");
  });

  test("an empty series makes every trade unplaceable, and says so once per trade", () => {
    const { placed, unplaceable } = placeTradesByTime([trade(), trade({ id: "t2" })], []);
    expect(placed).toEqual([]);
    expect(unplaceable).toHaveLength(2);
    expect(unplaceable[0]?.reason).toContain("no bars");
  });

  test("a single-bar series admits only an exact match, since the bar length is unknown", () => {
    const one = SERIES.slice(0, 1);
    expect(placeTradesByTime([trade({ date: iso(barMs(0)) })], one).placed[0]?.entryIndex).toBe(0);

    const mid = placeTradesByTime([trade({ date: iso(barMs(0) + MINUTE_MS) })], one);
    expect(mid.unplaceable[0]?.reason).toContain("how long that bar covers");
  });

  test("an explicit barSeconds overrides the inference", () => {
    // Told the bars are 15 minutes long, a fill 30 minutes after the last open is off the
    // end of the data even though the inferred hourly length would have accepted it.
    const t = trade({ date: iso(barMs(5) + 30 * MINUTE_MS) });
    const { unplaceable } = placeTradesByTime([t], SERIES, { barSeconds: 900 });
    expect(unplaceable[0]?.reason).toContain("later than the last bar");
  });
});

describe("placeTradesByIndex", () => {
  test("uses the engine's indices verbatim", () => {
    const t = { ...trade(), entryIndex: 1, exitIndex: 5 };
    const { placed, unplaceable } = placeTradesByIndex([t], SERIES);
    expect(unplaceable).toEqual([]);
    expect(placed[0]?.entryTime).toBe(toChartTime(barMs(1)));
    expect(placed[0]?.exitTime).toBe(toChartTime(barMs(5)));
  });

  test("agrees with the timestamp path on the same run", () => {
    // The two paths exist because the inputs differ, not because the answers should. If
    // they ever disagree on a run where both are usable, one of them is placing markers on
    // the wrong bars.
    const byIndex = placeTradesByIndex([{ ...trade(), entryIndex: 1, exitIndex: 5 }], SERIES);
    const byTime = placeTradesByTime(
      [{ ...trade(), entryTime: iso(barMs(1)), exitTime: iso(barMs(5)) }],
      SERIES,
    );
    expect(byTime.placed[0]?.entryIndex).toBe(byIndex.placed[0]!.entryIndex);
    expect(byTime.placed[0]?.exitIndex).toBe(byIndex.placed[0]!.exitIndex);
  });

  test("a stored trade with no index is reported, not searched for by time", () => {
    const t = trade();
    expect(t).not.toHaveProperty("entryIndex");
    const { placed, unplaceable } = placeTradesByIndex([t], SERIES);
    expect(placed).toEqual([]);
    expect(unplaceable[0]?.reason).toContain("timestamp");
  });

  test("an index past the end of the series means these are not its bars", () => {
    const { unplaceable } = placeTradesByIndex([{ ...trade(), entryIndex: 99 }], SERIES);
    expect(unplaceable[0]?.reason).toContain("not the bars it was produced from");
  });

  test("an out-of-range exit index keeps the entry and explains itself", () => {
    const { placed } = placeTradesByIndex([{ ...trade(), entryIndex: 1, exitIndex: 99 }], SERIES);
    expect(placed[0]?.entryIndex).toBe(1);
    expect(placed[0]).not.toHaveProperty("exitTime");
    expect(placed[0]?.exitUnplaceableReason).toContain("no exit marker");
  });
});

describe("tradeMarkers", () => {
  test("a won long and a lost short are distinguishable without any colour", () => {
    const won = { ...trade({ id: "won", pnl: 200, rMultiple: 2 }), entryIndex: 1, exitIndex: 5 };
    const lost = {
      ...trade({ id: "lost", direction: "short", pnl: -120, rMultiple: -1, entry: 103, exit: 105 }),
      entryIndex: 1,
      exitIndex: 5,
    };
    const markers = tradeMarkers(placeTradesByIndex([won, lost], SERIES).placed);

    const wonExit = markers.find((m) => m.tradeId === "won" && m.kind === "exit");
    const lostExit = markers.find((m) => m.tradeId === "lost" && m.kind === "exit");
    expect(wonExit?.outcome).toBe("win");
    expect(lostExit?.outcome).toBe("loss");
    // The R multiple rides along so the component can shade by magnitude, and the label
    // carries an explicit sign so the two read differently even in monochrome.
    expect(wonExit?.label).toBe("Exit +2.00R");
    expect(lostExit?.label).toBe("Exit -1.00R");
    expect(wonExit?.rMultiple).toBe(2);

    // Nothing in the output names a colour; the component resolves tokens from these.
    expect(JSON.stringify(markers)).not.toContain("#");
  });

  test("entry and exit sit on opposite sides of the bar, inverted by direction", () => {
    const long = { ...trade({ id: "long" }), entryIndex: 1, exitIndex: 5 };
    const short = { ...trade({ id: "short", direction: "short" }), entryIndex: 1, exitIndex: 5 };
    const markers = tradeMarkers(placeTradesByIndex([long, short], SERIES).placed);
    const at = (id: string, kind: string) =>
      markers.find((m) => m.tradeId === id && m.kind === kind);

    expect(at("long", "entry")).toMatchObject({ position: "belowBar", side: "buy" });
    expect(at("long", "exit")).toMatchObject({ position: "aboveBar", side: "sell" });
    expect(at("short", "entry")).toMatchObject({ position: "aboveBar", side: "sell" });
    expect(at("short", "exit")).toMatchObject({ position: "belowBar", side: "buy" });
  });

  test("markers come out in time order even when trades overlap", () => {
    // Trades arrive sorted by entry, so an exit that lands after the next entry interleaves
    // wrongly. lightweight-charts requires ascending markers and misbehaves without them.
    const first = { ...trade({ id: "a" }), entryIndex: 0, exitIndex: 4 };
    const second = { ...trade({ id: "b" }), entryIndex: 2, exitIndex: 5 };
    const markers = tradeMarkers(placeTradesByIndex([first, second], SERIES).placed);
    expect(markers.map((m) => m.barIndex)).toEqual([0, 2, 4, 5]);
    expect(markers.map((m) => m.time)).toEqual(
      [...markers.map((m) => m.time)].sort((x, y) => x - y),
    );
  });

  test("a trade with no placed exit yields one marker, not a fabricated pair", () => {
    const t = trade({ date: iso(barMs(1)) });
    const markers = tradeMarkers(placeTradesByTime([t], SERIES).placed);
    expect(markers.map((m) => m.kind)).toEqual(["entry"]);
  });

  test("a breakeven trade is neither a win nor a loss", () => {
    // Decided on P&L, not R: commission can turn a marginally positive R into a net loss,
    // and money is what the trader banked.
    expect(tradeOutcome(trade({ pnl: 0, rMultiple: 0 }))).toBe("scratch");
    expect(tradeOutcome(trade({ pnl: -1, rMultiple: 0.05 }))).toBe("loss");
  });
});

describe("describeChartCoverage", () => {
  const period = { periodStart: "2022-01-01T00:00:00.000Z", periodEnd: "2024-01-01T00:00:00.000Z" };

  test("stays silent when the whole tested period was served", () => {
    const coverage = describeChartCoverage({
      ...period,
      served: {
        from: period.periodStart,
        to: period.periodEnd,
        clampedFrom: null,
        notice: null,
      },
    });
    expect(coverage.complete).toBe(true);
    expect(coverage.message).toBeNull();
  });

  test("discloses a clamp, passing the provider's own sentence through verbatim", () => {
    const notice = "Yahoo only holds hourly EUR/USD back to 2023-06-01, so the test starts there.";
    const coverage = describeChartCoverage({
      ...period,
      served: {
        from: period.periodStart,
        to: period.periodEnd,
        clampedFrom: "2023-06-01T00:00:00.000Z",
        notice,
      },
    });
    expect(coverage.complete).toBe(false);
    // Passed through rather than paraphrased, so the chart's disclosure and the run's
    // stored `dataNotice` cannot drift into two differently-worded truths.
    expect(coverage.message).toBe(notice);
    expect(coverage.servedFrom).toBe("2023-06-01T00:00:00.000Z");
  });

  test("writes its own sentence when a clamp arrives without a notice", () => {
    const coverage = describeChartCoverage({
      ...period,
      served: {
        from: period.periodStart,
        to: period.periodEnd,
        clampedFrom: "2023-06-01T00:00:00.000Z",
        notice: null,
      },
    });
    expect(coverage.complete).toBe(false);
    expect(coverage.message).toContain("2023-06-01 00:00 UTC");
    expect(coverage.message).toContain("shows less than the run covers");
  });

  test("catches a window quietly served short at the end, with no clamp at all", () => {
    // `clampedFrom` only reports the near end. A feed that stops early still leaves the
    // chart implying it covers the whole run.
    const coverage = describeChartCoverage({
      ...period,
      served: {
        from: period.periodStart,
        to: "2023-11-01T00:00:00.000Z",
        clampedFrom: null,
        notice: null,
      },
    });
    expect(coverage.complete).toBe(false);
    expect(coverage.message).toContain("2023-11-01 00:00 UTC");
  });

  test("does not cry wolf over an equivalent date written differently", () => {
    const coverage = describeChartCoverage({
      periodStart: "2022-01-01",
      periodEnd: "2024-01-01",
      served: {
        from: "2022-01-01T00:00:00.000Z",
        to: "2024-01-01T00:00:00.000Z",
        clampedFrom: null,
        notice: null,
      },
    });
    expect(coverage.complete).toBe(true);
  });
});
