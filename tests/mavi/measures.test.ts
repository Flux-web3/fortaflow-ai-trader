/**
 * FFB-105 AC-1, AC-2, AC-4, AC-5, AC-6, AC-11 — typed observations, MT5 semantics,
 * missing ≠ zero, side semantics, quality states through storage/engine/display.
 */
import { describe, expect, test } from "bun:test";

import type { MaviInstrument } from "../../src/lib/mavi/instrument";
import {
  buildObservation,
  comparabilityProblems,
  describeObservation,
  fromStored,
  MEASURE_DEFINITIONS,
  MEASURE_TYPES,
  OBSERVATION_STATES,
  toEngineValue,
  toStored,
  type MaviObservation,
  type ObservationInput,
} from "../../src/lib/mavi/measures";
import {
  BROKER_EURUSD,
  BROKER_XAGUSD,
  BROKER_XAUUSD_V2,
  d,
  GC_DEC26,
  MGC_DEC26,
  SWFX_XAUUSD,
  T0,
} from "./fixtures";

const MIN = 60_000;
const W = { kind: "interval" as const, startMs: T0, endMs: T0 + MIN };
const NOW = T0 + 2 * MIN;

function input(inst: MaviInstrument, over: Partial<ObservationInput> = {}): ObservationInput {
  return {
    measureType: "BROKER_TICK_ACTIVITY",
    instrumentId: inst.id,
    sourceId: inst.sourceId,
    providerId: inst.providerId,
    venueId: inst.venueId,
    productType: inst.productType,
    sourceField: "tick_volume",
    semanticsBasis: "source_documented",
    window: W,
    value: d("42"),
    state: "measured",
    unit: "tick_count",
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
      eventMs: T0 + MIN,
      providerSendMs: null,
      receiveMs: T0 + MIN + 500,
      processedMs: null,
      quality: "provider_send",
    },
    coverage: { expected: null, received: null },
    freshness: { delayMs: 500, maxAgeMs: 10 * MIN },
    licence: { status: "synthetic_only", entitlementId: "ent-synthetic" },
    sourceVersion: "mt5-build-fixture",
    ...over,
  };
}
const futuresInput = (over: Partial<ObservationInput> = {}): ObservationInput =>
  input(GC_DEC26, {
    measureType: "EXECUTED_TRADE_VOLUME",
    sourceField: "volume",
    unit: "contracts",
    contractMultiplier: GC_DEC26.contractSize.value,
    value: d("1250"),
    timestamps: {
      eventMs: T0 + MIN,
      providerSendMs: null,
      receiveMs: T0 + MIN + 80,
      processedMs: null,
      quality: "exchange_event",
    },
    ...over,
  });

const ok = (i: ObservationInput, inst: MaviInstrument, now = NOW): MaviObservation => {
  const r = buildObservation(i, inst, now);
  if (!r.ok) throw new Error(r.reasons.join("; "));
  return r.observation;
};
const reasons = (i: ObservationInput, inst: MaviInstrument, now = NOW): string => {
  const r = buildObservation(i, inst, now);
  if (r.ok) throw new Error("expected rejection");
  return r.reasons.join("; ");
};

describe("AC-1/AC-2: typed measures only", () => {
  test("seven distinct, documented measure types", () => {
    expect(MEASURE_TYPES).toEqual([
      "EXECUTED_TRADE_VOLUME",
      "VENUE_TRADE_FLOW",
      "BROKER_TICK_ACTIVITY",
      "QUOTE_ACTIVITY",
      "ORDER_BOOK_DEPTH",
      "OPEN_INTEREST",
      "AGGREGATED_TURNOVER",
    ]);
    expect(new Set(MEASURE_TYPES.map((m) => MEASURE_DEFINITIONS[m].meaning)).size).toBe(7);
    for (const m of MEASURE_TYPES)
      expect(MEASURE_DEFINITIONS[m].permittedInterpretation.length).toBeGreaterThan(20);
  });

  test("an untyped/generic 'volume' observation is rejected", () => {
    for (const t of ["VOLUME", "volume", "", "TICK_VOLUME", "EXECUTED"]) {
      expect(reasons(input(BROKER_EURUSD, { measureType: t as never }), BROKER_EURUSD)).toContain(
        "untyped or unknown measure",
      );
    }
  });

  test("units are per measure type; malformed units are refused", () => {
    expect(reasons(input(BROKER_EURUSD, { unit: "base_units" }), BROKER_EURUSD)).toContain(
      "cannot be expressed in base_units",
    );
    expect(reasons(input(BROKER_EURUSD, { unit: "oz" as never }), BROKER_EURUSD)).toContain(
      "cannot be expressed in oz",
    );
    expect(
      reasons(
        futuresInput({
          measureType: "AGGREGATED_TURNOVER",
          unit: "notional",
          notionalCurrency: null,
        }),
        GC_DEC26,
      ),
    ).toContain("must name its notional currency");
  });

  test("measures only apply to their product types", () => {
    expect(
      reasons(futuresInput({ measureType: "BROKER_TICK_ACTIVITY", unit: "tick_count" }), GC_DEC26),
    ).toContain("BROKER_TICK_ACTIVITY does not apply to futures");
    expect(
      reasons(
        input(BROKER_EURUSD, {
          measureType: "OPEN_INTEREST",
          unit: "contracts",
          window: { kind: "point", atMs: T0 },
        }),
        BROKER_EURUSD,
      ),
    ).toContain("OPEN_INTEREST does not apply to broker_cfd");
  });

  test("open interest and depth are point-in-time; flows are intervals", () => {
    expect(reasons(futuresInput({ measureType: "OPEN_INTEREST" }), GC_DEC26)).toContain(
      "point-in-time measure",
    );
    expect(
      ok(
        futuresInput({ measureType: "OPEN_INTEREST", window: { kind: "point", atMs: T0 + MIN } }),
        GC_DEC26,
      ).measureType,
    ).toBe("OPEN_INTEREST");
  });
});

describe("AC-3: identity preserved, never reassigned", () => {
  test("wrong instrument, product, provider or venue is rejected", () => {
    expect(reasons(input(BROKER_EURUSD), BROKER_XAGUSD)).toContain("instrument id does not match");
    expect(reasons(futuresInput({ venueId: "cme" }), GC_DEC26)).toContain(
      "venue id does not match",
    );
    expect(reasons(futuresInput({ productType: "broker_cfd" }), GC_DEC26)).toContain(
      "product type does not match",
    );
    expect(reasons(futuresInput({ providerId: "other" }), GC_DEC26)).toContain(
      "provider id does not match",
    );
  });
  test("a contract count must carry the multiplier of the version in effect", () => {
    expect(reasons(futuresInput({ contractMultiplier: null }), GC_DEC26)).toContain(
      "needs the contract multiplier",
    );
    expect(
      reasons(futuresInput({ contractMultiplier: MGC_DEC26.contractSize.value }), GC_DEC26),
    ).toContain("multiplier differs");
  });
});

describe("AC-4/AC-5: MT5 tick_volume and real_volume stay separate", () => {
  test("tick_volume is broker tick activity only", () => {
    expect(ok(input(BROKER_EURUSD), BROKER_EURUSD).measureType).toBe("BROKER_TICK_ACTIVITY");
    expect(
      reasons(
        input(BROKER_EURUSD, { measureType: "EXECUTED_TRADE_VOLUME", unit: "lots" }),
        BROKER_EURUSD,
      ),
    ).toContain("tick_volume is a price-update count");
  });
  test("real_volume is not executed quantity until validated for broker × symbol × timeframe", () => {
    const rv = input(BROKER_XAUUSD_V2, {
      measureType: "EXECUTED_TRADE_VOLUME",
      sourceField: "real_volume",
      unit: "lots",
      from: undefined,
    } as Partial<ObservationInput>);
    rv.timestamps = { ...rv.timestamps };
    const atV2 = NOW + 200 * 86_400_000;
    const late = {
      ...rv,
      window: { kind: "interval" as const, startMs: atV2, endMs: atV2 + MIN },
      timestamps: { ...rv.timestamps, receiveMs: atV2 + MIN },
    };
    expect(reasons(late, BROKER_XAUUSD_V2, atV2 + 2 * MIN)).toContain(
      "not executed quantity until validated",
    );
    expect(
      ok({ ...late, semanticsBasis: "validated_fixture" }, BROKER_XAUUSD_V2, atV2 + 2 * MIN)
        .sourceField,
    ).toBe("real_volume");
    expect(
      reasons(
        { ...late, measureType: "BROKER_TICK_ACTIVITY", unit: "tick_count" },
        BROKER_XAUUSD_V2,
        atV2 + 2 * MIN,
      ),
    ).toContain("real_volume is not tick activity");
  });
  test("tick activity is a broker-feed measure only", () => {
    const swfxTicks = input(SWFX_XAUUSD, {
      licence: { status: "approved_personal", entitlementId: "e1" },
    });
    expect(reasons(swfxTicks, SWFX_XAUUSD)).toContain(
      "BROKER_TICK_ACTIVITY does not apply to venue_spot",
    );
  });
});

describe("AC-5/AC-11: missing is never zero; states stay distinct", () => {
  test("a zero must be source-asserted (measured_zero); measured with 0 is refused", () => {
    expect(reasons(input(BROKER_EURUSD, { value: d("0") }), BROKER_EURUSD)).toContain(
      "must be stated as measured_zero",
    );
    expect(
      ok(input(BROKER_EURUSD, { value: d("0"), state: "measured_zero" }), BROKER_EURUSD).state,
    ).toBe("measured_zero");
  });
  test("missing / unavailable / invalid carry no value; measured needs one", () => {
    expect(reasons(input(BROKER_EURUSD, { state: "missing" }), BROKER_EURUSD)).toContain(
      "missing must not carry a value",
    );
    expect(
      reasons(input(BROKER_EURUSD, { state: "unavailable", value: d("0") }), BROKER_EURUSD),
    ).toContain("must not carry a value");
    expect(reasons(input(BROKER_EURUSD, { value: null }), BROKER_EURUSD)).toContain(
      "measured requires a value",
    );
    expect(
      ok(input(BROKER_EURUSD, { state: "missing", value: null }), BROKER_EURUSD).value,
    ).toBeNull();
  });
  test("negative or non-decimal values are refused", () => {
    expect(reasons(input(BROKER_EURUSD, { value: d("-1") }), BROKER_EURUSD)).toContain("negative");
    expect(reasons(input(BROKER_EURUSD, { value: "4e2" as never }), BROKER_EURUSD)).toContain(
      "not a decimal",
    );
  });
  test("incomplete coverage downgrades to partial; age beyond the limit to stale", () => {
    expect(
      ok(input(BROKER_EURUSD, { coverage: { expected: 60, received: 45 } }), BROKER_EURUSD).state,
    ).toBe("partial");
    expect(ok(input(BROKER_EURUSD), BROKER_EURUSD, T0 + 30 * MIN).state).toBe("stale");
  });

  const all: MaviObservation[] = [
    ok(input(BROKER_EURUSD), BROKER_EURUSD),
    ok(input(BROKER_EURUSD, { value: d("0"), state: "measured_zero" }), BROKER_EURUSD),
    ok(input(BROKER_EURUSD, { state: "missing", value: null }), BROKER_EURUSD),
    ok(input(BROKER_EURUSD, { state: "unavailable", value: null }), BROKER_EURUSD),
    ok(input(BROKER_EURUSD), BROKER_EURUSD, T0 + 30 * MIN),
    ok(input(BROKER_EURUSD, { state: "invalid", value: null }), BROKER_EURUSD),
    ok(input(BROKER_EURUSD, { coverage: { expected: 60, received: 45 } }), BROKER_EURUSD),
  ];

  test("all seven states are produced", () => {
    expect(all.map((o) => o.state)).toEqual([
      "measured",
      "measured_zero",
      "missing",
      "unavailable",
      "stale",
      "invalid",
      "partial",
    ]);
    expect([...OBSERVATION_STATES].sort()).toEqual([...new Set(all.map((o) => o.state))].sort());
  });

  test("storage boundary: lossless round trip, null stays null, 0 stays '0'", () => {
    for (const o of all) expect(fromStored(toStored(o))).toEqual(o);
    expect(fromStored(toStored(all[2]!)).value).toBeNull();
    expect(fromStored(toStored(all[1]!)).value).toBe(d("0"));
    expect(() => fromStored(JSON.stringify({ ...all[0], schemaVersion: "mavi-obs-0" }))).toThrow(
      "unsupported observation schema",
    );
    expect(() => fromStored(JSON.stringify({ ...all[0], state: "zero" }))).toThrow("unknown state");
  });

  test("engine boundary: only measured and measured_zero become numbers; nothing becomes 0", () => {
    const e = all.map(toEngineValue);
    expect(e[0]).toEqual({ usable: true, value: 42, state: "measured" });
    expect(e[1]).toEqual({ usable: true, value: 0, state: "measured_zero" });
    for (const x of e.slice(2)) {
      expect(x.usable).toBe(false);
      expect("value" in x).toBe(false);
    }
    expect(e.slice(2).map((x) => x.state)).toEqual([
      "missing",
      "unavailable",
      "stale",
      "invalid",
      "partial",
    ]);
  });

  test("display/API boundary: each state reads differently and labels the measure", () => {
    const labels = all.map(describeObservation);
    expect(new Set(labels).size).toBe(7);
    expect(labels[0]).toBe("Broker tick activity (proxy) · broker:example (mt5): 42 ticks");
    expect(labels[1]).toContain("0 ticks (source reports none)");
    expect(labels[2]).toContain("missing");
    expect(labels[3]).toContain("not provided by this source");
    expect(labels[4]).toContain("stale");
    for (const l of labels) expect(l).not.toMatch(/executed/i);
  });
});

describe("AC-6: buy/sell is not aggressor side without evidence", () => {
  const sided = (
    side: ObservationInput["side"],
    basis: ObservationInput["semanticsBasis"] = "source_documented",
  ) =>
    futuresInput({
      side,
      semanticsBasis: basis,
      measureType: "VENUE_TRADE_FLOW",
      unit: "base_units",
      contractMultiplier: null,
    });
  test("buy/sell values without a classification are refused", () => {
    expect(
      reasons(
        sided({
          aggressorAvailable: false,
          classification: "none",
          evidenceRef: null,
          buy: d("5"),
          sell: d("3"),
        }),
        GC_DEC26,
      ),
    ).toContain("without a side classification");
  });
  test("a documented field needs evidence, and fixture validation before it counts as aggressor", () => {
    expect(
      reasons(
        sided({
          aggressorAvailable: false,
          classification: "documented_source_field",
          evidenceRef: null,
          buy: d("5"),
          sell: d("3"),
        }),
        GC_DEC26,
      ),
    ).toContain("not aggressor side without documented source semantics");
    expect(
      reasons(
        sided({
          aggressorAvailable: true,
          classification: "documented_source_field",
          evidenceRef: "doc#side",
          buy: d("5"),
          sell: d("3"),
        }),
        GC_DEC26,
      ),
    ).toContain("requires fixture validation");
    expect(
      ok(
        sided(
          {
            aggressorAvailable: true,
            classification: "documented_source_field",
            evidenceRef: "doc#side",
            buy: d("5"),
            sell: d("3"),
          },
          "validated_fixture",
        ),
        GC_DEC26,
      ).side.aggressorAvailable,
    ).toBe(true);
    expect(
      ok(
        sided({
          aggressorAvailable: true,
          classification: "exchange_aggressor_flag",
          evidenceRef: "venue spec",
          buy: d("5"),
          sell: d("3"),
        }),
        GC_DEC26,
      ).side.classification,
    ).toBe("exchange_aggressor_flag");
  });
});

describe("timestamps and licence", () => {
  test("missing receive time, or exchange quality without an event time, is refused", () => {
    expect(
      reasons(
        futuresInput({
          timestamps: {
            eventMs: null,
            providerSendMs: null,
            receiveMs: Number.NaN,
            processedMs: null,
            quality: "receive_only",
          },
        }),
        GC_DEC26,
      ),
    ).toContain("receive timestamp missing");
    expect(
      reasons(
        futuresInput({
          timestamps: {
            eventMs: null,
            providerSendMs: null,
            receiveMs: T0,
            processedMs: null,
            quality: "exchange_event",
          },
        }),
        GC_DEC26,
      ),
    ).toContain("without an event time");
  });
  test("revoked, restricted, pending or expired entitlements are not admitted", () => {
    for (const status of ["revoked", "restricted", "pending_review", "expired"] as const) {
      expect(
        reasons(input(BROKER_EURUSD, { licence: { status, entitlementId: "e" } }), BROKER_EURUSD),
      ).toContain(`licence state ${status}`);
    }
    // The SWFX instrument's own entitlement is pending: its observations stay out.
    expect(
      reasons(
        input(SWFX_XAUUSD, {
          measureType: "ORDER_BOOK_DEPTH",
          unit: "base_units",
          sourceField: "volume",
          window: { kind: "point", atMs: T0 },
          licence: { status: "pending_review", entitlementId: null },
        }),
        SWFX_XAUUSD,
      ),
    ).toContain("licence state pending_review");
    expect(
      reasons(
        futuresInput({
          providerId: "cme_datamine",
          licence: { status: "synthetic_only", entitlementId: "x" },
        }),
        GC_DEC26,
      ),
    ).toContain("synthetic_only licence on a non-synthetic provider");
  });
});

describe("comparability (like with like)", () => {
  test("broker ticks vs futures contracts are never comparable", () => {
    const ticks = ok(input(BROKER_EURUSD), BROKER_EURUSD);
    const gc = ok(futuresInput(), GC_DEC26);
    expect(comparabilityProblems(ticks, gc)).toEqual(
      expect.arrayContaining([
        "different instruments",
        "different sources/venues",
        "different measure types",
        "different units",
      ]),
    );
  });
  test("same instrument/source/measure but different window length is not comparable", () => {
    const a = ok(input(BROKER_EURUSD), BROKER_EURUSD);
    const b = ok(
      input(BROKER_EURUSD, { window: { kind: "interval", startMs: T0, endMs: T0 + 5 * MIN } }),
      BROKER_EURUSD,
      T0 + 6 * MIN,
    );
    expect(comparabilityProblems(a, b)).toEqual(["different observation durations"]);
    expect(comparabilityProblems(a, a)).toEqual([]);
  });
});
