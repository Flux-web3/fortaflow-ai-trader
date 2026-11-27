/**
 * FFB-105 — MAVI unit, notional, currency and time conversions. Exact decimals, explicit
 * scales, and fail-closed on anything not implemented (inverse/unsupported contracts, a
 * conversion rate in the wrong direction or too far from the observation time, raw
 * quantities in different units).
 *
 * Every result states the basis it was computed on: whether all contract fields it used
 * were `verified`, or some were unverified/synthetic — so a fixture-based number can never
 * pass as a verified one.
 */
import { compareDecimal, decimal, isPositive, multiply, type Decimal } from "../vie/decimal";
import { divideToScale, floorToStep, isMultipleOf } from "./decimalMath";
import {
  requireSupportedContract,
  UnsupportedMaviContract,
  type FieldProvenance,
  type MaviInstrument,
  type SessionSpec,
} from "./instrument";
import type { MaviObservation } from "./measures";

export class ConversionError extends Error {
  override name = "ConversionError";
}

export type Basis = "verified" | "unverified_metadata" | "synthetic_metadata";

function basisOf(...p: FieldProvenance[]): Basis {
  if (p.includes("synthetic")) return "synthetic_metadata";
  if (p.includes("unverified")) return "unverified_metadata";
  return "verified";
}

export interface Money {
  amount: Decimal;
  currency: string;
  basis: Basis;
}

/**
 * Spot FX/metal quote turnover (AC-7): executed base quantity × trade price, in the quote
 * currency. Only an executed-quantity observation in base units qualifies — tick counts,
 * quote counts and depth are not traded quantity.
 */
export function spotQuoteTurnover(
  obs: MaviObservation,
  instrument: MaviInstrument,
  tradePrice: Decimal,
): Money {
  requireSupportedContract(instrument);
  if (instrument.contractType !== "spot" && instrument.contractType !== "spot_cfd") {
    throw new ConversionError(`${instrument.id}: spot turnover applies to spot instruments only`);
  }
  if (obs.measureType !== "EXECUTED_TRADE_VOLUME" && obs.measureType !== "VENUE_TRADE_FLOW") {
    throw new ConversionError(`${obs.measureType} is not executed quantity; turnover is undefined`);
  }
  if (obs.unit !== "base_units")
    throw new ConversionError(`turnover needs base units, got ${obs.unit}`);
  if (obs.state !== "measured" && obs.state !== "measured_zero") {
    throw new ConversionError(`observation is ${obs.state}; no turnover`);
  }
  if (!isPositive(tradePrice)) throw new ConversionError("trade price must be positive");
  return {
    amount: multiply(obs.value!, tradePrice),
    currency: instrument.quote,
    basis: basisOf(instrument.quotation.provenance),
  };
}

/**
 * Futures notional (AC-8): contracts × contract size × price, in the price (quote)
 * currency, using the contract version in effect at the trade time. Linear futures only;
 * inverse/unknown contracts fail closed.
 */
export function futuresNotional(
  contracts: Decimal,
  instrumentAtTrade: MaviInstrument,
  tradePrice: Decimal,
): Money {
  if (instrumentAtTrade.productType !== "futures") {
    throw new ConversionError(`${instrumentAtTrade.id}: futures notional applies to futures only`);
  }
  if (instrumentAtTrade.contractType !== "linear_future") {
    throw new UnsupportedMaviContract(
      instrumentAtTrade.id,
      "only linear futures have an implemented notional",
    );
  }
  if (compareDecimal(contracts, decimal("0")) < 0)
    throw new ConversionError("negative contract count");
  if (!isPositive(tradePrice)) throw new ConversionError("trade price must be positive");
  if (instrumentAtTrade.settlementCurrency !== instrumentAtTrade.quote) {
    // e.g. a quanto: price in one currency, settlement in another — not implemented.
    throw new UnsupportedMaviContract(
      instrumentAtTrade.id,
      "settlement currency differs from the price currency",
    );
  }
  return {
    amount: multiply(contracts, instrumentAtTrade.contractSize.value, tradePrice),
    currency: instrumentAtTrade.quotation.value.priceCurrency,
    basis: basisOf(
      instrumentAtTrade.contractSize.provenance,
      instrumentAtTrade.quotation.provenance,
    ),
  };
}

/**
 * Broker CFD notional: lots × the broker's contract size × price, using the contract version
 * in effect at the trade time (a broker may change its lot size — AC-9). Never assumes an
 * exchange multiplier applies to a broker instrument.
 */
export function brokerLotNotional(
  lots: Decimal,
  instrumentAtTrade: MaviInstrument,
  price: Decimal,
): Money {
  requireSupportedContract(instrumentAtTrade);
  if (
    instrumentAtTrade.productType !== "broker_cfd" ||
    instrumentAtTrade.quantity.unit !== "lots"
  ) {
    throw new ConversionError(
      `${instrumentAtTrade.id}: lot notional applies to broker lot instruments only`,
    );
  }
  if (compareDecimal(lots, decimal("0")) < 0) throw new ConversionError("negative lots");
  if (!isPositive(price)) throw new ConversionError("price must be positive");
  return {
    amount: multiply(lots, instrumentAtTrade.contractSize.value, price),
    currency: instrumentAtTrade.quotation.value.priceCurrency,
    basis: basisOf(
      instrumentAtTrade.contractSize.provenance,
      instrumentAtTrade.quotation.provenance,
    ),
  };
}

export interface FxRate {
  /** One unit of `from` = `value` units of `to`. */
  from: string;
  to: string;
  value: Decimal;
  asOfMs: number;
  source: string;
}

/**
 * Convert money with an explicit, timestamped rate (AC-7/AC-8). The rate must be for this
 * exact pair (either direction; the inverse is computed at `scale`) and taken within
 * `maxSkewMs` of the amount's time. No implicit or "latest" rate is ever used.
 */
export function convertMoney(
  money: Money,
  toCurrency: string,
  rate: FxRate,
  atMs: number,
  opts: { maxSkewMs: number; rateScale: number; amountScale: number },
): Money & { rate: FxRate & { applied: Decimal } } {
  if (money.currency === toCurrency) {
    throw new ConversionError("no conversion needed; refuse to apply a rate to the same currency");
  }
  if (!isPositive(rate.value)) throw new ConversionError("rate must be positive");
  if (!Number.isFinite(rate.asOfMs) || Math.abs(rate.asOfMs - atMs) > opts.maxSkewMs) {
    throw new ConversionError(
      `rate observed at ${new Date(rate.asOfMs).toISOString()} is outside ±${opts.maxSkewMs}ms of the amount's time`,
    );
  }
  let applied: Decimal;
  if (rate.from === money.currency && rate.to === toCurrency) applied = rate.value;
  else if (rate.from === toCurrency && rate.to === money.currency)
    applied = divideToScale(decimal("1"), rate.value, opts.rateScale);
  else
    throw new ConversionError(
      `rate ${rate.from}->${rate.to} does not convert ${money.currency}->${toCurrency}`,
    );
  const raw = multiply(money.amount, applied);
  return {
    amount: divideToScale(raw, decimal("1"), opts.amountScale),
    currency: toCurrency,
    basis: money.basis,
    rate: { ...rate, applied },
  };
}

/** Invert a quote (USDJPY JPY-per-USD ↔ USD-per-JPY), at an explicit scale. */
export function invertQuote(price: Decimal, scale: number): Decimal {
  if (!isPositive(price)) throw new ConversionError("price must be positive");
  return divideToScale(decimal("1"), price, scale);
}

/** A price is valid only on the instrument's tick grid. */
export function isOnTick(price: Decimal, instrument: MaviInstrument): boolean {
  return isMultipleOf(price, instrument.tickSize.value);
}

/** Quantity check against min / max / step — no rounding up, ever. */
export function quantityProblems(qty: Decimal, instrument: MaviInstrument): string[] {
  const q = instrument.quantity;
  const out: string[] = [];
  if (compareDecimal(qty, q.min.value) < 0) out.push(`below minimum ${q.min.value}`);
  if (q.max && compareDecimal(qty, q.max.value) > 0) out.push(`above maximum ${q.max.value}`);
  if (!isMultipleOf(qty, q.step.value)) out.push(`not a multiple of step ${q.step.value}`);
  return out;
}

export function floorQuantity(qty: Decimal, instrument: MaviInstrument): Decimal {
  return floorToStep(qty, instrument.quantity.step.value);
}

/** Raw quantities in different units are never compared. */
export function assertSameUnit(a: { unit: string }, b: { unit: string }): void {
  if (a.unit !== b.unit) throw new ConversionError(`cannot compare ${a.unit} with ${b.unit}`);
}

// ── Time ──────────────────────────────────────────────────────────────────────────────

const partsCache = new Map<string, Intl.DateTimeFormat>();
function localParts(ms: number, timezone: string): { y: number; m: number; d: number; h: number } {
  let f = partsCache.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    });
    partsCache.set(timezone, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: Number(p["year"]), m: Number(p["month"]), d: Number(p["day"]), h: Number(p["hour"]) };
}

/**
 * The trading day an instant belongs to under a session spec ("YYYY-MM-DD" of the day the
 * session ENDS): at or after the local start hour, the instant belongs to the next calendar
 * day's session. DST-aware through the IANA timezone.
 */
export function tradingDay(ms: number, session: SessionSpec): string {
  const { y, m, d, h } = localParts(ms, session.timezone);
  const base = Date.UTC(y, m - 1, d);
  const day =
    h >= session.tradingDayStartHour && session.tradingDayStartHour > 0 ? base + 86_400_000 : base;
  return new Date(day).toISOString().slice(0, 10);
}

/** Two windows are session-comparable only if they share a session spec and trading-day phase. */
export function sessionPhaseProblems(
  a: { startMs: number; endMs: number },
  b: { startMs: number; endMs: number },
  sa: SessionSpec,
  sb: SessionSpec,
): string[] {
  const out: string[] = [];
  if (sa.timezone !== sb.timezone || sa.tradingDayStartHour !== sb.tradingDayStartHour) {
    out.push("different session calendars");
  }
  if (a.endMs - a.startMs !== b.endMs - b.startMs) out.push("different window durations");
  const phase = (w: { startMs: number }, s: SessionSpec) => {
    const { h } = localParts(w.startMs, s.timezone);
    return (h - s.tradingDayStartHour + 24) % 24;
  };
  if (!out.length && phase(a, sa) !== phase(b, sb)) out.push("different time of trading day");
  return out;
}

// ── Futures chains and rolls ──────────────────────────────────────────────────────────

export interface RollPolicy {
  /** Roll this many calendar days before the front contract's last trading time. */
  daysBeforeLastTrade: number;
  provenance: FieldProvenance;
  ref: string;
}

/**
 * The contract a continuous reference uses at `atMs` under an explicit roll policy. Contracts
 * are never stitched or back-adjusted here; each observation keeps its own contract identity.
 */
export function activeContract(
  chain: readonly MaviInstrument[],
  atMs: number,
  policy: RollPolicy,
): MaviInstrument {
  const futures = chain.filter((c) => c.productType === "futures" && c.expiry);
  if (futures.length !== chain.length)
    throw new ConversionError("a futures chain contains a non-future");
  const roots = new Set(futures.map((c) => `${c.venueId}|${c.sourceSymbol}`));
  if (roots.size !== 1) throw new ConversionError("a chain must be one venue and one product root");
  const sorted = [...futures].sort(
    (a, b) => a.expiry!.value.lastTradeMs - b.expiry!.value.lastTradeMs,
  );
  for (const c of sorted) {
    const rollAt = c.expiry!.value.lastTradeMs - policy.daysBeforeLastTrade * 86_400_000;
    if (atMs < rollAt) return c;
  }
  throw new ConversionError("no listed contract is active at that time");
}

/** Roll instants (UTC ms) between consecutive contracts under a policy. */
export function rollBoundaries(chain: readonly MaviInstrument[], policy: RollPolicy): number[] {
  return [...chain]
    .sort((a, b) => a.expiry!.value.lastTradeMs - b.expiry!.value.lastTradeMs)
    .slice(0, -1)
    .map((c) => c.expiry!.value.lastTradeMs - policy.daysBeforeLastTrade * 86_400_000);
}
