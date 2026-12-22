/**
 * FFR-070 evaluator core: baseline (AC-VIE-04), per-venue gates and confluence
 * (AC-VIE-01/06/13), lifecycle (AC-VIE-08), recurrence (AC-VIE-14), delivery and copy
 * (AC-VIE-16). Pure functions over LABELLED SYNTHETIC fixtures (see fixtures.ts).
 */
import { describe, expect, test } from "bun:test";
import { computeBaseline } from "../../../supabase/functions/vie-alerts/core/baseline.ts";
import {
  backoffMs,
  deliveryVerdict,
  inQuietWindow,
  MAX_ATTEMPTS,
} from "../../../supabase/functions/vie-alerts/core/delivery.ts";
import {
  evaluateMarket,
  latestClosedWindowStart,
} from "../../../supabase/functions/vie-alerts/core/evaluate.ts";
import {
  alertMessage,
  buildEvidence,
  decideLifecycle,
  dedupeKey,
  DISCLAIMER,
} from "../../../supabase/functions/vie-alerts/core/lifecycle.ts";
import {
  recurrenceOf,
  type PriorEpisode,
} from "../../../supabase/functions/vie-alerts/core/recurrence.ts";
import { DAY_MS } from "../../../supabase/functions/vie-alerts/core/types.ts";
import { market, NOW, obs, RULE, T5, TEST_POLICY, week, WINDOW } from "./fixtures.ts";

const rows = (...lists: { instrumentId: string }[][]) => {
  const m = new Map<string, never[]>();
  for (const l of lists)
    for (const o of l)
      (m.get(o.instrumentId) ?? m.set(o.instrumentId, []).get(o.instrumentId)!).push(o as never);
  return m;
};

describe("baseline: seven-day arithmetic mean of eligible like-for-like windows", () => {
  test("mean over every 5m window of the seven days; the current window is excluded", () => {
    const history = [...week("binance", "100"), obs("binance", WINDOW, "999999")];
    const b = computeBaseline(WINDOW, history, T5, TEST_POLICY);
    expect(b.expectedCount).toBe(2016);
    expect(b.sampleCount).toBe(2016);
    expect(b.mean).toBe(100);
    expect(b.toMs).toBe(WINDOW);
    expect(b.fromMs).toBe(WINDOW - 7 * DAY_MS);
  });

  test("incomplete, stale, missing, invalid and absent windows are excluded and counted, never zero", () => {
    const h = week("binance", "100");
    h[0] = { ...h[0]!, complete: false };
    h[1] = { ...h[1]!, quality: "stale" };
    h[2] = { ...h[2]!, quoteTurnover: null, quality: "missing" };
    h[3] = { ...h[3]!, quoteTurnover: null }; // quality ok but no value: missing, not zero
    h[4] = { ...h[4]!, quality: "sequence_gap" };
    h[5] = { ...h[5]!, quoteTurnover: "1e5" }; // not a decimal string
    h.splice(10, 2); // two windows with no row at all
    h.push({ ...h[20]! }); // a duplicate copy
    const b = computeBaseline(WINDOW, h, T5, TEST_POLICY);
    expect(b.excluded).toEqual({
      incomplete: 1,
      stale: 1,
      missing_value: 2,
      invalid: 2,
      absent: 2,
      duplicate: 1,
    });
    expect(b.sampleCount).toBe(2016 - 8);
    expect(b.mean).toBe(100); // excluded windows did not pull the mean toward zero
  });

  test("measured zero is a real observation and is averaged in", () => {
    const h = week("binance", "100");
    h[0] = { ...h[0]!, quoteTurnover: "0", quality: "measured_zero" };
    const b = computeBaseline(WINDOW, h, T5, TEST_POLICY);
    expect(b.sampleCount).toBe(2016);
    expect(b.mean).toBeCloseTo((100 * 2015) / 2016, 9);
  });

  test("windows of a different duration or outside the period are ignored (no widening)", () => {
    const h = [
      ...week("binance", "100").slice(-50),
      obs("binance", WINDOW - 8 * DAY_MS, "1"), // older than seven days
      { ...obs("binance", WINDOW - T5 * 3, "1"), windowEndMs: WINDOW - T5 * 3 + 60_000 }, // 1m window
    ];
    const b = computeBaseline(WINDOW, h, T5, TEST_POLICY);
    expect(b.sampleCount).toBe(50);
    expect(b.sufficient).toBe(false); // 50 < 100: insufficient, the period is NOT widened
    expect(b.mean).toBe(100);
  });

  test("same-slot policy uses only windows at the same UTC time of day", () => {
    const b = computeBaseline(WINDOW, week("binance", "100"), T5, {
      ...TEST_POLICY,
      slotPolicy: "same_slot",
      minSamples: 7,
    });
    expect(b.expectedCount).toBe(7);
    expect(b.sampleCount).toBe(7);
    expect(b.sufficient).toBe(true);
  });

  test("an unapproved or missing minimum sample rule is refused, not defaulted", () => {
    expect(() => computeBaseline(WINDOW, [], T5, { ...TEST_POLICY, minSamples: 0 })).toThrow(
      /minSamples/,
    );
    expect(() => computeBaseline(WINDOW, [], T5, { ...TEST_POLICY, minSamples: 2.5 })).toThrow(
      /minSamples/,
    );
  });
});

describe("rule vie.rvol-7d-mean v1: per-venue gates", () => {
  const ok = (venue = "binance", value = "400") => [
    ...week(venue, "100"),
    obs(venue, WINDOW, value),
  ];

  test("qualifies at or above the user's multiple, with every gate explained", () => {
    const d = evaluateMarket(market(), rows(ok()), RULE, TEST_POLICY, NOW);
    expect(d.outcome).toBe("qualified");
    const v = d.venues[0];
    expect(v!.multiple).toBe(4);
    expect(v!.baselineMean).toBe(100);
    expect(v!.sampleCount).toBe(2016);
    expect(v!.quoteCurrency).toBe("USDT");
    expect(v!.currentTurnover).toBe("400");
    expect(v!.gates.map((g) => g.gate)).toEqual([
      "instrument_supported",
      "current_present",
      "licensed",
      "current_complete",
      "current_valid",
      "fresh",
      "turnover_known",
      "baseline_sufficient",
      "baseline_positive",
      "threshold",
    ]);
    expect(v!.gates.every((g) => g.passed)).toBe(true);
  });

  test("below threshold is not qualified and says by how much", () => {
    const d = evaluateMarket(market(), rows(ok("binance", "250")), RULE, TEST_POLICY, NOW);
    expect(d.outcome).toBe("not_qualified");
    expect(d.venues[0]!.gates.at(-1)).toMatchObject({ gate: "threshold", passed: false });
    expect(d.venues[0]!.gates.at(-1)?.detail).toContain("2.50x is below the rule's 3x");
  });

  const suppressedBy = (
    current: ReturnType<typeof obs> | null,
    now = NOW,
    policy = TEST_POLICY,
  ) => {
    const h = [...week("binance", "100"), ...(current ? [current] : [])];
    // The window is pinned so a late `now` tests the freshness gate on THIS window.
    return evaluateMarket(market(), rows(h), RULE, policy, now, WINDOW);
  };

  test.each([
    [
      "stale: window ended longer ago than the freshness limit",
      obs("binance", WINDOW, "900"),
      NOW + 10 * 60_000,
      "stale",
    ],
    ["stale quality flag", obs("binance", WINDOW, "900", { quality: "stale" }), NOW, "stale"],
    ["missing: no row for the window", null, NOW, "missing"],
    [
      "missing: row with no turnover value (never zero)",
      obs("binance", WINDOW, null),
      NOW,
      "missing",
    ],
    [
      "incomplete: not final at source",
      obs("binance", WINDOW, "900", { complete: false }),
      NOW,
      "incomplete",
    ],
    [
      "invalid: desynchronised",
      obs("binance", WINDOW, "900", { quality: "desynchronised" }),
      NOW,
      "invalid",
    ],
  ] as const)("%s → suppressed", (_label, current, now, reason) => {
    const d = suppressedBy(current as never, now);
    expect(d.outcome).toBe("suppressed");
    expect(d.reason).toBe(reason);
    expect(d.venues[0]!.multiple).toBeNull(); // no multiple is claimed on unusable data
  });

  test("a feed that is behind is stale, not missing; an empty feed is missing", () => {
    const late = NOW + 10 * 60_000;
    const behind = evaluateMarket(
      market(),
      rows([...week("binance", "100"), obs("binance", WINDOW, "900")]),
      RULE,
      TEST_POLICY,
      late,
    );
    expect(behind.windowStartMs).toBe(WINDOW + 2 * T5);
    expect(behind.reason).toBe("stale");
    expect(evaluateMarket(market(), rows([]), RULE, TEST_POLICY, NOW).reason).toBe("missing");
  });

  test("insufficient baseline suppresses instead of substituting another statistic", () => {
    const d = evaluateMarket(
      market(),
      rows([...week("binance", "100").slice(-20), obs("binance", WINDOW, "900")]),
      RULE,
      TEST_POLICY,
      NOW,
    );
    expect(d.outcome).toBe("suppressed");
    expect(d.reason).toBe("insufficient_baseline");
    expect(d.venues[0]!.baselineMean).toBe(100);
    expect(d.venues[0]!.sampleCount).toBe(20);
  });

  test("a zero seven-day mean gives no multiple", () => {
    const d = evaluateMarket(
      market(),
      rows([
        ...week("binance", "0", WINDOW, { quality: "measured_zero" }),
        obs("binance", WINDOW, "5"),
      ]),
      RULE,
      TEST_POLICY,
      NOW,
    );
    expect(d.reason).toBe("insufficient_baseline");
  });

  test("licensing: synthetic data only where allowed; real data only under an alert entitlement", () => {
    const syntheticOff = suppressedBy(obs("binance", WINDOW, "900"), NOW, {
      ...TEST_POLICY,
      allowSynthetic: false,
    });
    expect(syntheticOff.reason).toBe("unlicensed");
    const real = (ent: string | null) =>
      evaluateMarket(
        market(),
        rows([
          ...week("binance", "100", WINDOW, { synthetic: false, entitlementId: ent }),
          obs("binance", WINDOW, "900", { synthetic: false, entitlementId: ent }),
        ]),
        RULE,
        TEST_POLICY,
        NOW,
      );
    expect(real(null).reason).toBe("unlicensed");
    expect(real("ent-display-only").reason).toBe("unlicensed");
    expect(real("ent-test-alert").outcome).toBe("qualified");
    expect(real("ent-test-alert").synthetic).toBe(false);
  });

  test("MAVI fx and inverse perpetuals are unsupported here", () => {
    const fx = evaluateMarket(market(["fx_otc"], "fx_spot"), rows([]), RULE, TEST_POLICY, NOW);
    expect(fx.outcome).toBe("suppressed");
    expect(fx.reason).toBe("unsupported");
    const inv = evaluateMarket(
      market(["bybit"], "inverse_perpetual"),
      rows([]),
      RULE,
      TEST_POLICY,
      NOW,
    );
    expect(inv.reason).toBe("unsupported");
  });

  test("latest closed window is the one that has fully ended", () => {
    expect(latestClosedWindowStart(NOW, T5)).toBe(WINDOW);
    expect(latestClosedWindowStart(WINDOW + T5, T5)).toBe(WINDOW);
  });
});

describe("cross-venue confluence: venues are never summed or mixed", () => {
  test("two venues at 2x each do not make a 4x signal", () => {
    const h = [
      ...week("binance", "100"),
      obs("binance", WINDOW, "200"),
      ...week("okx", "100"),
      obs("okx", WINDOW, "200"),
    ];
    const d = evaluateMarket(
      market(["binance", "okx"]),
      rows(h),
      { ...RULE, minVenues: 1 },
      TEST_POLICY,
      NOW,
    );
    expect(d.outcome).toBe("not_qualified");
    expect(d.venues.map((v) => v.multiple)).toEqual([2, 2]);
  });

  test("each venue is judged against its own baseline", () => {
    const h = [
      ...week("binance", "100"),
      obs("binance", WINDOW, "300"),
      ...week("okx", "1000"),
      obs("okx", WINDOW, "300"),
    ];
    const d = evaluateMarket(
      market(["binance", "okx"]),
      rows(h),
      { ...RULE, minVenues: 2 },
      TEST_POLICY,
      NOW,
    );
    expect(d.venues.map((v) => [v.venue, v.multiple])).toEqual([
      ["binance", 3],
      ["okx", 0.3],
    ]);
    expect(d.outcome).toBe("not_qualified");
  });

  test("confluence needs minVenues qualifying venues", () => {
    const h = [
      ...week("binance", "100"),
      obs("binance", WINDOW, "300"),
      ...week("okx", "100"),
      obs("okx", WINDOW, "500"),
    ];
    const d = evaluateMarket(
      market(["binance", "okx"]),
      rows(h),
      { ...RULE, minVenues: 2 },
      TEST_POLICY,
      NOW,
    );
    expect(d.outcome).toBe("qualified");
    expect(d.qualifyingVenues).toBe(2);
  });

  test("when a blocked venue could change the answer, the market is suppressed with the most severe reason", () => {
    const h = [
      ...week("binance", "100"),
      obs("binance", WINDOW, "500"),
      ...week("okx", "100"),
      obs("okx", WINDOW, "500", { quality: "stale" }),
      ...week("bybit", "100"),
      obs("bybit", WINDOW, "500", { complete: false }),
    ];
    const d = evaluateMarket(
      market(["binance", "okx", "bybit"]),
      rows(h),
      { ...RULE, minVenues: 2 },
      TEST_POLICY,
      NOW,
    );
    expect(d.outcome).toBe("suppressed");
    expect(d.reason).toBe("incomplete"); // incomplete ranks above stale
    expect(d.blockedVenues).toBe(2);
  });

  test("enough venues qualified on their own evidence: qualified, with blocked venues disclosed", () => {
    const h = [
      ...week("binance", "100"),
      obs("binance", WINDOW, "500"),
      ...week("okx", "100"),
      obs("okx", WINDOW, "500", { quality: "stale" }),
    ];
    const d = evaluateMarket(market(["binance", "okx"]), rows(h), RULE, TEST_POLICY, NOW);
    expect(d.outcome).toBe("qualified");
    expect(d.venues.find((v) => v.venue === "okx")?.state).toBe("stale");
  });

  test("a spot market never reads perpetual observations", () => {
    const perp = [
      ...week("binance", "100", WINDOW, { productType: "linear_perpetual" }),
      obs("binance", WINDOW, "900", { productType: "linear_perpetual" }),
    ];
    const d = evaluateMarket(market(["binance"], "spot"), rows(perp), RULE, TEST_POLICY, NOW);
    expect(d.reason).toBe("missing");
  });
});

describe("lifecycle: dedupe, sustained bursts, cooldown, expiry, invalidation", () => {
  const qualified = (start = WINDOW) =>
    evaluateMarket(
      market(),
      rows([...week("binance", "100", start), obs("binance", start, "500")]),
      RULE,
      TEST_POLICY,
      start + T5 + 1000,
      start,
    );
  const below = (start = WINDOW) =>
    evaluateMarket(
      market(),
      rows([...week("binance", "100", start), obs("binance", start, "120")]),
      RULE,
      TEST_POLICY,
      start + T5 + 1000,
      start,
    );
  const stale = (start = WINDOW) =>
    evaluateMarket(
      market(),
      rows([...week("binance", "100", start), obs("binance", start, "500", { quality: "stale" })]),
      RULE,
      TEST_POLICY,
      start + T5 + 1000,
      start,
    );
  const none = { open: null, lastClosedAtMs: null };

  test("dedupe key: deterministic, and different for any identity component", async () => {
    const k = await dedupeKey("r", "spot:BTC/USDT", "5m", WINDOW);
    expect(k).toMatch(/^vie1:[0-9a-f]{64}$/);
    expect(await dedupeKey("r", "spot:BTC/USDT", "5m", WINDOW)).toBe(k);
    const others = await Promise.all([
      dedupeKey("r2", "spot:BTC/USDT", "5m", WINDOW),
      dedupeKey("r", "linear_perpetual:BTC/USDT", "5m", WINDOW),
      dedupeKey("r", "spot:BTC/USDT", "15m", WINDOW),
      dedupeKey("r", "spot:BTC/USDT", "5m", WINDOW + T5),
    ]);
    expect(new Set([k, ...others]).size).toBe(5);
  });

  test("first qualified window opens an episode that expires expiryMinutes after the window", async () => {
    const l = await decideLifecycle(qualified(), RULE, "spot:BTC/USDT", none, WINDOW + T5 + 1000);
    expect(l.outcome).toBe("opened");
    expect(l.action).toMatchObject({ kind: "open", expiresAtMs: WINDOW + T5 + 30 * 60_000 });
  });

  const open = {
    id: "e1",
    episodeStartMs: WINDOW,
    lastWindowStartMs: WINDOW,
    expiresAtMs: WINDOW + T5 + 30 * 60_000,
  };

  test("a sustained burst extends the same episode (no new alert)", async () => {
    const next = WINDOW + T5;
    const l = await decideLifecycle(
      qualified(next),
      RULE,
      "spot:BTC/USDT",
      { open, lastClosedAtMs: null },
      next + T5 + 1000,
    );
    expect(l.outcome).toBe("continued");
    expect(l.action).toEqual({
      kind: "extend",
      eventId: "e1",
      expiresAtMs: next + T5 + 30 * 60_000,
    });
  });

  test("re-evaluating an already-applied window is a replay", async () => {
    const l = await decideLifecycle(
      qualified(),
      RULE,
      "spot:BTC/USDT",
      { open, lastClosedAtMs: null },
      WINDOW + T5 + 2000,
    );
    expect(l.outcome).toBe("replayed");
    expect(l.action.kind).toBe("none");
  });

  test("a clean below-threshold window invalidates the open episode", async () => {
    const next = WINDOW + T5;
    const l = await decideLifecycle(
      below(next),
      RULE,
      "spot:BTC/USDT",
      { open, lastClosedAtMs: null },
      next + T5 + 1000,
    );
    expect(l.outcome).toBe("invalidated");
    expect(l.action).toMatchObject({ kind: "invalidate", eventId: "e1" });
  });

  test("a data-suppressed window neither extends nor invalidates", async () => {
    const next = WINDOW + T5;
    const l = await decideLifecycle(
      stale(next),
      RULE,
      "spot:BTC/USDT",
      { open, lastClosedAtMs: null },
      next + T5 + 1000,
    );
    expect(l.outcome).toBe("suppressed_stale");
    expect(l.action.kind).toBe("none");
  });

  test("cooldown: no new episode until cooldownMinutes after the last one closed", async () => {
    const closedAt = WINDOW - 10 * 60_000;
    const inCooldown = await decideLifecycle(
      qualified(),
      RULE,
      "spot:BTC/USDT",
      { open: null, lastClosedAtMs: closedAt },
      WINDOW + T5 + 1000,
    );
    expect(inCooldown.outcome).toBe("suppressed_cooldown");
    const after = WINDOW + 60 * 60_000;
    const later = await decideLifecycle(
      qualified(after),
      RULE,
      "spot:BTC/USDT",
      { open: null, lastClosedAtMs: closedAt },
      after + T5 + 1000,
    );
    expect(later.outcome).toBe("opened");
  });

  test("an open episode past its expiry counts as closed at expiry (and starts the cooldown)", async () => {
    const expired = { ...open, expiresAtMs: WINDOW - 1000 };
    const l = await decideLifecycle(
      qualified(),
      RULE,
      "spot:BTC/USDT",
      { open: expired, lastClosedAtMs: null },
      WINDOW + T5 + 1000,
    );
    expect(l.outcome).toBe("suppressed_cooldown");
    const noCooldown = await decideLifecycle(
      qualified(),
      { ...RULE, cooldownMinutes: 0 },
      "spot:BTC/USDT",
      { open: expired, lastClosedAtMs: null },
      WINDOW + T5 + 1000,
    );
    expect(noCooldown.outcome).toBe("opened");
  });
});

describe("evidence and copy (AC-VIE-06, AC-VIE-16)", () => {
  const d = evaluateMarket(
    market(["binance", "okx"]),
    rows([
      ...week("binance", "100"),
      obs("binance", WINDOW, "450"),
      ...week("okx", "200"),
      obs("okx", WINDOW, "100"),
    ]),
    RULE,
    TEST_POLICY,
    NOW,
  );
  const e = buildEvidence(d, RULE, market(["binance", "okx"]), TEST_POLICY, NOW);

  test("records exact rule ids and versions, windows, inputs, thresholds, gates and invalidation", () => {
    expect(e.signalRule).toMatchObject({
      id: "vie.rvol-7d-mean",
      version: 1,
      statistic: "arithmetic_mean",
      lookbackDays: 7,
      minSamples: 100,
    });
    expect(e.userRule).toMatchObject({ id: RULE.id, version: 1, minMultiple: 3, minVenues: 1 });
    expect(e.currentWindow).toEqual({ startMs: WINDOW, endMs: WINDOW + T5 });
    expect(e.baselineWindow).toEqual({ fromMs: WINDOW - 7 * DAY_MS, toMs: WINDOW });
    expect(
      e.venues.map((v) => [
        v.venue,
        v.currentTurnover,
        v.baselineMean,
        v.multiple,
        v.sampleCount,
        v.quoteCurrency,
      ]),
    ).toEqual([
      ["binance", "450", 100, 4.5, 2016, "USDT"],
      ["okx", "100", 200, 0.5, 2016, "USDT"],
    ]);
    expect(e.venues.every((v) => v.gates.length > 0 && v.sourceTimeMs !== null)).toBe(true);
    expect(e.invalidation.length).toBe(2);
    expect(e.synthetic).toBe(true);
  });

  test("no probability, confidence, return or trade instruction anywhere in the evidence or message", () => {
    const text = JSON.stringify(e) + JSON.stringify(alertMessage(e));
    expect(text).not.toMatch(
      /probab|confiden|likel(y|ihood)|expected return|win rate|hit rate|go long|go short|\bbuy now\b|\bsell now\b|take profit|stop loss/i,
    );
    expect(alertMessage(e).body).toContain(DISCLAIMER);
    expect(alertMessage(e).title.startsWith("[Synthetic] ")).toBe(true);
  });

  test("severity describes the anomaly level only", () => {
    expect(["threshold", "elevated"]).toContain(e.severity);
  });
});

describe("recurrence (AC-VIE-14): distinct episodes, factual outcomes", () => {
  const ep = (id: string, daysAgo: number, over: Partial<PriorEpisode> = {}): PriorEpisode => ({
    id,
    episodeStartMs: WINDOW - daysAgo * DAY_MS,
    lastWindowStartMs: WINDOW - daysAgo * DAY_MS,
    windowCount: 3,
    status: "expired",
    closedAtMs: WINDOW - daysAgo * DAY_MS + 3_600_000,
    peakMultiple: 4.2,
    referenceVenue: "binance",
    firstClose: "100",
    lastClose: "103",
    synthetic: true,
    ...over,
  });

  test("counts episodes in 7/14/30 days, once each, excluding the reference and later ones", () => {
    const r = recurrenceOf(WINDOW, [
      ep("a", 1),
      ep("a", 1),
      ep("b", 6),
      ep("c", 10),
      ep("d", 29),
      ep("e", 40),
      ep("f", -1),
      ep("g", 0),
    ]);
    expect([r.last7Days, r.last14Days, r.last30Days]).toEqual([2, 3, 4]);
    expect(r.previous.map((p) => p.id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("outcome is a measured close-to-close change, or null when unknown — never a probability", () => {
    const r = recurrenceOf(WINDOW, [
      ep("a", 1),
      ep("b", 2, { lastClose: null }),
      ep("c", 3, { firstClose: "0" }),
    ]);
    expect(r.previous[0]!.priceChangePct).toBeCloseTo(3, 9);
    expect(r.previous[1]!.priceChangePct).toBeNull();
    expect(r.previous[2]!.priceChangePct).toBeNull();
    expect(Object.keys(r)).toEqual(["last7Days", "last14Days", "last30Days", "previous"]);
  });
});

describe("in-app delivery (the only approved channel)", () => {
  test("quiet windows, including one that wraps midnight", () => {
    const at = (h: number, m = 0) => Date.UTC(2026, 0, 1, h, m);
    expect(inQuietWindow(at(23, 30), 22 * 60, 6 * 60)).toBe(true);
    expect(inQuietWindow(at(5, 59), 22 * 60, 6 * 60)).toBe(true);
    expect(inQuietWindow(at(6, 0), 22 * 60, 6 * 60)).toBe(false);
    expect(inQuietWindow(at(13), 12 * 60, 14 * 60)).toBe(true);
    expect(inQuietWindow(at(13), null, null)).toBe(false);
  });

  test("verdict order: disabled, expired, closed, quiet, deliver", () => {
    const base = {
      nowMs: NOW,
      eventStatus: "open" as const,
      expiresAtMs: NOW + 1,
      ruleEnabled: true,
      quietStartMinute: null,
      quietEndMinute: null,
    };
    expect(deliveryVerdict(base)).toEqual({ kind: "deliver" });
    expect(deliveryVerdict({ ...base, ruleEnabled: false })).toEqual({
      kind: "suppress",
      reason: "rule_disabled",
    });
    expect(deliveryVerdict({ ...base, expiresAtMs: NOW })).toEqual({
      kind: "suppress",
      reason: "expired",
    });
    expect(deliveryVerdict({ ...base, eventStatus: "invalidated" })).toEqual({
      kind: "suppress",
      reason: "event_closed",
    });
    expect(deliveryVerdict({ ...base, quietStartMinute: 0, quietEndMinute: 1439 })).toEqual({
      kind: "suppress",
      reason: "quiet_window",
    });
  });

  test("bounded exponential backoff", () => {
    expect(MAX_ATTEMPTS).toBe(5);
    expect([1, 2, 3, 4].map(backoffMs)).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(backoffMs(50)).toBe(30 * 60_000);
  });
});
