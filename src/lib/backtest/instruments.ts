/**
 * FFB-009 — the versioned instrument registry and currency-correct position sizing.
 *
 * WHY A REGISTRY AND NOT `instrumentSpec()`
 * `instrument.ts` infers an instrument's class from its NAME (a regex for "ends in JPY",
 * "starts with BTC"), which is fine for picking a default cost estimate and wrong for
 * money: a contract size, a lot step or a minimum quantity cannot be read off a ticker.
 * This registry is an explicit allow-list. An instrument that is not in it has NO
 * contract, and a run on it is sized the legacy way and labelled indicative — never given
 * a guessed contract. Formatting is normalised ("EUR/USD" -> "EURUSD"); a broker suffix
 * ("EURUSD.pro") is not stripped, because it can denote a different contract.
 *
 * WHAT IS (AND IS NOT) AUTHORITATIVE
 *  - FX entries use the standard retail convention: 1 lot = 100,000 units of the base
 *    currency, 0.01-lot step and minimum, pip 0.0001 (0.01 when JPY is the quote), quotes
 *    to a tenth of a pip. That is a CONVENTION, not a specific broker's sheet; the maximum
 *    (100 lots) is a registry cap, and a trader's broker may differ.
 *  - Crypto entries are spot pairs with the venue's published lot/price filters as recorded
 *    when the registry was written. They were not re-verified against the live venue from
 *    the build environment; `provenance` says so on every run.
 *  - Metals, indices and equities are NOT in the registry (out of scope for SPR-06).
 *
 * Bump INSTRUMENT_REGISTRY_VERSION when any entry is added, removed or changed, and the
 * entry's own `specVersion`.
 */
import type { ConversionRecord, InstrumentContract } from "../types/quant";

export const INSTRUMENT_REGISTRY_VERSION = "ir-1";
export const SIZING_VERSION = "sz-1";

const FX_NOTE =
  "Standard retail FX convention (1 lot = 100,000 base units, 0.01-lot step and minimum, " +
  "fractional-pip quotes). Not a specific broker's contract sheet; the 100-lot maximum is a " +
  "registry cap. Check your broker's specification.";

/** One explicitly declared FX pair. The JPY rule applies to the DECLARED quote currency. */
function fx(base: string, quote: string): InstrumentContract {
  const jpy = quote === "JPY";
  const symbol = `${base}${quote}`;
  return {
    symbol,
    assetClass: "fx",
    base,
    quote,
    contractSize: 100_000,
    quantityUnit: "lot",
    minQuantity: 0.01,
    maxQuantity: 100,
    quantityStep: 0.01,
    tickSize: jpy ? 0.001 : 0.00001,
    pipSize: jpy ? 0.01 : 0.0001,
    pricePrecision: jpy ? 3 : 5,
    minNotional: null,
    products: ["fx_spot"],
    calendar: "fx-newyork",
    specVersion: `${symbol}@1`,
    provenance: {
      source: "FortaFlow instrument registry ir-1",
      basis: "convention",
      note: FX_NOTE,
    },
  };
}

const CRYPTO_NOTE =
  "Spot pair; quantity step, minimum, maximum, tick and minimum notional as published by the " +
  "venue's exchange filters when this registry was written. Not re-verified against the live " +
  "venue in this build.";

function cryptoSpot(
  base: string,
  quote: string,
  f: {
    step: number;
    min: number;
    max: number;
    tick: number;
    precision: number;
    minNotional: number;
  },
): InstrumentContract {
  const symbol = `${base}${quote}`;
  return {
    symbol,
    assetClass: "crypto",
    base,
    quote,
    contractSize: 1,
    quantityUnit: "coin",
    minQuantity: f.min,
    maxQuantity: f.max,
    quantityStep: f.step,
    tickSize: f.tick,
    pipSize: null,
    pricePrecision: f.precision,
    minNotional: f.minNotional,
    products: ["spot"],
    calendar: "crypto-utc",
    specVersion: `${symbol}@1`,
    provenance: {
      source: "FortaFlow instrument registry ir-1",
      basis: "venue-published",
      note: CRYPTO_NOTE,
    },
  };
}

const ENTRIES: readonly InstrumentContract[] = [
  // USD majors
  fx("EUR", "USD"),
  fx("GBP", "USD"),
  fx("AUD", "USD"),
  fx("NZD", "USD"),
  fx("USD", "JPY"),
  fx("USD", "CHF"),
  fx("USD", "CAD"),
  // Crosses
  fx("EUR", "GBP"),
  fx("EUR", "JPY"),
  fx("GBP", "JPY"),
  fx("EUR", "CHF"),
  fx("AUD", "JPY"),
  // Crypto spot
  cryptoSpot("BTC", "USDT", {
    step: 0.00001,
    min: 0.00001,
    max: 9000,
    tick: 0.01,
    precision: 2,
    minNotional: 5,
  }),
  cryptoSpot("ETH", "USDT", {
    step: 0.0001,
    min: 0.0001,
    max: 9000,
    tick: 0.01,
    precision: 2,
    minNotional: 5,
  }),
];

const BY_SYMBOL = new Map(ENTRIES.map((c) => [c.symbol, Object.freeze({ ...c })]));

export const INSTRUMENT_CONTRACTS: readonly InstrumentContract[] = Object.freeze([
  ...BY_SYMBOL.values(),
]);

/** Account currencies the sizing UI offers. */
export const ACCOUNT_CURRENCIES = [
  "USD",
  "EUR",
  "GBP",
  "JPY",
  "CHF",
  "AUD",
  "CAD",
  "USDT",
] as const;
export const DEFAULT_ACCOUNT_CURRENCY = "USD";

/**
 * Formatting-only normalisation: upper case, separators removed, and the symbol part of a
 * canonical `venue:product:SYMBOL` id. Nothing else — no suffix stripping, no aliases.
 */
export function normaliseSymbol(instrument: string): string {
  const last = instrument.includes(":")
    ? instrument.slice(instrument.lastIndexOf(":") + 1)
    : instrument;
  return last.toUpperCase().replace(/[\s/_-]/g, "");
}

/**
 * The registry contract for an instrument, or null. `productType`, when known, must be one
 * the contract applies to: a BTCUSDT perpetual is not the BTCUSDT spot contract.
 */
export function resolveContract(
  instrument: string,
  productType?: string,
): InstrumentContract | null {
  const contract = BY_SYMBOL.get(normaliseSymbol(instrument)) ?? null;
  if (!contract) return null;
  if (productType && !contract.products.includes(productType)) return null;
  return contract;
}

/** Problems with a contract that would make sizing meaningless. Empty = usable. */
export function validateContract(c: InstrumentContract): string[] {
  const problems: string[] = [];
  const positive: [string, number][] = [
    ["contractSize", c.contractSize],
    ["minQuantity", c.minQuantity],
    ["maxQuantity", c.maxQuantity],
    ["quantityStep", c.quantityStep],
    ["tickSize", c.tickSize],
  ];
  for (const [k, v] of positive)
    if (!(Number.isFinite(v) && v > 0)) problems.push(`${k} must be a positive number`);
  if (c.maxQuantity < c.minQuantity) problems.push("maxQuantity is below minQuantity");
  if (c.pipSize !== null && !(c.pipSize > 0)) problems.push("pipSize must be positive or null");
  if (!/^[A-Z]{3,5}$/.test(c.base) || !/^[A-Z]{3,5}$/.test(c.quote))
    problems.push("base/quote must be currency codes");
  if (!c.specVersion) problems.push("specVersion is required");
  return problems;
}

export interface AccountSettings {
  currency: string;
  currencySource: "user" | "default";
  /**
   * A fixed quote->account rate the trader supplied, for pairs where neither currency is
   * the account currency (e.g. EURGBP on a USD account needs GBP->USD). Applied to every
   * fill: the run is then exact only to the extent that rate held.
   */
  fixedRate?: { rate: number; source: string; asOf: string };
}

/**
 * How quote-currency money becomes account money for this run:
 *  - quote = account            -> 1 (identity);
 *  - base = account             -> 1 / price, from the instrument's own fill price (exact at
 *                                  each fill: USDJPY on a USD account converts JPY at 1/USDJPY);
 *  - otherwise a trader-supplied fixed rate, or UNAVAILABLE (the run is then indicative).
 * Never a guessed or hard-coded market rate; USDT is not assumed to equal USD.
 */
export function conversionFor(
  contract: InstrumentContract,
  account: AccountSettings,
): ConversionRecord {
  const acct = account.currency.toUpperCase();
  if (contract.quote === acct) {
    return {
      kind: "identity",
      rate: 1,
      source: `${contract.quote} is the account currency`,
      asOf: null,
      pair: null,
    };
  }
  if (contract.base === acct) {
    return {
      kind: "inverse-instrument-price",
      rate: null,
      source: `${contract.quote} converted to ${acct} at 1 / ${contract.symbol} fill price`,
      asOf: "at each fill",
      pair: contract.symbol,
    };
  }
  const fixed = account.fixedRate;
  if (fixed && Number.isFinite(fixed.rate) && fixed.rate > 0) {
    return {
      kind: "fixed-user-rate",
      rate: fixed.rate,
      source: fixed.source || "rate entered by the trader",
      asOf: fixed.asOf || null,
      pair: `${contract.quote}${acct}`,
    };
  }
  return {
    kind: "unavailable",
    rate: null,
    source: `No ${contract.quote}->${acct} rate was supplied`,
    asOf: null,
    pair: `${contract.quote}${acct}`,
  };
}

/** Quote -> account multiplier at a given price, or null when unavailable. */
export function quoteToAccount(conversion: ConversionRecord, price: number): number | null {
  switch (conversion.kind) {
    case "identity":
      return 1;
    case "inverse-instrument-price":
      return price > 0 && Number.isFinite(price) ? 1 / price : null;
    case "fixed-user-rate":
      return conversion.rate;
    case "unavailable":
      return null;
  }
}

/** Decimal places in a step like 0.01 or 0.00001. */
function stepDecimals(step: number): number {
  const s = step.toString();
  if (s.includes("e-")) return Number(s.split("e-")[1]);
  return s.includes(".") ? s.split(".")[1]!.length : 0;
}

/** Floor `value` to a multiple of `step`, robust to binary fractions (0.29 / 0.01). */
export function floorToStep(value: number, step: number): number {
  const d = stepDecimals(step);
  const units = Math.floor(value / step + 1e-9);
  return Number((units * step).toFixed(d));
}

export type SizingOutcome =
  | {
      ok: true;
      /** In the contract's quantity unit (lots or coins), rounded down to the step. */
      quantity: number;
      /** quantity x contractSize: the base-currency units the P&L arithmetic uses. */
      baseUnits: number;
      /** Account money the trade risks at the stop, after rounding. */
      riskAmount: number;
      targetRiskAmount: number;
      clampedToMaximum: boolean;
    }
  | {
      ok: false;
      reason: "below-minimum" | "below-min-notional" | "no-conversion" | "invalid-input";
      detail: string;
    };

/**
 * Size one position from risk, in the contract's units, never exceeding the target risk:
 *   lossPerUnitAccount = stopDistance x contractSize x quoteToAccount(entry)
 *   quantity           = floor_to_step( equity x risk% / lossPerUnitAccount ), capped at max
 * Below the minimum quantity (or minimum notional) the trade is declined, not rounded up —
 * rounding up would risk more than the trader asked for.
 */
export function sizePosition(input: {
  contract: InstrumentContract;
  conversion: ConversionRecord;
  equity: number;
  riskPct: number;
  entryPrice: number;
  stopDistance: number;
}): SizingOutcome {
  const { contract, conversion, equity, riskPct, entryPrice, stopDistance } = input;
  if (![equity, riskPct, entryPrice, stopDistance].every((v) => Number.isFinite(v) && v > 0)) {
    return {
      ok: false,
      reason: "invalid-input",
      detail: "equity, risk, entry and stop distance must be positive",
    };
  }
  const rate = quoteToAccount(conversion, entryPrice);
  if (rate === null) return { ok: false, reason: "no-conversion", detail: conversion.source };
  const targetRiskAmount = (equity * riskPct) / 100;
  const lossPerUnit = stopDistance * contract.contractSize * rate;
  const raw = targetRiskAmount / lossPerUnit;
  let quantity = floorToStep(raw, contract.quantityStep);
  let clampedToMaximum = false;
  if (quantity > contract.maxQuantity) {
    quantity = contract.maxQuantity;
    clampedToMaximum = true;
  }
  if (quantity < contract.minQuantity) {
    return {
      ok: false,
      reason: "below-minimum",
      detail: `${raw.toPrecision(3)} ${contract.quantityUnit}s is below the minimum of ${contract.minQuantity}`,
    };
  }
  const baseUnits = quantity * contract.contractSize;
  if (contract.minNotional !== null && baseUnits * entryPrice < contract.minNotional) {
    return {
      ok: false,
      reason: "below-min-notional",
      detail: `order value ${(baseUnits * entryPrice).toFixed(2)} ${contract.quote} is below the minimum ${contract.minNotional}`,
    };
  }
  return {
    ok: true,
    quantity,
    baseUnits,
    riskAmount: quantity * lossPerUnit,
    targetRiskAmount,
    clampedToMaximum,
  };
}

/** Pip value per one quantity unit, in the quote currency (EURUSD: 10 USD per lot). */
export function pipValuePerUnit(contract: InstrumentContract): number | null {
  return contract.pipSize === null ? null : contract.pipSize * contract.contractSize;
}
