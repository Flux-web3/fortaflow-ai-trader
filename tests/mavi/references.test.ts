/**
 * FFB-105 AC-10, AC-13 and boundaries — spot/broker vs futures references stay separate;
 * source fields classify into typed measures; crypto VIE is unchanged; MAVI is read-only.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { MaviRegistry } from "../../src/lib/mavi/instrument";
import { seriesKey, validateReference, type ReferenceMapping } from "../../src/lib/mavi/references";
import { classifyVieVolume, MARKET_HISTORY_FIELDS } from "../../src/lib/mavi/sourceSemantics";
import { DATA_QUALITY } from "../../src/lib/vie/quality";
import { PRODUCT_TYPES, VENUES } from "../../src/lib/vie/instrument";
import { OPERATIONS } from "../../src/lib/vie/entitlements";
import {
  ALL_FIXTURES,
  BROKER_EURUSD,
  BROKER_XAGUSD,
  BROKER_XAUUSD_V1,
  E6_DEC26,
  E6_MAR27,
  GC_DEC26,
  GC_FEB27,
  MGC_DEC26,
  SI_DEC26,
  SI_MAR27,
  SIL_DEC26,
  T0,
  d,
} from "./fixtures";

const registry = new MaviRegistry(ALL_FIXTURES);
const AT = T0 + 86_400_000;
const mapping = (
  subject: string,
  refs: string[],
  over: Partial<ReferenceMapping> = {},
): ReferenceMapping => ({
  id: "m",
  subjectInstrumentId: subject,
  referenceInstrumentIds: refs,
  relation: "futures_reference",
  basis: "futures_vs_spot",
  permittedUse: "activity_confirmation_or_divergence_only",
  mappingVersion: "map-fixture-1",
  notes: [],
  ...over,
});

describe("AC-10: cross-market references stay separate instruments and series", () => {
  test.each([
    ["EURUSD ↔ 6E", BROKER_EURUSD.id, [E6_DEC26.id, E6_MAR27.id]],
    ["XAUUSD ↔ GC", BROKER_XAUUSD_V1.id, [GC_DEC26.id, GC_FEB27.id]],
    ["XAUUSD ↔ MGC", BROKER_XAUUSD_V1.id, [MGC_DEC26.id]],
    ["XAGUSD ↔ SI", BROKER_XAGUSD.id, [SI_DEC26.id, SI_MAR27.id]],
    ["XAGUSD ↔ SIL", BROKER_XAGUSD.id, [SIL_DEC26.id]],
  ])("%s validates as a futures_vs_spot reference", (_n, subject, refs) => {
    expect(validateReference(mapping(subject, refs), registry, AT)).toEqual([]);
  });

  test("each side keeps its own contract, multiplier, quotation and session", () => {
    expect(BROKER_XAUUSD_V1.contractSize.value).toBe(d("100"));
    expect(GC_DEC26.contractSize.value).toBe(d("100"));
    // Equal sizes do NOT make them the same instrument: different venue, product, session.
    expect(BROKER_XAUUSD_V1.id).not.toBe(GC_DEC26.id);
    expect(BROKER_XAUUSD_V1.session.value.timezone).not.toBe(GC_DEC26.session.value.timezone);
    expect(BROKER_XAUUSD_V1.productType).toBe("broker_cfd");
    expect(GC_DEC26.productType).toBe("futures");
  });

  test("series keys never merge: broker ticks and futures contracts are different series", () => {
    const keys = new Set([
      seriesKey(BROKER_XAUUSD_V1.id, "BROKER_TICK_ACTIVITY", "tick_count"),
      seriesKey(GC_DEC26.id, "EXECUTED_TRADE_VOLUME", "contracts"),
      seriesKey(MGC_DEC26.id, "EXECUTED_TRADE_VOLUME", "contracts"),
    ]);
    expect(keys.size).toBe(3);
  });

  test("invalid mappings are refused", () => {
    expect(
      validateReference(mapping(BROKER_XAUUSD_V1.id, [GC_DEC26.id, MGC_DEC26.id]), registry, AT),
    ).toContain("a mapping must not mix products (e.g. GC and MGC are separate mappings)");
    expect(
      validateReference(mapping(BROKER_XAUUSD_V1.id, [SI_DEC26.id]), registry, AT).join(),
    ).toContain("XAG/USD does not reference XAU/USD");
    expect(
      validateReference(mapping(BROKER_EURUSD.id, [BROKER_EURUSD.id]), registry, AT),
    ).toContain("a reference cannot be the subject itself");
    expect(
      validateReference(
        mapping(BROKER_EURUSD.id, [E6_DEC26.id], { basis: "venue_vs_broker" }),
        registry,
        AT,
      ),
    ).toContain("futures reference basis must be futures_vs_spot");
    expect(
      validateReference(
        mapping(BROKER_EURUSD.id, [E6_DEC26.id], {
          relation: "venue_reference",
          basis: "venue_vs_broker",
        }),
        registry,
        AT,
      ).join(),
    ).toContain("a venue reference must be a venue spot instrument");
    expect(validateReference(mapping("mavi|nope", [E6_DEC26.id]), registry, AT)[0]).toContain(
      "is not in effect",
    );
  });
});

describe("source fields classify into typed measures (missing is never zero)", () => {
  test("VIE volume semantics", () => {
    expect(classifyVieVolume("traded", { brokerFeed: false }).measureType).toBe(
      "EXECUTED_TRADE_VOLUME",
    );
    expect(classifyVieVolume("tick_volume", { brokerFeed: true }).measureType).toBe(
      "BROKER_TICK_ACTIVITY",
    );
    expect(classifyVieVolume("tick_volume", { brokerFeed: false }).measureType).toBe(
      "QUOTE_ACTIVITY",
    );
    expect(classifyVieVolume("quoted_size", { brokerFeed: false }).measureType).toBe(
      "ORDER_BOOK_DEPTH",
    );
    expect(classifyVieVolume("none", { brokerFeed: false })).toMatchObject({
      measureType: null,
      state: "unavailable",
    });
  });
  test("Market History columns: quoted size is depth, trade_count is quote activity, fx/history volume is unavailable", () => {
    expect(MARKET_HISTORY_FIELDS["fx/global"]!.volume.measureType).toBe("ORDER_BOOK_DEPTH");
    expect(MARKET_HISTORY_FIELDS["fx/global"]!.trade_count.measureType).toBe("QUOTE_ACTIVITY");
    expect(MARKET_HISTORY_FIELDS["fx/history"]!.volume.state).toBe("unavailable");
    expect(MARKET_HISTORY_FIELDS["commodities/global"]!.volume).toMatchObject({
      measureType: "ORDER_BOOK_DEPTH",
      semanticsBasis: "vendor_statement",
    });
    expect(MARKET_HISTORY_FIELDS["commodities/global"]!.trade_count.state).toBe("unavailable");
    for (const ds of Object.values(MARKET_HISTORY_FIELDS))
      for (const c of Object.values(ds)) expect(c.measureType).not.toBe("EXECUTED_TRADE_VOLUME");
  });
});

describe("AC-13: the crypto VIE contract is unchanged", () => {
  test("VIE venues, products, quality states and operations are exactly as before", () => {
    expect([...VENUES]).toEqual(["binance", "bybit", "okx", "fx_otc"]);
    expect([...PRODUCT_TYPES]).toEqual([
      "spot",
      "linear_perpetual",
      "inverse_perpetual",
      "fx_spot",
    ]);
    expect([...DATA_QUALITY]).toEqual([
      "ok",
      "measured_zero",
      "delayed",
      "stale",
      "incomplete",
      "missing",
      "duplicated",
      "out_of_order",
      "sequence_gap",
      "desynchronised",
      "invalid",
      "unsupported",
      "unlicensed",
    ]);
    expect(OPERATIONS).toContain("backtest");
  });
  test("no MAVI module imports or modifies VIE runtime state beyond read-only types and decimals", () => {
    const dir = join(import.meta.dir, "../../src/lib/mavi");
    for (const f of readdirSync(dir)) {
      const src = readFileSync(join(dir, f), "utf8");
      const vieImports = [...src.matchAll(/from "\.\.\/vie\/([a-z]+)"/g)].map((m) => m[1]!);
      for (const mod of vieImports) expect(["decimal", "entitlements", "events"]).toContain(mod);
    }
  });
});

describe("read-only boundary: no execution capability in MAVI", () => {
  test("no order-write, trading-credential or network code exists in src/lib/mavi", () => {
    const dir = join(import.meta.dir, "../../src/lib/mavi");
    for (const f of readdirSync(dir)) {
      const src = readFileSync(join(dir, f), "utf8")
        // Data strings first (a URL contains "//"; a vendor channel may be named "WebSocket").
        .replace(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""')
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      expect(src).not.toMatch(
        /\b(placeOrder|OrderSend|order_send|submitOrder|cancelOrder|modifyOrder|closePosition)\b/,
      );
      expect(src).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket|require\(|import\(/);
      expect(src).not.toMatch(/apiSecret|tradingPassword|trade_password/i);
    }
  });
});
