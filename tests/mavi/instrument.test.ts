/**
 * FFB-105 AC-3, AC-9, AC-10, AC-12 — canonical identity, validation, effective dating,
 * same-symbol collisions, MVP scope.
 */
import { describe, expect, test } from "bun:test";

import {
  defineMaviInstrument,
  MaviRegistry,
  requireSupportedContract,
  sameInstrument,
  UnsupportedMaviContract,
  unverifiedFields,
  type MaviInstrumentInput,
} from "../../src/lib/mavi/instrument";
import { assertMaviScope, ScopeError } from "../../src/lib/mavi/references";
import {
  ALL_FIXTURES,
  BROKER_EURUSD,
  BROKER_XAGUSD,
  BROKER_XAUUSD_V1,
  BROKER_XAUUSD_V2,
  d,
  E6_DEC26,
  GC_DEC26,
  MGC_DEC26,
  OTHER_SERVER_XAUUSD,
  SI_DEC26,
  SIL_DEC26,
  SWFX_XAUUSD,
  T0,
  XAU_CHANGE_MS,
} from "./fixtures";

const registry = new MaviRegistry(ALL_FIXTURES);
const base = (): MaviInstrumentInput => {
  const { id: _id, contractVersion: _v, ...rest } = BROKER_EURUSD;
  return structuredClone(rest) as MaviInstrumentInput;
};
const reject = (patch: (i: MaviInstrumentInput) => void, message: RegExp) => {
  const i = base();
  patch(i);
  expect(() => defineMaviInstrument(i)).toThrow(message);
};

describe("canonical identity (AC-3)", () => {
  test("the id is the full identity tuple, not the ticker", () => {
    expect(BROKER_EURUSD.id).toBe("mavi|mt5|broker:example|example-live01|broker_cfd|EURUSD|-");
    expect(GC_DEC26.id).toBe("mavi|cme_globex|comex|-|futures|GCZ6|2026-12");
    expect(BROKER_EURUSD.contractVersion).toBe("mavi-ic-1");
  });

  test("same symbol, different broker server, vendor or venue = different instruments (collision)", () => {
    expect(registry.candidatesForSymbol("XAUUSD")).toEqual(
      [BROKER_XAUUSD_V1.id, OTHER_SERVER_XAUUSD.id, SWFX_XAUUSD.id].sort(),
    );
    expect(sameInstrument(BROKER_XAUUSD_V1, OTHER_SERVER_XAUUSD)).toBe(false);
    expect(sameInstrument(BROKER_XAUUSD_V1, SWFX_XAUUSD)).toBe(false);
    // Different broker contracts for one symbol: 100 oz vs 1 oz per lot.
    expect(BROKER_XAUUSD_V1.contractSize.value).not.toBe(OTHER_SERVER_XAUUSD.contractSize.value);
  });

  test("futures months and products are separate identities", () => {
    expect(GC_DEC26.id).not.toBe(MGC_DEC26.id);
    expect(SI_DEC26.id).not.toBe(SIL_DEC26.id);
    expect(registry.candidatesForSymbol("GC")).toEqual(
      [GC_DEC26.id, registry.ids().find((i) => i.includes("GCG7"))!].sort(),
    );
  });

  test("provider, venue, product, contract and symbol-map version are carried", () => {
    for (const i of ALL_FIXTURES) {
      expect(i.providerId.length).toBeGreaterThan(0);
      expect(i.venueId.length).toBeGreaterThan(0);
      expect(i.symbolMapVersion).toBe("smap-fixture-1");
      expect(i.specVersion.length).toBeGreaterThan(0);
    }
    expect(E6_DEC26).toMatchObject({
      base: "EUR",
      quote: "USD",
      contractSizeUnit: "EUR",
      productType: "futures",
    });
  });
});

describe("validation fails closed on bad metadata", () => {
  test("broker instruments need the broker and exact server", () => {
    reject((i) => (i.broker = null), /broker and the exact server/);
    reject((i) => (i.broker = { brokerId: "example", serverId: "" }), /exact server/);
  });
  test("futures need a contract month; others must not carry one", () => {
    reject(
      (i) =>
        (i.expiry = {
          value: { contractMonth: "2026-12", lastTradeMs: T0 },
          provenance: "synthetic",
          ref: "x",
        }),
      /only futures carry an expiry/,
    );
  });
  test("product/venue kind and contract type must fit", () => {
    reject((i) => (i.venueKind = "exchange"), /not a product a exchange source offers/);
    reject((i) => (i.contractType = "linear_future"), /does not fit product broker_cfd/);
    reject(
      (i) => ((i as { contractType: string }).contractType = "inverse_future"),
      /contract type/,
    );
  });
  test("malformed symbols, currencies, units and numbers are refused", () => {
    reject((i) => (i.sourceSymbol = "EUR USD"), /source symbol/);
    reject((i) => (i.base = "eur"), /currency\/asset code/);
    reject((i) => (i.quote = "EUR"), /base equals quote/);
    reject((i) => (i.tickSize.value = d("0")), /tickSize must be positive/);
    reject((i) => (i.tickSize.value = d("0.000001")), /more decimals than the price precision/);
    reject((i) => (i.quantity.min.value = d("0.015")), /not a multiple of the step/);
    reject((i) => ((i.quantity as { unit: string }).unit = "barrels"), /quantity unit/);
    reject(
      (i) => (i.quotation.value.priceCurrency = "EUR"),
      /quoted in EUR but the quote currency is USD/,
    );
  });
  test("effective dating and timezone are validated", () => {
    reject((i) => (i.effectiveToMs = i.effectiveFromMs), /effectiveTo must be after/);
    reject((i) => (i.session.value.timezone = "Mars/Olympus"), /unknown timezone/);
  });
  test("a broker contract cannot be 'verified' from anything but the broker's own spec", () => {
    reject(
      (i) => (i.contractSize = { value: d("100000"), provenance: "verified", ref: "CME guide" }),
      /broker's own specification/,
    );
    const ok = base();
    ok.contractSize = {
      value: d("100000"),
      provenance: "verified",
      ref: "MT5 server symbol properties",
    };
    expect(() => defineMaviInstrument(ok)).not.toThrow();
  });
  test("unsupported contract types are representable but fail closed", () => {
    const i = base();
    i.contractType = "unsupported";
    const inst = defineMaviInstrument(i);
    expect(() => requireSupportedContract(inst)).toThrow(UnsupportedMaviContract);
  });
});

describe("effective-dated versions (AC-9)", () => {
  test("resolution picks the version in effect at the instant, never the nearest", () => {
    expect(registry.resolve(BROKER_XAUUSD_V1.id, XAU_CHANGE_MS - 1)?.contractSize.value).toBe(
      d("100"),
    );
    expect(registry.resolve(BROKER_XAUUSD_V1.id, XAU_CHANGE_MS)?.contractSize.value).toBe(d("10"));
    expect(registry.resolve(BROKER_XAUUSD_V1.id, T0 - 1)).toBeNull();
  });
  test("overlapping versions of one identity are refused", () => {
    const { id: _a, contractVersion: _b, ...rest } = BROKER_XAUUSD_V2;
    const overlapping = defineMaviInstrument({
      ...structuredClone(rest),
      effectiveFromMs: XAU_CHANGE_MS - 1000,
      specVersion: "x",
    } as MaviInstrumentInput);
    expect(() => new MaviRegistry([BROKER_XAUUSD_V1, overlapping])).toThrow(/overlapping/);
  });
});

describe("field provenance is visible", () => {
  test("futures: CME-verified specs; expiry derived, lot limits synthetic; broker fixtures synthetic", () => {
    expect(GC_DEC26.contractSize.provenance).toBe("verified");
    expect(unverifiedFields(GC_DEC26)).toEqual(["quantity.min", "quantity.step", "expiry"]);
    for (const f of ["contractSize", "quotation", "tickSize", "session"] as const)
      expect(GC_DEC26[f].provenance).toBe("verified");
    expect(GC_DEC26.expiry!.provenance).toBe("unverified");
    expect(unverifiedFields(BROKER_XAGUSD)).toContain("contractSize");
    expect(BROKER_XAGUSD.contractSize.provenance).toBe("synthetic");
  });
});

describe("MAVI MVP scope", () => {
  test("EURUSD, XAUUSD and XAGUSD (broker, venue and futures) are in scope", () => {
    for (const i of ALL_FIXTURES) expect(() => assertMaviScope(i)).not.toThrow();
  });
  test("other pairs and metals are refused", () => {
    expect(() => assertMaviScope({ id: "x", base: "GBP", quote: "USD" })).toThrow(ScopeError);
    expect(() => assertMaviScope({ id: "x", base: "XPT", quote: "USD" })).toThrow(ScopeError);
    expect(() => assertMaviScope({ id: "x", base: "WTI", quote: "USD" })).toThrow(ScopeError);
  });
});
