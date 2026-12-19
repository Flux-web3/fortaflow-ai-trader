/**
 * FFB-009 — instrument registry and currency-correct sizing.
 *
 * Every expected number below is worked out by hand from the standard pip-value formula
 * (pip value per lot = pip size x contract size, converted to the account currency) and
 * written in the comment beside it, so the test checks the code against arithmetic a
 * trader can redo on paper — not against the code's own output.
 */
import { describe, expect, test } from "bun:test";

import { runBacktest } from "../../src/lib/backtest/engine.ts";
import {
  conversionFor,
  floorToStep,
  INSTRUMENT_CONTRACTS,
  INSTRUMENT_REGISTRY_VERSION,
  normaliseSymbol,
  pipValuePerUnit,
  quoteToAccount,
  resolveContract,
  sizePosition,
  validateContract,
  type AccountSettings,
} from "../../src/lib/backtest/instruments.ts";
import type { InstrumentContract } from "../../src/lib/types/quant.ts";
import { longStrategy, NO_COSTS, runInput, toCandles, type BarSpec } from "./fixtures.ts";

const USD: AccountSettings = { currency: "USD", currencySource: "user" };
const acct = (currency: string, fixedRate?: AccountSettings["fixedRate"]): AccountSettings => ({
  currency,
  currencySource: "user",
  ...(fixedRate ? { fixedRate } : {}),
});
const must = (symbol: string): InstrumentContract => {
  const c = resolveContract(symbol);
  if (!c) throw new Error(`${symbol} missing from registry`);
  return c;
};

describe("registry contents (AC-007.1, AC-007.3)", () => {
  test("every entry validates and carries a version and provenance", () => {
    expect(INSTRUMENT_CONTRACTS.length).toBeGreaterThanOrEqual(14);
    for (const c of INSTRUMENT_CONTRACTS) {
      expect(validateContract(c)).toEqual([]);
      expect(c.specVersion).toBe(`${c.symbol}@1`);
      expect(c.provenance.source).toContain(INSTRUMENT_REGISTRY_VERSION);
      expect(c.provenance.note.length).toBeGreaterThan(20);
    }
  });

  test("EURUSD: 100,000 base units per lot, pip 0.0001, pip value 10 USD per lot", () => {
    const c = must("EURUSD");
    expect([c.base, c.quote, c.contractSize, c.pipSize, c.tickSize, c.pricePrecision]).toEqual([
      "EUR",
      "USD",
      100_000,
      0.0001,
      0.00001,
      5,
    ]);
    expect([c.minQuantity, c.quantityStep, c.maxQuantity]).toEqual([0.01, 0.01, 100]);
    expect(pipValuePerUnit(c)).toBeCloseTo(10, 10);
  });

  test("USDJPY: pip 0.01 because JPY is the declared quote; pip value 1,000 JPY per lot", () => {
    const c = must("USDJPY");
    expect([c.pipSize, c.tickSize, c.pricePrecision]).toEqual([0.01, 0.001, 3]);
    expect(pipValuePerUnit(c)).toBeCloseTo(1000, 10);
  });

  test("crypto spot BTCUSDT: quantity in coins, no pip, venue filters recorded", () => {
    const c = must("BTCUSDT");
    expect([c.assetClass, c.quantityUnit, c.contractSize, c.pipSize]).toEqual([
      "crypto",
      "coin",
      1,
      null,
    ]);
    expect([c.minQuantity, c.quantityStep, c.minNotional]).toEqual([0.00001, 0.00001, 5]);
    expect(c.provenance.basis).toBe("venue-published");
    expect(c.provenance.note).toContain("Not re-verified");
  });
});

describe("no specification is inferred from a name (AC-007.5)", () => {
  test("formatting is normalised, but nothing else", () => {
    expect(normaliseSymbol("eur/usd")).toBe("EURUSD");
    expect(normaliseSymbol("binance:spot:BTCUSDT")).toBe("BTCUSDT");
    expect(resolveContract("EUR/USD")?.symbol).toBe("EURUSD");
  });

  test("a broker suffix, an unlisted pair, a metal and an index have NO contract", () => {
    for (const s of ["EURUSD.pro", "GBPCHF", "XAUUSD", "US100", "SOLUSDT", "AAPL"]) {
      expect(resolveContract(s)).toBeNull();
    }
  });

  test("a perpetual never resolves to the spot contract of the same symbol", () => {
    expect(resolveContract("BTCUSDT", "spot")?.symbol).toBe("BTCUSDT");
    expect(resolveContract("BTCUSDT", "linear_perpetual")).toBeNull();
    expect(resolveContract("EURUSD", "fx_spot")?.symbol).toBe("EURUSD");
    expect(resolveContract("EURUSD", "spot")).toBeNull();
  });

  test("invalid metadata is reported, field by field", () => {
    const bad: InstrumentContract = {
      ...must("EURUSD"),
      contractSize: 0,
      quantityStep: Number.NaN,
      maxQuantity: 0.001,
      pipSize: -1,
      quote: "us",
      specVersion: "",
    };
    const problems = validateContract(bad);
    expect(problems).toContain("contractSize must be a positive number");
    expect(problems).toContain("quantityStep must be a positive number");
    expect(problems).toContain("maxQuantity is below minQuantity");
    expect(problems).toContain("pipSize must be positive or null");
    expect(problems).toContain("base/quote must be currency codes");
    expect(problems).toContain("specVersion is required");
  });
});

describe("conversion to the account currency (AC-007.2)", () => {
  test("quote = account is identity; base = account is 1 / price; else a supplied rate", () => {
    expect(conversionFor(must("EURUSD"), USD).kind).toBe("identity");
    const inv = conversionFor(must("USDJPY"), USD);
    expect(inv.kind).toBe("inverse-instrument-price");
    expect(quoteToAccount(inv, 150)).toBeCloseTo(1 / 150, 12);
    const none = conversionFor(must("EURGBP"), USD);
    expect(none.kind).toBe("unavailable");
    expect(quoteToAccount(none, 0.85)).toBeNull();
    const fixed = conversionFor(
      must("EURGBP"),
      acct("USD", { rate: 1.25, source: "broker statement", asOf: "2026-11-20" }),
    );
    expect(fixed).toMatchObject({
      kind: "fixed-user-rate",
      rate: 1.25,
      pair: "GBPUSD",
      asOf: "2026-11-20",
    });
  });

  test("USDT is not assumed to be USD", () => {
    expect(conversionFor(must("BTCUSDT"), USD).kind).toBe("unavailable");
    expect(conversionFor(must("BTCUSDT"), acct("USDT")).kind).toBe("identity");
  });

  test("a non-positive or non-finite supplied rate is not used", () => {
    for (const rate of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(conversionFor(must("EURGBP"), acct("USD", { rate, source: "x", asOf: "" })).kind).toBe(
        "unavailable",
      );
    }
  });
});

describe("worked sizing examples (AC-007.4): equity 10,000, risk 1% = 100 account units", () => {
  const size = (
    symbol: string,
    account: AccountSettings,
    entryPrice: number,
    stopDistance: number,
    equity = 10_000,
  ) =>
    sizePosition({
      contract: must(symbol),
      conversion: conversionFor(must(symbol), account),
      equity,
      riskPct: 1,
      entryPrice,
      stopDistance,
    });

  test("EURUSD, USD account, 20-pip stop: 100 / (20 x 10 USD) = 0.50 lots, risk 100.00 USD", () => {
    const r = size("EURUSD", USD, 1.1, 0.002);
    expect(r).toMatchObject({ ok: true, quantity: 0.5, baseUnits: 50_000 });
    if (r.ok) expect(r.riskAmount).toBeCloseTo(100, 8);
  });

  test("USDJPY at 150.00, USD account, 30-pip stop: pip value 1000/150 = 6.667 USD; 100 / (30 x 6.667) = 0.50 lots", () => {
    const r = size("USDJPY", USD, 150, 0.3);
    expect(r).toMatchObject({ ok: true, quantity: 0.5, baseUnits: 50_000 });
    if (r.ok) expect(r.riskAmount).toBeCloseTo(100, 8);
  });

  test("EURUSD on a EUR account at 1.1000: pip value 10/1.1 = 9.0909 EUR; 100 / (20 x 9.0909) = 0.55 lots", () => {
    const r = size("EURUSD", acct("EUR"), 1.1, 0.002);
    expect(r).toMatchObject({ ok: true, quantity: 0.55 });
    if (r.ok) expect(r.riskAmount).toBeCloseTo(100, 8);
  });

  test("EURGBP cross on a GBP account, 15-pip stop: 100 / (15 x 10 GBP) = 0.6667 -> 0.66 lots, risk 99.00 GBP", () => {
    const r = size("EURGBP", acct("GBP"), 0.85, 0.0015);
    expect(r).toMatchObject({ ok: true, quantity: 0.66 });
    if (r.ok) expect(r.riskAmount).toBeCloseTo(99, 8);
  });

  test("EURGBP cross on a USD account at GBPUSD 1.25: pip value 12.5 USD; 100 / 187.5 = 0.5333 -> 0.53 lots, risk 99.375 USD", () => {
    const r = size(
      "EURGBP",
      acct("USD", { rate: 1.25, source: "statement", asOf: "2026-11-20" }),
      0.85,
      0.0015,
    );
    expect(r).toMatchObject({ ok: true, quantity: 0.53 });
    if (r.ok) expect(r.riskAmount).toBeCloseTo(99.375, 8);
  });

  test("EURGBP on a USD account with no rate: blocked, not guessed", () => {
    expect(size("EURGBP", USD, 0.85, 0.0015)).toMatchObject({ ok: false, reason: "no-conversion" });
  });

  test("BTCUSDT at 60,000, USDT account, 600 stop: 100 / 600 = 0.1666666 -> 0.16666 BTC, risk 99.996 USDT", () => {
    const r = size("BTCUSDT", acct("USDT"), 60_000, 600);
    expect(r).toMatchObject({ ok: true, quantity: 0.16666 });
    if (r.ok) expect(r.riskAmount).toBeCloseTo(99.996, 8);
  });

  test("rounding is always DOWN, so realised risk never exceeds the target", () => {
    for (const stop of [0.0011, 0.0013, 0.0017, 0.0019, 0.0023, 0.0029, 0.0031]) {
      const r = size("EURUSD", USD, 1.1, stop);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.riskAmount).toBeLessThanOrEqual(r.targetRiskAmount + 1e-9);
        expect(Math.abs(r.quantity * 100 - Math.round(r.quantity * 100))).toBeLessThan(1e-9);
      }
    }
  });

  test("below the minimum quantity the trade is declined (not rounded up)", () => {
    // 1% of 100 = 1 USD over a 50-pip stop: 1 / (50 x 10) = 0.002 lots < 0.01.
    expect(size("EURUSD", USD, 1.1, 0.005, 100)).toMatchObject({
      ok: false,
      reason: "below-minimum",
    });
  });

  test("below the venue's minimum notional the trade is declined", () => {
    // 1% of 30 = 0.30 USDT over a 6,000 stop: 0.00005 BTC (above the 0.00001 minimum), but
    // 0.00005 x 60,000 = 3 USDT notional < the 5 USDT minimum.
    expect(size("BTCUSDT", acct("USDT"), 60_000, 6000, 30)).toMatchObject({
      ok: false,
      reason: "below-min-notional",
    });
  });

  test("above the maximum quantity the size is capped and flagged", () => {
    const r = size("EURUSD", USD, 1.1, 0.0001, 100_000_000);
    expect(r).toMatchObject({ ok: true, quantity: 100, clampedToMaximum: true });
  });

  test("invalid inputs are refused", () => {
    expect(size("EURUSD", USD, 1.1, 0)).toMatchObject({ ok: false, reason: "invalid-input" });
    expect(size("EURUSD", USD, Number.NaN, 0.002)).toMatchObject({
      ok: false,
      reason: "invalid-input",
    });
  });

  test("floorToStep survives binary fractions", () => {
    expect(floorToStep(0.29, 0.01)).toBe(0.29);
    // 1.15 - 0.57 is 0.5799999999999998 in binary: it MEANS 0.58 and must not floor to 0.57.
    expect(floorToStep(1.15 - 0.57, 0.01)).toBe(0.58);
    // A value genuinely below the step floors down.
    expect(floorToStep(0.5799999, 0.01)).toBe(0.57);
    expect(floorToStep(0.16666666, 0.00001)).toBe(0.16666);
  });
});

/** Flat, then a cross above `trigger`, then a steady climb that reaches a 2R target. */
function climbSeries(base: number, trigger: number, wick: number, stepUp: number): BarSpec[] {
  const bars: BarSpec[] = [];
  for (let i = 0; i < 40; i += 1)
    bars.push({ open: base, high: base + wick, low: base - wick, close: base });
  const crossClose = trigger + wick / 2;
  bars.push({ open: base, high: crossClose + wick, low: base - wick, close: crossClose });
  let o = crossClose;
  for (let i = 0; i < 10; i += 1) {
    const c = o + stepUp;
    bars.push({ open: o, high: c + wick, low: o - wick, close: c });
    o = c;
  }
  for (let i = 0; i < 20; i += 1) bars.push({ open: o, high: o + wick, low: o - wick, close: o });
  return bars;
}

const cross = (level: number) => ({
  id: "c1",
  category: "price" as const,
  subject: "Price",
  operator: "crosses_above" as const,
  value: String(level),
  join: "IF" as const,
});

describe("the engine in contract mode", () => {
  const eurusd = toCandles(climbSeries(1.099, 1.1, 0.0002, 0.001));
  const usdjpy = toCandles(climbSeries(149.9, 150, 0.02, 0.1));

  test("EURUSD on a USD account: identical trades and P&L to the legacy sizing (5 lots = 500,000 units)", () => {
    const s = longStrategy([cross(1.1)], { stopLoss: "20 pips", takeProfit: "2R" });
    const legacy = runBacktest(runInput(s, eurusd, { instrument: "EURUSD", costs: NO_COSTS }));
    const contract = runBacktest(
      runInput(s, eurusd, { instrument: "EURUSD", costs: NO_COSTS, account: USD }),
    );
    expect(contract.trades.length).toBe(1);
    expect(contract.trades.map((t) => [t.entry, t.exit, t.pnl, t.units])).toEqual(
      legacy.trades.map((t) => [t.entry, t.exit, t.pnl, t.units]),
    );
    expect(contract.trades[0]!.units).toBeCloseTo(500_000, 6);
    expect(contract.diagnostics.sizing).toMatchObject({
      mode: "contract",
      indicative: false,
      accountCurrency: "USD",
      conversion: { kind: "identity" },
      contract: { symbol: "EURUSD", specVersion: "EURUSD@1", registryVersion: "ir-1" },
      rounding: "floor-to-quantity-step",
    });
    expect(legacy.diagnostics.sizing).toMatchObject({ mode: "risk-normalised", indicative: true });
    expect(
      legacy.diagnostics.notes.some((n) => n.startsWith("Money values in this run are indicative")),
    ).toBe(true);
  });

  test("USDJPY on a USD account: P&L converted from JPY at 1 / exit price (legacy was ~150x off)", () => {
    const s = longStrategy([cross(150)], { stopLoss: "20 pips", takeProfit: "2R" });
    const legacy = runBacktest(runInput(s, usdjpy, { instrument: "USDJPY", costs: NO_COSTS }));
    const r = runBacktest(
      runInput(s, usdjpy, { instrument: "USDJPY", costs: NO_COSTS, account: USD }),
    );
    const t = r.trades[0]!;
    // Risk 1,000 USD over a 0.20 stop at entry 150.01: lots = 1000 / (0.2 x 100,000 / 150.01)
    // = 7.50045 -> 7.50 lots = 750,000 USD; gain 0.40 JPY per unit = 300,000 JPY.
    expect(t.units).toBeCloseTo(750_000, 6);
    expect(t.pnl).toBeCloseTo((0.4 * 750_000) / t.exit, 1);
    expect(t.rMultiple).toBe(legacy.trades[0]!.rMultiple);
    // Legacy: units = 1000 / 0.2 = 5,000 and a "P&L" of 0.4 x 5,000 = 2,000 that is really JPY.
    expect(legacy.trades[0]!.pnl).toBeCloseTo(2000, 6);
    expect(r.diagnostics.sizing?.conversion?.kind).toBe("inverse-instrument-price");
    expect(r.diagnostics.sizing?.actualRiskPct?.max).toBeLessThanOrEqual(1);
  });

  test("an unknown instrument runs risk-normalised and says why", () => {
    const s = longStrategy([cross(1.1)], { stopLoss: "20 pips", takeProfit: "2R" });
    const r = runBacktest(
      runInput(s, eurusd, { instrument: "EURUSD.pro", costs: NO_COSTS, account: USD }),
    );
    expect(r.diagnostics.sizing?.mode).toBe("risk-normalised");
    expect(r.diagnostics.instrumentContract).toBeNull();
    expect(r.diagnostics.sizing?.reasons.join(" ")).toContain(
      "has no contract in instrument registry ir-1",
    );
  });

  test("a cross without a rate runs risk-normalised (indicative), with a rate it runs in contract mode", () => {
    const eurgbp = toCandles(climbSeries(0.849, 0.85, 0.0002, 0.001));
    const s = longStrategy([cross(0.85)], { stopLoss: "20 pips", takeProfit: "2R" });
    const blocked = runBacktest(
      runInput(s, eurgbp, { instrument: "EURGBP", costs: NO_COSTS, account: USD }),
    );
    expect(blocked.diagnostics.sizing).toMatchObject({ mode: "risk-normalised", indicative: true });
    expect(blocked.diagnostics.sizing?.conversion?.kind).toBe("unavailable");
    const fixed = runBacktest(
      runInput(s, eurgbp, {
        instrument: "EURGBP",
        costs: NO_COSTS,
        account: acct("USD", { rate: 1.25, source: "statement", asOf: "2026-11-20" }),
      }),
    );
    expect(fixed.diagnostics.sizing).toMatchObject({
      mode: "contract",
      conversion: { kind: "fixed-user-rate", rate: 1.25 },
    });
    // Risk 1,000 USD / (0.002 x 100,000 x 1.25) = 4.00 lots; 0.004 GBP x 400,000 x 1.25 = 2,000 USD.
    expect(fixed.trades[0]!.pnl).toBeCloseTo(2000, 6);
  });

  test("a size below the minimum declines the trade and counts it", () => {
    const s = longStrategy([cross(1.1)], { stopLoss: "20 pips", takeProfit: "2R" });
    const r = runBacktest(
      runInput(s, eurusd, {
        instrument: "EURUSD",
        costs: NO_COSTS,
        account: USD,
        initialCapital: 100,
      }),
    );
    expect(r.trades.length).toBe(0);
    expect(r.diagnostics.sizing?.declinedBelowMinimum).toBe(1);
  });
});
