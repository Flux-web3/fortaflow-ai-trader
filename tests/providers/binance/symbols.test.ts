/**
 * Binance instrument mapping, against exchangeInfo payloads captured from the live
 * API rather than hand-written.
 *
 * Hand-written fixtures are the reason mapping bugs survive to production: they get
 * written from the same misreading of the docs as the mapper, so they agree with it.
 * These three came off `api.binance.com/api/v3/exchangeInfo`,
 * `fapi.binance.com/fapi/v1/exchangeInfo` and `dapi.binance.com/dapi/v1/exchangeInfo`
 * on 2026-08-22, trimmed to the symbols that make a point and otherwise untouched —
 * including the fields we ignore, because a mapper that breaks when a new field
 * appears should break in a test first.
 */

import { describe, expect, test } from "bun:test";

import { fixture } from "../../support/index.ts";
import {
  BinanceSymbolTable,
  parseSymbolShape,
  PERPETUAL_DELIVERY_SENTINEL_MS,
  toInstrument,
  type BinanceSymbolRow,
} from "../../../supabase/functions/integrations/providers/binance/symbols.ts";

interface ExchangeInfo {
  symbols: BinanceSymbolRow[];
}

const spot = fixture<ExchangeInfo>("binance/exchangeinfo-spot.json");
const usdm = fixture<ExchangeInfo>("binance/exchangeinfo-usdm.json");
const coinm = fixture<ExchangeInfo>("binance/exchangeinfo-coinm.json");

const rowOf = (info: ExchangeInfo, symbol: string): BinanceSymbolRow => {
  const found = info.symbols.find((row) => row.symbol === symbol);
  if (!found) throw new Error(`fixture has no ${symbol}`);
  return found;
};

describe("spot instruments", () => {
  test("price precision comes from the tick size, not from quotePrecision", () => {
    const btc = toInstrument(rowOf(spot, "BTCUSDT"), "spot");
    // The payload says `quotePrecision: 8` and `PRICE_FILTER.tickSize: "0.01000000"`.
    // Two decimals is what the exchange actually quotes; eight is what the field says.
    expect(btc.pricePrecision).toBe(2);
    expect(btc.quantityPrecision).toBe(5);
    expect(btc.minQuantity).toBeCloseTo(0.00001, 10);
  });

  test("a spot pair is split from its own metadata and has no contract fields", () => {
    const btc = toInstrument(rowOf(spot, "BTCUSDT"), "spot");
    expect(btc.base).toBe("BTC");
    expect(btc.quote).toBe("USDT");
    expect(btc.kind).toBe("spot");
    expect(btc.normalised).toBe("BTC/USDT");
    expect(btc.contractSize).toBeNull();
    expect(btc.settle).toBeUndefined();
    expect(btc.expiry).toBeUndefined();
    expect(btc.active).toBe(true);
  });

  test("the untouched provider row is kept for reconciliation", () => {
    const btc = toInstrument(rowOf(spot, "BTCUSDT"), "spot");
    expect((btc.raw as { icebergAllowed?: boolean }).icebergAllowed).toBe(true);
  });
});

describe("USD-M futures instruments", () => {
  test("a perpetual's sentinel delivery date is not an expiry", () => {
    const row = rowOf(usdm, "BTCUSDT");
    expect(row.deliveryDate).toBe(PERPETUAL_DELIVERY_SENTINEL_MS);
    const perp = toInstrument(row, "usdm");
    expect(perp.kind).toBe("perp");
    expect(perp.expiry).toBeUndefined();
    expect(perp.normalised).toBe("BTC/USDT:PERP");
    // USD-M publishes precision directly and has no contract size.
    expect(perp.pricePrecision).toBe(2);
    expect(perp.quantityPrecision).toBe(3);
    expect(perp.contractSize).toBeNull();
    expect(perp.settle).toBe("USDT");
  });

  test("a quarterly contract carries its delivery date as the expiry", () => {
    const dated = toInstrument(rowOf(usdm, "BTCUSDT_260925"), "usdm");
    expect(dated.kind).toBe("future");
    expect(dated.expiry).toBe("2026-09-25T08:00:00.000Z");
    expect(dated.normalised).toBe("BTC/USDT:FUT@2026-09-25");
  });

  test("a multiplier-prefixed base is taken from metadata, never from the string", () => {
    const pepe = toInstrument(rowOf(usdm, "1000PEPEUSDT"), "usdm");
    // Binance says the base asset is `1000PEPE`. Any attempt to strip the prefix
    // would report a size 1000x wrong.
    expect(pepe.base).toBe("1000PEPE");
    expect(pepe.quote).toBe("USDT");
  });

  test("a tokenised commodity perpetual stays a perpetual", () => {
    const gold = toInstrument(rowOf(usdm, "XAUUSDT"), "usdm");
    expect(gold.kind).toBe("perp");
    expect(gold.base).toBe("XAU");
    expect((gold.raw as { underlyingType?: string }).underlyingType).toBe("COMMODITY");
  });
});

describe("COIN-M futures instruments", () => {
  test("status is read from contractStatus, which is the field COIN-M uses", () => {
    const row = rowOf(coinm, "BTCUSD_PERP");
    expect(row.status).toBeUndefined();
    expect(row.contractStatus).toBe("TRADING");
    expect(toInstrument(row, "coinm").active).toBe(true);
  });

  test("an inverse perpetual settles in the base asset and trades whole contracts", () => {
    const perp = toInstrument(rowOf(coinm, "BTCUSD_PERP"), "coinm");
    expect(perp.settle).toBe("BTC");
    expect(perp.contractSize).toBe(100);
    expect(perp.quantityPrecision).toBe(0);
    // The settle asset is in the name because BTC/USD-BTC:PERP and BTC/USDT:PERP are
    // different markets with different P&L behaviour.
    expect(perp.normalised).toBe("BTC/USD-BTC:PERP");
  });

  test("a dated inverse contract keeps both its expiry and its settle asset", () => {
    const dated = toInstrument(rowOf(coinm, "BTCUSD_260925"), "coinm");
    expect(dated.kind).toBe("future");
    expect(dated.normalised).toBe("BTC/USD-BTC:FUT@2026-09-25");
  });
});

describe("the symbol table", () => {
  const table = new BinanceSymbolTable()
    .add(spot.symbols, "spot")
    .add(usdm.symbols, "usdm")
    .add(coinm.symbols, "coinm");

  test("resolves a known symbol from metadata", () => {
    expect(table.parse("1000PEPEUSDT", "usdm")).toMatchObject({
      base: "1000PEPE",
      quote: "USDT",
      kind: "perp",
      settle: "USDT",
    });
    expect(table.size).toBe(spot.symbols.length + usdm.symbols.length + coinm.symbols.length);
  });

  test("BTCUSDT spot and BTCUSDT perpetual do not overwrite each other", () => {
    // The collision that makes the key a pair rather than a symbol. Both fixtures
    // contain BTCUSDT; a symbol-keyed table would report one of these twice.
    expect(table.parse("BTCUSDT", "spot")).toMatchObject({ kind: "spot", normalised: "BTC/USDT" });
    expect(table.parse("BTCUSDT", "usdm")).toMatchObject({
      kind: "perp",
      normalised: "BTC/USDT:PERP",
      settle: "USDT",
    });
  });

  test("instruments can be narrowed to the segment being written", () => {
    expect(
      table
        .instruments("coinm")
        .map((row) => row.providerSymbol)
        .sort(),
    ).toEqual(["BTCUSD_260925", "BTCUSD_PERP", "ETHUSD_PERP"]);
  });

  test("falls back to shape for a delisted symbol that is no longer listed", () => {
    // A 2023 fill on a pair Binance has since removed. It still has to render.
    expect(table.parse("SRMUSDT", "spot")).toMatchObject({
      base: "SRM",
      quote: "USDT",
      kind: "spot",
      normalised: "SRM/USDT",
    });
  });

  test("prefers the longer quote asset when both would match", () => {
    expect(parseSymbolShape("ETHFDUSD", "spot").quote).toBe("FDUSD");
    expect(parseSymbolShape("BTCUSDT", "spot").quote).toBe("USDT");
  });

  test("an unclassifiable symbol says so instead of guessing", () => {
    const parsed = parseSymbolShape("WEIRDTOKEN", "spot");
    expect(parsed.base).toBe("WEIRDTOKEN");
    expect(parsed.quote).toBe("");
    expect(parsed.normalised).toBe("WEIRDTOKEN");
  });

  test("shape parsing recognises the two suffixes Binance uses", () => {
    expect(parseSymbolShape("BTCUSD_PERP", "coinm")).toMatchObject({
      base: "BTC",
      quote: "USD",
      kind: "perp",
      settle: "BTC",
    });
    expect(parseSymbolShape("BTCUSDT_251226", "usdm")).toMatchObject({
      kind: "future",
      expiry: "2025-12-26T00:00:00.000Z",
    });
  });
});
