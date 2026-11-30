/**
 * FFB-105 AC-7, AC-8, AC-9, AC-12 — turnover, notional, currency conversion, inversion,
 * precision/tick/step, sessions and timezones, effective-dated contracts, expiry/roll.
 * Expected values were computed independently with Python's decimal module.
 */
import { describe, expect, test } from "bun:test";

import {
  activeContract,
  assertSameUnit,
  brokerLotNotional,
  convertMoney,
  floorQuantity,
  futuresNotional,
  invertQuote,
  isOnTick,
  quantityProblems,
  rollBoundaries,
  sessionPhaseProblems,
  spotQuoteTurnover,
  tradingDay,
  type FxRate,
  type RollPolicy,
} from "../../src/lib/mavi/conversions";
import {
  add,
  divideToScale,
  floorToStep,
  isMultipleOf,
  subtract,
} from "../../src/lib/mavi/decimalMath";
import {
  defineMaviInstrument,
  MaviRegistry,
  UnsupportedMaviContract,
  type MaviInstrument,
  type MaviInstrumentInput,
} from "../../src/lib/mavi/instrument";
import { buildObservation, type ObservationInput } from "../../src/lib/mavi/measures";
import { compareDecimal, decimal } from "../../src/lib/vie/decimal";
import {
  ALL_FIXTURES,
  BROKER_EURUSD,
  BROKER_XAUUSD_V1,
  d,
  E6_DEC26,
  GC_DEC26,
  GC_FEB27,
  MGC_DEC26,
  SI_DEC26,
  SIL_DEC26,
  T0,
  XAU_CHANGE_MS,
} from "./fixtures";

const registry = new MaviRegistry(ALL_FIXTURES);

/** A synthetic venue-spot EURUSD that publishes executed base quantity (for AC-7). */
const VENUE_EURUSD: MaviInstrument = (() => {
  const { id: _i, contractVersion: _c, ...b } = BROKER_EURUSD;
  const input: MaviInstrumentInput = {
    ...structuredClone(b),
    sourceId: "synthetic_clob",
    providerId: "synthetic:clob",
    venueId: "synthetic-clob",
    venueKind: "venue",
    productType: "venue_spot",
    contractType: "spot",
    broker: null,
    quantity: {
      ...structuredClone(b.quantity),
      unit: "base_units",
      max: null,
      min: { value: d("1000"), provenance: "synthetic", ref: "x" },
      step: { value: d("1000"), provenance: "synthetic", ref: "x" },
    },
    specVersion: "synthetic-clob-eurusd-v1",
  } as MaviInstrumentInput;
  return defineMaviInstrument(input);
})();

function executed(value: string, unit: "base_units" | "lots" = "base_units") {
  const i: ObservationInput = {
    measureType: "EXECUTED_TRADE_VOLUME",
    instrumentId: VENUE_EURUSD.id,
    sourceId: VENUE_EURUSD.sourceId,
    providerId: VENUE_EURUSD.providerId,
    venueId: VENUE_EURUSD.venueId,
    productType: "venue_spot",
    sourceField: "qty",
    semanticsBasis: "source_documented",
    window: { kind: "interval", startMs: T0, endMs: T0 + 60_000 },
    value: d(value),
    state: "measured",
    unit,
    notionalCurrency: null,
    contractMultiplier: null,
    side: {
      aggressorAvailable: false,
      classification: "none",
      evidenceRef: null,
      buy: null,
      sell: null,
    },
    timestamps: {
      eventMs: T0 + 60_000,
      providerSendMs: null,
      receiveMs: T0 + 60_100,
      processedMs: null,
      quality: "exchange_event",
    },
    coverage: { expected: null, received: null },
    freshness: { delayMs: 100, maxAgeMs: 600_000 },
    licence: { status: "synthetic_only", entitlementId: "s" },
    sourceVersion: "v",
  };
  const r = buildObservation(i, VENUE_EURUSD, T0 + 120_000);
  if (!r.ok) throw new Error(r.reasons.join("; "));
  return r.observation;
}

describe("AC-7: spot quote turnover = executed base quantity × trade price", () => {
  test("2,500,000 EUR at 1.08345 = 2,708,625 USD", () => {
    expect(spotQuoteTurnover(executed("2500000"), VENUE_EURUSD, d("1.08345"))).toEqual({
      amount: d("2708625"),
      currency: "USD",
      basis: "synthetic_metadata",
    });
  });
  test("tick activity, quote activity or non-base units have no turnover", () => {
    const ticks = {
      ...executed("5"),
      measureType: "BROKER_TICK_ACTIVITY" as const,
      unit: "tick_count" as const,
    };
    expect(() => spotQuoteTurnover(ticks, VENUE_EURUSD, d("1.08"))).toThrow(
      "is not executed quantity",
    );
    const quotes = {
      ...executed("5"),
      measureType: "QUOTE_ACTIVITY" as const,
      unit: "quote_update_count" as const,
    };
    expect(() => spotQuoteTurnover(quotes, VENUE_EURUSD, d("1.08"))).toThrow(
      "is not executed quantity",
    );
    expect(() =>
      spotQuoteTurnover({ ...executed("5"), unit: "lots" }, VENUE_EURUSD, d("1.08")),
    ).toThrow("needs base units");
    expect(() =>
      spotQuoteTurnover(
        { ...executed("5"), state: "missing", value: null },
        VENUE_EURUSD,
        d("1.08"),
      ),
    ).toThrow("observation is missing");
    expect(() => spotQuoteTurnover(executed("5"), GC_DEC26, d("1.08"))).toThrow(
      "spot instruments only",
    );
  });
});

describe("AC-8: futures notional uses the dated multiplier, quotation and settlement currency", () => {
  test.each([
    ["6E", E6_DEC26, "3", "1.08345", "406293.75"],
    ["GC", GC_DEC26, "2", "2650.4", "530080"],
    ["MGC", MGC_DEC26, "7", "2650.4", "185528"],
    ["SI", SI_DEC26, "4", "31.215", "624300"],
    ["SIL", SIL_DEC26, "3", "31.215", "93645"],
  ])("%s", (_root, inst, contracts, price, expected) => {
    const n = futuresNotional(d(contracts), inst, d(price));
    expect(n.amount).toBe(d(expected));
    expect(n.currency).toBe("USD");
    // FFB-106: contract size and quotation are verified on CME's specification page.
    expect(n.basis).toBe("verified");
  });
  test("GC and MGC differ only by multiplier (100 vs 10 oz); SI vs SIL by 5000 vs 1000", () => {
    const gc = futuresNotional(d("1"), GC_DEC26, d("2000")).amount;
    const mgc = futuresNotional(d("10"), MGC_DEC26, d("2000")).amount;
    expect(gc).toBe(mgc);
    expect(futuresNotional(d("1"), SI_DEC26, d("30")).amount).toBe(
      futuresNotional(d("5"), SIL_DEC26, d("30")).amount,
    );
  });
  test("inverse/unsupported futures, quanto settlement and non-futures fail closed", () => {
    const { id: _i, contractVersion: _c, ...b } = GC_DEC26;
    const inverse = defineMaviInstrument({
      ...structuredClone(b),
      contractType: "unsupported",
      specVersion: "inv",
    } as MaviInstrumentInput);
    expect(() => futuresNotional(d("1"), inverse, d("2000"))).toThrow(UnsupportedMaviContract);
    const quanto = defineMaviInstrument({
      ...structuredClone(b),
      settlementCurrency: "EUR",
      specVersion: "quanto",
    } as MaviInstrumentInput);
    expect(() => futuresNotional(d("1"), quanto, d("2000"))).toThrow("settlement currency differs");
    expect(() => futuresNotional(d("1"), BROKER_EURUSD, d("1.1"))).toThrow("futures only");
    expect(() => futuresNotional(d("-1"), GC_DEC26, d("1"))).toThrow("negative");
  });
});

describe("currency conversion: explicit pair, direction and timestamp", () => {
  const at = Date.UTC(2026, 10, 2, 15, 0);
  const rate: FxRate = {
    from: "EUR",
    to: "USD",
    value: d("1.08345"),
    asOfMs: at - 30_000,
    source: "fixture EURUSD mid",
  };
  test("530,080 USD → EUR at EURUSD 1.08345 (inverted at 10 dp) = 489,251.93 EUR", () => {
    const r = convertMoney(
      { amount: d("530080"), currency: "USD", basis: "verified" },
      "EUR",
      rate,
      at,
      {
        maxSkewMs: 60_000,
        rateScale: 10,
        amountScale: 2,
      },
    );
    expect(r.amount).toBe(d("489251.93"));
    expect(r.rate.applied).toBe(d("0.9229775255"));
    expect(r.rate.asOfMs).toBe(at - 30_000);
  });
  test("a rate too far from the amount's time, for the wrong pair, or for the same currency is refused", () => {
    const usd = { amount: d("1"), currency: "USD", basis: "verified" as const };
    const opts = { maxSkewMs: 60_000, rateScale: 10, amountScale: 2 };
    expect(() => convertMoney(usd, "EUR", { ...rate, asOfMs: at - 3_600_000 }, at, opts)).toThrow(
      "outside ±60000ms",
    );
    expect(() => convertMoney(usd, "JPY", rate, at, opts)).toThrow("does not convert USD->JPY");
    expect(() => convertMoney(usd, "USD", rate, at, opts)).toThrow("same currency");
    expect(() => convertMoney(usd, "EUR", { ...rate, value: d("0") }, at, opts)).toThrow(
      "positive",
    );
  });
  test("quote inversion: USDJPY 155.25 → 0.006441224 USD per JPY (9 dp, half-even)", () => {
    expect(invertQuote(d("155.25"), 9)).toBe(d("0.006441224"));
    expect(() => invertQuote(d("0"), 9)).toThrow();
  });
});

describe("AC-9: effective-dated broker contract change", () => {
  test("2 lots of broker XAUUSD at 2,650.45: 530,090 USD before the change, 53,009 after", () => {
    const before = registry.resolve(BROKER_XAUUSD_V1.id, XAU_CHANGE_MS - 1)!;
    const after = registry.resolve(BROKER_XAUUSD_V1.id, XAU_CHANGE_MS)!;
    expect(brokerLotNotional(d("2"), before, d("2650.45")).amount).toBe(d("530090"));
    expect(brokerLotNotional(d("2"), after, d("2650.45")).amount).toBe(d("53009"));
    expect(brokerLotNotional(d("2"), after, d("2650.45")).basis).toBe("synthetic_metadata");
  });
  test("an exchange multiplier never applies to a broker instrument", () => {
    expect(() => brokerLotNotional(d("1"), GC_DEC26, d("2000"))).toThrow(
      "broker lot instruments only",
    );
  });
});

describe("precision, tick and quantity step", () => {
  test("prices must sit on the tick grid", () => {
    expect(isOnTick(d("1.08345"), BROKER_EURUSD)).toBe(true);
    expect(isOnTick(d("1.083455"), BROKER_EURUSD)).toBe(false);
    expect(isOnTick(d("2650.4"), GC_DEC26)).toBe(true);
    expect(isOnTick(d("2650.45"), GC_DEC26)).toBe(false);
    expect(isOnTick(d("31.215"), SI_DEC26)).toBe(true);
    expect(isOnTick(d("31.217"), SI_DEC26)).toBe(false);
  });
  test("quantities: min, max and step are checked, and never rounded up", () => {
    expect(quantityProblems(d("0.015"), BROKER_EURUSD)).toEqual(["not a multiple of step 0.01"]);
    expect(quantityProblems(d("0.005"), BROKER_EURUSD)).toEqual([
      "below minimum 0.01",
      "not a multiple of step 0.01",
    ]);
    expect(quantityProblems(d("60"), BROKER_EURUSD)).toEqual(["above maximum 50"]);
    expect(floorQuantity(d("0.019"), BROKER_EURUSD)).toBe(d("0.01"));
  });
  test("raw quantities in different units are not compared", () => {
    expect(() => assertSameUnit({ unit: "contracts" }, { unit: "lots" })).toThrow(
      "cannot compare contracts with lots",
    );
  });
});

describe("sessions and timezones (DST-aware)", () => {
  const ny = BROKER_EURUSD.session.value;
  const chicago = GC_DEC26.session.value;
  test("the NY 17:00 FX roll moves with DST", () => {
    // Winter (EST, UTC-5): 21:59Z is 16:59 → same day; 22:00Z is 17:00 → next session.
    expect(tradingDay(Date.UTC(2026, 1, 3, 21, 59), ny)).toBe("2026-02-03");
    expect(tradingDay(Date.UTC(2026, 1, 3, 22, 0), ny)).toBe("2026-02-04");
    // Summer (EDT, UTC-4): the roll is at 21:00Z.
    expect(tradingDay(Date.UTC(2026, 6, 7, 20, 59), ny)).toBe("2026-07-07");
    expect(tradingDay(Date.UTC(2026, 6, 7, 21, 0), ny)).toBe("2026-07-08");
  });
  test("a Chicago-17:00 session boundary differs from the NY one by an hour", () => {
    // 22:30Z in winter: 17:30 NY (next FX day) but 16:30 Chicago (same exchange day).
    const t = Date.UTC(2026, 1, 3, 22, 30);
    expect(tradingDay(t, ny)).toBe("2026-02-04");
    expect(tradingDay(t, chicago)).toBe("2026-02-03");
  });
  test("windows on different session calendars or at different phases are not comparable", () => {
    const w = (h: number) => ({
      startMs: Date.UTC(2026, 1, 3, h),
      endMs: Date.UTC(2026, 1, 3, h) + 3_600_000,
    });
    expect(sessionPhaseProblems(w(14), w(14), ny, chicago)).toEqual([
      "different session calendars",
    ]);
    expect(sessionPhaseProblems(w(14), w(15), ny, ny)).toEqual(["different time of trading day"]);
    expect(
      sessionPhaseProblems(w(14), { startMs: w(14).startMs, endMs: w(14).endMs + 1 }, ny, ny),
    ).toEqual(["different window durations"]);
    expect(sessionPhaseProblems(w(14), w(14), ny, ny)).toEqual([]);
  });
});

describe("futures expiry and roll (dates derived from CME rules; holidays not modelled)", () => {
  const policy: RollPolicy = {
    daysBeforeLastTrade: 3,
    provenance: "synthetic",
    ref: "illustrative",
  };
  test("the active contract changes at the roll boundary, not at expiry", () => {
    const [boundary] = rollBoundaries([GC_FEB27, GC_DEC26], policy);
    // GC Dec-26 last trade 29 Dec 2026 12:30 CT (18:30Z, per the CME rule) minus 3 days.
    expect(boundary).toBe(Date.parse("2026-12-26T18:30:00Z"));
    expect(activeContract([GC_DEC26, GC_FEB27], boundary! - 1, policy).id).toBe(GC_DEC26.id);
    expect(activeContract([GC_DEC26, GC_FEB27], boundary!, policy).id).toBe(GC_FEB27.id);
  });
  test("chains cannot mix products; nothing is active after the last contract", () => {
    expect(() => activeContract([GC_DEC26, MGC_DEC26], T0, policy)).toThrow(
      "one venue and one product root",
    );
    expect(() => activeContract([GC_DEC26, BROKER_EURUSD], T0, policy)).toThrow("non-future");
    expect(() =>
      activeContract([GC_DEC26, GC_FEB27], Date.parse("2027-03-01T00:00:00Z"), policy),
    ).toThrow("no listed contract");
  });
});

describe("property checks (deterministic pseudo-random)", () => {
  let seed = 42;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const dec = (maxInt: number, dp: number) =>
    decimal((Math.floor(rnd() * maxInt) + 1 + Math.floor(rnd() * 10 ** dp) / 10 ** dp).toFixed(dp));

  test("divideToScale: |a/b·b − a| ≤ b·10^-scale", () => {
    for (let k = 0; k < 300; k += 1) {
      const a = dec(100000, 5);
      const b = dec(5000, 4);
      const q = divideToScale(a, b, 8);
      const back = decimal((Number(q) * Number(b)).toFixed(10));
      expect(Math.abs(Number(subtract(back, a)))).toBeLessThanOrEqual(Number(b) * 1e-8 + 1e-9);
    }
  });
  test("double inversion returns the price within the inversion scale", () => {
    for (let k = 0; k < 300; k += 1) {
      const p = dec(3000, 3);
      const back = invertQuote(invertQuote(p, 15), 3);
      expect(Math.abs(Number(subtract(back, p)))).toBeLessThanOrEqual(0.001);
    }
  });
  test("floorToStep: a multiple of the step, ≤ value, within one step", () => {
    for (let k = 0; k < 300; k += 1) {
      const v = dec(1000, 4);
      const step = [d("0.01"), d("0.001"), d("0.1"), d("1")][k % 4]!;
      const f = floorToStep(v, step);
      expect(isMultipleOf(f, step)).toBe(true);
      expect(compareDecimal(f, v)).toBeLessThanOrEqual(0);
      expect(compareDecimal(add(f, step), v)).toBe(1);
    }
  });
});
