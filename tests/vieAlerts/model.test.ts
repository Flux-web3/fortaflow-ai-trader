/**
 * FFR-070 client model: evidence parsing is defensive (absent is "not recorded", never
 * zero), formatting keeps recorded decimals exact, the evaluator-freshness state is honest,
 * form validation mirrors the database, and no user-facing wording claims a probability,
 * a return, a direction or a trade.
 */
import { describe, expect, test } from "bun:test";
import {
  DELIVERY_TEXT,
  DISCLAIMER,
  evaluatorFreshness,
  formatAverage,
  formatChange,
  formatMultiple,
  formatTurnover,
  GATE_LABEL,
  minuteOfDay,
  minutesLabel,
  OUTCOME_TEXT,
  parseEvidence,
  parseMinuteOfDay,
  parseRecurrence,
  STATUS_TEXT,
  SUPPRESSION_TEXT,
  validateItem,
  validateRule,
  VENUE_STATE_LABEL,
} from "../../src/lib/vieAlerts/model";

describe("evidence parsing", () => {
  test("a full evidence record round-trips", () => {
    const e = parseEvidence({
      schema: "fortaflow.vie-alert-evidence/1",
      engine: { name: "vie-alerts", version: "1.0.0" },
      signalRule: {
        id: "vie.rvol-7d-mean",
        version: 1,
        statistic: "arithmetic_mean",
        lookbackDays: 7,
        slotPolicy: "all_windows",
        minSamples: 100,
        maxLagMs: 120000,
      },
      userRule: {
        id: "r",
        version: 3,
        minMultiple: 3,
        minVenues: 2,
        cooldownMinutes: 60,
        expiryMinutes: 30,
      },
      timeframe: "5m",
      currentWindow: { startMs: 1000, endMs: 301000 },
      baselineWindow: { fromMs: 0, toMs: 1000 },
      qualifyingVenues: 1,
      blockedVenues: 1,
      venues: [
        {
          venue: "binance",
          productType: "spot",
          venueSymbol: "BTCUSDT",
          quoteCurrency: "USDT",
          currentTurnover: "520.50",
          baselineMean: 100,
          multiple: 5.205,
          sampleCount: 2016,
          expectedCount: 2016,
          excluded: { absent: 2 },
          quality: "ok",
          sourceTimeMs: 301000,
          provider: "p",
          entitlementId: null,
          synthetic: true,
          state: "qualified",
          gates: [{ gate: "threshold", passed: true, detail: "5.21x" }],
        },
      ],
      invalidation: ["a", "b"],
      synthetic: true,
      evaluatedAtMs: 302000,
      asOfMs: 301500,
      recovered: true,
      disclaimer: "d",
    });
    expect(e.recovered).toBe(true);
    expect(e.asOfMs).toBe(301500);
    expect(e.signalRuleId).toBe("vie.rvol-7d-mean");
    expect(e.userRuleVersion).toBe(3);
    expect(e.venues[0]).toMatchObject({
      currentTurnover: "520.50",
      multiple: 5.205,
      excluded: { absent: 2 },
      gates: [{ gate: "threshold", passed: true }],
    });
    expect(e.engineVersion).toBe("1.0.0");
  });

  test("absent or malformed fields stay null; nothing becomes zero", () => {
    const e = parseEvidence({
      venues: [{ venue: "okx", multiple: "nope", currentTurnover: null, gates: "x" }],
    });
    expect(e.minSamples).toBeNull();
    expect(e.currentWindow).toBeNull();
    // Evidence written before recovery existed reads as "not recovered", never as late.
    expect(e.recovered).toBe(false);
    expect(e.asOfMs).toBeNull();
    expect(e.venues[0]!.multiple).toBeNull();
    expect(e.venues[0]!.currentTurnover).toBeNull();
    expect(e.venues[0]!.gates).toEqual([]);
    expect(parseEvidence(null).venues).toEqual([]);
    expect(parseRecurrence(undefined)).toEqual({
      last7Days: null,
      last14Days: null,
      last30Days: null,
      previous: [],
    });
  });
});

describe("formatting", () => {
  test("turnover is shown exactly as recorded, grouped; missing says missing", () => {
    expect(formatTurnover("1234567.890", "USDT")).toBe("1,234,567.890 USDT");
    expect(formatTurnover(null, "USDT")).toBe("Missing");
    expect(formatAverage(null, "USDT")).toBe("Not available");
  });
  test("multiples, changes and durations", () => {
    expect(formatMultiple(5.205)).toBe("5.21×");
    expect(formatMultiple(null)).toBe("—");
    expect(formatChange(3)).toBe("+3.00%");
    expect(formatChange(null)).toBe("Not recorded");
    expect([0, 45, 120, 2880].map(minutesLabel)).toEqual(["none", "45 min", "2 h", "2 d"]);
    expect(minuteOfDay(1320)).toBe("22:00");
    expect(parseMinuteOfDay("06:30")).toBe(390);
    expect(parseMinuteOfDay("24:00")).toBeNull();
  });
});

describe("evaluator freshness is honest", () => {
  const now = Date.UTC(2026, 0, 1, 12);
  test("no rules, never evaluated, current, behind", () => {
    expect(evaluatorFreshness(null, [], now).state).toBe("no_rules");
    expect(evaluatorFreshness(null, [{ timeframe: "5m", enabled: false }], now).state).toBe(
      "no_rules",
    );
    expect(evaluatorFreshness(null, [{ timeframe: "5m", enabled: true }], now).state).toBe("never");
    expect(
      evaluatorFreshness(
        new Date(now - 10 * 60_000).toISOString(),
        [{ timeframe: "5m", enabled: true }],
        now,
      ).state,
    ).toBe("current");
    expect(
      evaluatorFreshness(
        new Date(now - 16 * 60_000).toISOString(),
        [{ timeframe: "5m", enabled: true }],
        now,
      ).state,
    ).toBe("behind");
  });
});

describe("validation mirrors the database checks", () => {
  const rule = {
    name: "r",
    watchlistId: "w",
    minMultiple: 3,
    minVenues: 1,
    cooldownMinutes: 0,
    expiryMinutes: 1,
    quietStart: "",
    quietEnd: "",
  };
  test("rules", () => {
    expect(validateRule(rule)).toEqual([]);
    expect(validateRule({ ...rule, minMultiple: 1 })).toHaveLength(1);
    expect(validateRule({ ...rule, minMultiple: NaN })).toHaveLength(1);
    expect(validateRule({ ...rule, expiryMinutes: 0 })).toHaveLength(1);
    expect(validateRule({ ...rule, minVenues: 4 })).toHaveLength(1);
    expect(validateRule({ ...rule, quietStart: "22:00" })).toHaveLength(1);
    expect(validateRule({ ...rule, quietStart: "22:00", quietEnd: "6am" })).toHaveLength(1);
  });
  test("instruments: crypto venues, exact venue spelling, no FX", () => {
    const ok = {
      venue: "okx",
      productType: "linear_perpetual",
      venueSymbol: "BTC-USDT-SWAP",
      baseAsset: "BTC",
      quoteAsset: "USDT",
    };
    expect(validateItem(ok)).toEqual([]);
    expect(validateItem({ ...ok, venue: "fx_otc" })).toHaveLength(1);
    expect(validateItem({ ...ok, productType: "fx_spot" })).toHaveLength(1);
    expect(validateItem({ ...ok, productType: "inverse_perpetual" })).toHaveLength(1);
    expect(validateItem({ ...ok, venueSymbol: "btcusdt" })).toHaveLength(1);
    expect(validateItem({ ...ok, venueSymbol: "BTCUSDT.M" })).toHaveLength(1);
  });
});

describe("wording (AC-VIE-06, AC-VIE-16)", () => {
  const all = JSON.stringify([
    OUTCOME_TEXT,
    GATE_LABEL,
    VENUE_STATE_LABEL,
    STATUS_TEXT,
    DELIVERY_TEXT,
    SUPPRESSION_TEXT,
  ]);
  test("no probability, confidence, return, direction or trade instruction", () => {
    expect(all).not.toMatch(
      /probab|confiden|likel(y|ihood)|expected return|win rate|hit rate|bullish|bearish|go long|go short|buy now|sell now|take profit|stop loss|guarantee/i,
    );
  });
  test("the disclaimer says what an alert is not", () => {
    expect(DISCLAIMER).toMatch(/not a buy or sell signal/);
    expect(DISCLAIMER).toMatch(/nothing about direction or returns/);
  });
  test("every evaluation outcome the database can record has wording", () => {
    const dbOutcomes = [
      "opened",
      "continued",
      "replayed",
      "deduplicated",
      "invalidated",
      "not_qualified",
      "suppressed_cooldown",
      "suppressed_unlicensed",
      "suppressed_unsupported",
      "suppressed_invalid",
      "suppressed_missing",
      "suppressed_incomplete",
      "suppressed_stale",
      "suppressed_insufficient_baseline",
    ];
    for (const o of dbOutcomes) expect(OUTCOME_TEXT[o]).toBeDefined();
    expect(Object.keys(OUTCOME_TEXT).sort()).toEqual([...dbOutcomes].sort());
  });
});
