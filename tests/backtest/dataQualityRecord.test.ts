/**
 * FFB-008 — data-quality distinctions and their propagation.
 *
 * Each fixture isolates one distinction the record must keep apart: a market closure
 * (expected) vs bars missing from the feed (unexplained), a flat carried-forward bar,
 * a feed without volume, and the fatal faults that refuse a run. The same counts must reach
 * the engine's stored record and the run manifest.
 */
import { describe, expect, test } from "bun:test";

import { dataQualityRecord, inspectCandles } from "../../src/lib/backtest/dataQuality.ts";
import { BacktestError, runBacktest } from "../../src/lib/backtest/engine.ts";
import { buildManifest } from "../../src/lib/backtest/manifest.ts";
import type { Candle } from "../../src/lib/marketData/types.ts";
import { crossUp, longStrategy, runInput } from "./fixtures.ts";

const HOUR = 3_600_000;
/** Hourly bars from Monday 2024-01-01 00:00 UTC. */
const MON = Date.UTC(2024, 0, 1);
const bar = (t: number, p = 1.1, v = 10): Candle => [t, p, p + 0.001, p - 0.001, p + 0.0005, v];
const hours = (from: number, n: number, v = 10) =>
  Array.from({ length: n }, (_, i) => bar(from + i * HOUR, 1.1 + (i % 5) * 0.0001, v));

describe("distinctions", () => {
  test("clean: no gaps, volume present", () => {
    const r = dataQualityRecord(inspectCandles(hours(MON, 120)));
    expect(r).toMatchObject({
      version: "dq-1",
      status: "clean",
      intervalMs: HOUR,
      expectedClosureGaps: 0,
      unexplainedGaps: 0,
      volumeReported: true,
    });
  });

  test("a weekend is a market closure, not missing data", () => {
    // Mon..Fri 21:00, then resume Sun 22:00 (FX week).
    const week = hours(MON, 4 * 24 + 22);
    const sunday = Date.UTC(2024, 0, 7, 22);
    const r = dataQualityRecord(inspectCandles([...week, ...hours(sunday, 30)]));
    expect(r.expectedClosureGaps).toBe(1);
    expect(r.unexplainedGaps).toBe(0);
    expect(r.status).toBe("clean");
  });

  test("a mid-week hole is missing data, reported with the first offending bar", () => {
    const a = hours(MON, 30);
    const b = hours(MON + 33 * HOUR, 60); // three hours missing on Tuesday
    const r = dataQualityRecord(inspectCandles([...a, ...b]));
    expect(r.unexplainedGaps).toBe(1);
    expect(r.expectedClosureGaps).toBe(0);
    expect(r.status).toBe("advisory");
    expect(r.findings[0]).toMatchObject({
      kind: "gap",
      count: 1,
      firstTime: "2024-01-02 09:00 UTC",
    });
  });

  test("flat bars are counted separately from gaps", () => {
    const flat = Array.from({ length: 10 }, (_, i): Candle => [
      MON + (60 + i) * HOUR,
      1.1,
      1.1,
      1.1,
      1.1,
      10,
    ]);
    const r = dataQualityRecord(
      inspectCandles([...hours(MON, 60), ...flat, ...hours(MON + 70 * HOUR, 30)]),
    );
    expect(r.flatBars).toBe(10);
    expect(r.unexplainedGaps).toBe(0);
    expect(r.findings.map((f) => f.kind)).toContain("stale-bars");
  });

  test("a feed with no volume is recorded as such (not as zero traded volume)", () => {
    const r = dataQualityRecord(inspectCandles(hours(MON, 80, 0)));
    expect(r.volumeReported).toBe(false);
    expect(r.findings.map((f) => f.kind)).toContain("no-volume");
  });

  test("fatal faults refuse the run instead of producing a record", () => {
    const series = hours(MON, 80);
    series[40] = [series[40]![0], 1.1, 1.09, 1.11, 1.1, 10]; // high below low
    const strategy = longStrategy([crossUp(1.1)]);
    expect(() => runBacktest(runInput(strategy, series, { instrument: "EURUSD" }))).toThrow(
      BacktestError,
    );
  });
});

describe("propagation", () => {
  test("the engine stores the record and the manifest carries the same input", () => {
    const series = [...hours(MON, 30), ...hours(MON + 33 * HOUR, 60, 0)];
    const result = runBacktest(
      runInput(longStrategy([crossUp(1.1)]), series, { instrument: "EURUSD" }),
    );
    const dq = result.diagnostics.dataQuality!;
    expect(dq.unexplainedGaps).toBe(1);
    expect(dq.status).toBe("advisory");
    // The advisory sentence still leads the notes, as before.
    expect(result.diagnostics.notes[0]).toContain("cannot be explained by a weekend");
    const manifest = buildManifest({
      kind: "server",
      strategy: { id: null, name: "x", versionId: null, version: null, confirmed: null },
      instrument: "EURUSD",
      diagnostics: result.diagnostics,
      dataset: {
        id: null,
        datasetFingerprint: null,
        source: "fixture",
        providerSymbol: null,
        timeframe: "H1",
        requested: { from: null, to: null },
        clamped: null,
        priceBasis: "fixture",
        volumeSemantics: "none reported",
        retention: "not-retained",
        retentionNote: "",
      },
      config: { initialCapital: 1, riskPerTradePct: 1 },
      lifecycle: { startedAt: "", completedAt: "", status: "computed" },
    });
    expect(manifest.versions.dataQuality).toBe("dq-1");
    expect(manifest.input).toEqual(result.diagnostics.input!);
    expect(manifest.dataset.served).toEqual({
      from: manifest.input.firstBar,
      to: manifest.input.lastBar,
    });
  });
});
