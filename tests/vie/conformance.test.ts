/**
 * FFB-092 conformance suite (docs/vie/spr20-canonical-contract-proposal.md §7, tests 1–25).
 * Synthetic and documentation fixtures only: this is contract conformance, NOT real-adapter
 * conformance against a live provider.
 */
import { describe, expect, test } from "bun:test";
import { decimal, decimalEquals, multiply, normalise, toEngineNumber } from "../../src/lib/vie/decimal";
import {
  defineInstrument,
  InstrumentCatalog,
  quoteNotional,
  UnknownSymbol,
  UnsupportedContract,
} from "../../src/lib/vie/instrument";
import { candleViolations, type CandleEvent } from "../../src/lib/vie/events";
import { worst } from "../../src/lib/vie/quality";
import { assessCandleSeries } from "../../src/lib/vie/series";
import { OrderBook } from "../../src/lib/vie/book";
import {
  aggressorFromBuyerIsMaker,
  mapAggTrade,
  mapKline,
  mapKlineCsv,
  mapAggTradeCsv,
  normaliseTimestamp,
} from "../../src/lib/vie/adapters/binance";
import { syntheticCandles } from "../../src/lib/vie/adapters/synthetic";
import {
  binanceCoinm,
  binanceSpot,
  binanceUsdm,
  bybitLinear,
  ctx,
  DOCS_REST_KLINE_MS,
  okxContracts,
  README_COINM_KLINE,
  README_SPOT_AGGTRADE,
  README_SPOT_KLINE_US,
  raw,
} from "./fixtures";

const HOUR = 3_600_000;
const candle = (over: Partial<CandleEvent> = {}): CandleEvent => {
  const [c] = syntheticCandles({
    instrument: binanceSpot,
    startMs: 0,
    intervalMs: HOUR,
    count: 1,
    seed: 1,
  });
  return { ...(c as CandleEvent), ...over };
};

describe("instrument identity", () => {
  test("1: the same ticker on Binance and Bybit is two instruments", () => {
    expect(binanceUsdm.id).not.toBe(bybitLinear.id);
    expect(binanceUsdm.id).toBe("binance:linear_perpetual:BTCUSDT");
  });
  test("2: spot and perpetual on one venue are never merged", () => {
    expect(binanceSpot.id).not.toBe(binanceUsdm.id);
    const cat = new InstrumentCatalog([binanceSpot, binanceUsdm]);
    expect(cat.resolve("binance", "spot", "BTCUSDT")).toBe(binanceSpot);
    expect(cat.resolve("binance", "linear_perpetual", "BTCUSDT")).toBe(binanceUsdm);
  });
  test("3: inverse parses but is unsupported", () => {
    expect(binanceCoinm.status).toBe("unsupported");
    expect(binanceCoinm.notional).toBe("unsupported");
  });
  test("4: base, quote and settlement are enforced per product", () => {
    expect(binanceSpot.settlementAsset).toBe("USDT");
    expect(binanceCoinm.settlementAsset).toBe("BTC");
    expect(() => defineInstrument({ ...stripId(binanceSpot), settlementAsset: "BTC" })).toThrow(
      /spot settles in the quote asset/,
    );
    expect(() => defineInstrument({ ...stripId(binanceUsdm), settlementAsset: "BTC" })).toThrow(
      /does not settle in the base asset/,
    );
  });
  test("5: a perpetual without a positive multiplier is rejected", () => {
    expect(() => defineInstrument({ ...stripId(binanceUsdm), contractMultiplier: null })).toThrow(
      /positive contract multiplier/,
    );
    expect(() =>
      defineInstrument({ ...stripId(binanceUsdm), contractMultiplier: decimal("0") }),
    ).toThrow(/positive contract multiplier/);
    expect(() =>
      defineInstrument({ ...stripId(binanceSpot), contractMultiplier: decimal("1") }),
    ).toThrow(/spot has no multiplier/);
  });
  test("11: an unknown symbol is UnknownSymbol, never a guess", () => {
    const cat = new InstrumentCatalog([binanceSpot]);
    expect(() => cat.resolve("binance", "spot", "BTCUSD")).toThrow(UnknownSymbol);
    expect(() => cat.resolve("bybit", "spot", "BTCUSDT")).toThrow(UnknownSymbol);
  });
});

describe("numbers and units", () => {
  test("6: string decimals round-trip exactly; arithmetic is exact", () => {
    expect(raw(decimal("0.01634790"))).toBe("0.01634790");
    expect(raw(normalise(decimal("1.500")))).toBe("1.5");
    expect(decimalEquals(decimal("2434.19055334"), decimal("2434.190553340"))).toBe(true);
    expect(raw(multiply(decimal("0.1"), decimal("0.2")))).toBe("0.02"); // 0.1*0.2 in float is 0.020000000000000004
    expect(() => decimal("1e5")).toThrow();
    expect(() => decimal(" 1")).toThrow();
    expect(() => toEngineNumber(decimal("9".repeat(64)))).toThrow(/Not a decimal string/);
  });
  test("quote turnover: spot price×qty; linear price×qty×multiplier", () => {
    expect(raw(quoteNotional(binanceSpot, decimal("50000.5"), decimal("0.002")))).toBe("100.001");
    expect(raw(quoteNotional(okxContracts, decimal("50000"), decimal("3")))).toBe("1500");
  });
  test("15: inverse turnover is an explicit rejection", () => {
    expect(() => quoteNotional(binanceCoinm, decimal("50000"), decimal("1"))).toThrow(
      UnsupportedContract,
    );
  });
  test("7: missing (null) is not measured zero", () => {
    const missing = candle({ quoteVolume: null });
    const zero = candle({ quoteVolume: decimal("0"), quality: "measured_zero" });
    expect(missing.quoteVolume).toBeNull();
    expect(raw(zero.quoteVolume)).toBe("0");
    expect(missing.quality).not.toBe(zero.quality);
  });
  test("8: event time and receive time are kept independently", () => {
    const e = mapKline(DOCS_REST_KLINE_MS, 604_800_000, ctx({ receiveTimeMs: 1_800_000_000_000 }));
    if (typeof e === "string") throw new Error(e);
    expect(e.sourceTimeMs).toBe(1499040000000 + 604_800_000);
    expect(e.receiveTimeMs).toBe(1_800_000_000_000);
  });
});

describe("series quality", () => {
  test("9: duplicates and out-of-order bars are flagged, first occurrence kept", () => {
    const [a, b, c] = syntheticCandles({
      instrument: binanceSpot,
      startMs: 0,
      intervalMs: HOUR,
      count: 3,
      seed: 2,
    });
    const report = assessCandleSeries([a, b, b, c, a].filter((x): x is CandleEvent => !!x));
    expect(report.duplicates).toBe(2);
    expect(report.events.map((e) => e.quality)).toEqual([
      "ok",
      "ok",
      "duplicated",
      "ok",
      "duplicated",
    ]);
    const ooo = assessCandleSeries([c, a].filter((x): x is CandleEvent => !!x));
    expect(ooo.outOfOrder).toBe(1);
    expect(ooo.events[1]?.quality).toBe("out_of_order");
  });
  test("24: gaps are reported, never fabricated", () => {
    const bars = syntheticCandles({
      instrument: binanceSpot,
      startMs: 0,
      intervalMs: HOUR,
      count: 5,
      seed: 3,
    });
    const holed = [bars[0], bars[1], bars[4]].filter((x): x is CandleEvent => !!x);
    const report = assessCandleSeries(holed);
    expect(report.events).toHaveLength(3);
    expect(report.gaps).toEqual([2 * HOUR, 3 * HOUR]);
  });
  test("22: OHLC invariants mark a broken bar invalid, unrepaired", () => {
    expect(
      candleViolations({
        open: decimal("10"),
        high: decimal("9"),
        low: decimal("8"),
        close: decimal("9"),
      }),
    ).toContain("high is below another price");
    expect(
      candleViolations({
        open: decimal("0"),
        high: decimal("1"),
        low: decimal("0"),
        close: decimal("1"),
      }),
    ).toContain("open is not positive");
    const bad = [...DOCS_REST_KLINE_MS];
    bad[2] = "0.00000001"; // high below open
    const e = mapKline(bad, 604_800_000, ctx());
    if (typeof e === "string") throw new Error(e);
    expect(e.quality).toBe("invalid");
    expect(raw(e.high)).toBe("0.00000001");
  });
  test("quality severity: unlicensed outranks everything", () => {
    expect(worst("ok", "unlicensed")).toBe("unlicensed");
    expect(worst("duplicated", "ok")).toBe("duplicated");
  });
});

describe("Binance mapping (technical only; not evidence of rights)", () => {
  test("spot REST kline columns: [5] base, [7] quote, [9]/[10] taker-buy", () => {
    const e = mapKline(DOCS_REST_KLINE_MS, 604_800_000, ctx());
    if (typeof e === "string") throw new Error(e);
    expect(raw([e.open, e.high, e.low, e.close])).toEqual([
      "0.01634790",
      "0.80000000",
      "0.01575800",
      "0.01577100",
    ]);
    expect(raw(e.baseVolume)).toBe("148976.11427815");
    expect(raw(e.quoteVolume)).toBe("2434.19055334");
    expect(raw(e.takerBuyBase)).toBe("1756.87402397");
    expect(raw(e.takerBuyQuote)).toBe("28.46694368");
    expect(e.final).toBe(true);
  });
  test("20: Vision spot µs timestamps and REST ms timestamps both normalise to ms", () => {
    expect(normaliseTimestamp(1735689600000000)).toBe(1735689600000);
    expect(normaliseTimestamp(1499040000000)).toBe(1499040000000);
    expect(normaliseTimestamp(1499040000)).toBeNull(); // seconds are refused, not guessed
    const { events, rejected } = mapKlineCsv(README_SPOT_KLINE_US, HOUR, ctx());
    expect(rejected).toEqual([]);
    expect(events[0]?.openTimeMs).toBe(Date.UTC(2025, 0, 1));
    expect(raw(events[0]?.quoteVolume)).toBe("2240.39860900");
  });
  test("a product layout cannot be applied to a different instrument product type", () => {
    const result = mapKline(DOCS_REST_KLINE_MS, 604_800_000, ctx({ instrument: binanceSpot, product: "usdm" }));
    expect(typeof result).toBe("string");
    expect(result).toMatch(/does not match instrument type/);
  });
  test("a close time that does not end the bar is rejected", () => {
    const { events, rejected } = mapKlineCsv(README_SPOT_KLINE_US, 60_000, ctx());
    expect(events).toEqual([]);
    expect(rejected[0]?.reason).toMatch(/does not end/);
  });
  test("futures CSV header rows are skipped", () => {
    const header =
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore";
    const row = DOCS_REST_KLINE_MS.join(",");
    const { events } = mapKlineCsv(
      `${header}\n${row}\n`,
      604_800_000,
      ctx({ instrument: binanceUsdm, product: "usdm" }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.instrumentId).toBe("binance:linear_perpetual:BTCUSDT");
  });
  test("21: COIN-M column 7 is base volume, never read as quote volume", () => {
    const { events } = mapKlineCsv(
      README_COINM_KLINE,
      60_000,
      ctx({ instrument: binanceCoinm, product: "coinm" }),
    );
    const e = events[0];
    expect(e?.quoteVolume).toBeNull();
    expect(raw(e?.baseVolume)).toBe("2.13660389");
    expect(e?.quality).toBe("unsupported");
  });
  test("19: aggTrade m=true ⇒ sell aggressor, m=false ⇒ buy, malformed ⇒ unknown", () => {
    expect(aggressorFromBuyerIsMaker(true)).toBe("sell");
    expect(aggressorFromBuyerIsMaker("False")).toBe("buy");
    expect(aggressorFromBuyerIsMaker("yes")).toBe("unknown");
    expect(aggressorFromBuyerIsMaker(undefined)).toBe("unknown");
    const { events } = mapAggTradeCsv(
      README_SPOT_AGGTRADE,
      ctx({ channel: "binance-vision:spot:aggTrades" }),
    );
    const t = events[0];
    expect(t?.aggressor).toBe("buy");
    expect(t?.rawAggressorField).toEqual({ name: "m", value: "False" });
    expect(t?.sourceTimeMs).toBe(1735689600010);
    expect(raw(t?.quoteNotional)).toBe("10");
  });
  test("10: a missing aggressor field leaves aggressor unknown (flow features unavailable)", () => {
    const e = mapAggTrade({ a: 26129, p: "0.01633102", q: "4.70443515", T: 1498793709153 }, ctx());
    if (typeof e === "string") throw new Error(e);
    expect(e.aggressor).toBe("unknown");
    expect(e.rawAggressorField.value).toBeNull();
  });
});

describe("order book", () => {
  const base = {
    instrumentId: binanceSpot.id,
    sourceTimeMs: 1,
    receiveTimeMs: 1,
    quality: "ok" as const,
    provenance: ctxProv(),
  };
  const lvl = (p: string, q: string) => ({ price: decimal(p), quantity: decimal(q) });
  test("23: delta before snapshot or across a gap desynchronises; a snapshot resyncs", () => {
    const book = new OrderBook();
    expect(
      book.applyDelta({
        ...base,
        kind: "book_delta",
        sequence: { value: "5", scope: "s" },
        bids: [],
        asks: [],
      }),
    ).toBe("desynchronised");
    book.applySnapshot({
      ...base,
      kind: "book_snapshot",
      sequence: { value: "10", scope: "s" },
      bids: [lvl("99", "1")],
      asks: [lvl("101", "2")],
    });
    expect(book.status).toBe("synced");
    book.applyDelta({
      ...base,
      kind: "book_delta",
      sequence: { value: "11", scope: "s" },
      bids: [lvl("100", "3")],
      asks: [lvl("101", "0")],
    });
    expect(raw(book.top()?.bid?.price)).toBe("100");
    expect(book.top()?.ask).toBeNull();
    expect(
      book.applyDelta({
        ...base,
        kind: "book_delta",
        sequence: { value: "13", scope: "s" },
        bids: [],
        asks: [],
      }),
    ).toBe("desynchronised");
    expect(book.top()).toBeNull();
    book.applySnapshot({
      ...base,
      kind: "book_snapshot",
      sequence: { value: "20", scope: "s" },
      bids: [],
      asks: [],
    });
    expect(book.status).toBe("synced");
  });
});

function stripId<T extends { id: string; notional: unknown; status: unknown }>(i: T) {
  const { id: _id, notional: _n, status: _s, ...rest } = i;
  return rest;
}

function ctxProv() {
  return {
    provider: "synthetic",
    venue: "binance",
    channel: "t",
    sourceSchemaVersion: "t",
    sourceEventId: null,
    rawRef: null,
    entitlementId: null,
  };
}

describe("FFB-092 verification-plan items", () => {
  test("a non-USDT quote product: ETHBTC spot turnover is in BTC", () => {
    const ethbtc = defineInstrument({
      ...stripId(binanceSpot),
      venueInstrumentId: "ETHBTC",
      baseAsset: "ETH",
      quoteAsset: "BTC",
      settlementAsset: "BTC",
    });
    expect(ethbtc.id).toBe("binance:spot:ETHBTC");
    expect(raw(quoteNotional(ethbtc, decimal("0.0345"), decimal("2")))).toBe("0.069");
  });
  test("public market events carry no user, account or credential fields", () => {
    const forbidden = /key|secret|token|password|account|user|email|credential|signature/i;
    const k = mapKline(DOCS_REST_KLINE_MS, 604_800_000, ctx());
    const t = mapAggTrade({ a: 1, p: "1", q: "1", T: 1499040000000, m: true }, ctx());
    const keys = (o: unknown): string[] =>
      o && typeof o === "object" ? Object.entries(o).flatMap(([key, v]) => [key, ...keys(v)]) : [];
    for (const e of [k, t, candle()]) expect(keys(e).filter((x) => forbidden.test(x))).toEqual([]);
  });
});
