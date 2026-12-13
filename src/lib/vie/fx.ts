/**
 * MAVI FX foundation: spot FX pairs as first-class instruments.
 *
 * Identity is `fx_otc:fx_spot:EURUSD` (base + quote ISO-4217 codes, no separators). FX is
 * over-the-counter, so the "venue" is fx_otc and the data *source* (a provider feed, a
 * user's file) is recorded in provenance, never baked into the pair identity.
 *
 * Provider symbols are never guessed: "EURUSD", "EUR/USD" and "EURUSD=X" are mapped only
 * through an explicit per-provider table (`resolveProviderSymbol`). Yahoo's "=X" form has
 * no table here on purpose: Yahoo is excluded (R-16 / P5).
 */
import { decimal, type Decimal } from "./decimal";
import {
  type CanonicalInstrument,
  defineInstrument,
  instrumentId,
  UnknownSymbol,
} from "./instrument";

/** ISO-4217 codes accepted for FX pairs (G10 plus the common EM/cross currencies). */
export const FX_CURRENCIES = [
  "USD",
  "EUR",
  "JPY",
  "GBP",
  "CHF",
  "AUD",
  "CAD",
  "NZD",
  "SEK",
  "NOK",
  "DKK",
  "SGD",
  "HKD",
  "CNH",
  "MXN",
  "ZAR",
  "TRY",
  "PLN",
  "HUF",
  "CZK",
  "ILS",
  "THB",
] as const;
export type FxCurrency = (typeof FX_CURRENCIES)[number];

const G10 = new Set(["USD", "EUR", "JPY", "GBP", "CHF", "AUD", "CAD", "NZD", "SEK", "NOK"]);
/** The seven USD majors, by market convention. */
export const FX_MAJORS = [
  "EURUSD",
  "GBPUSD",
  "USDJPY",
  "USDCHF",
  "AUDUSD",
  "USDCAD",
  "NZDUSD",
] as const;

export type FxPairClass = "major" | "minor" | "exotic";

export interface FxPairSpec {
  pair: string; // "EURUSD"
  base: FxCurrency;
  quote: FxCurrency;
  display: string; // "EUR/USD"
  class: FxPairClass;
  /** One pip in price units: 0.01 when JPY is the quote currency, else 0.0001. */
  pipSize: Decimal;
  /** A pipette is a tenth of a pip. */
  pipetteSize: Decimal;
  priceDecimals: number;
}

export class FxPairError extends Error {
  override name = "FxPairError";
}

const isCurrency = (c: string): c is FxCurrency => (FX_CURRENCIES as readonly string[]).includes(c);

/** Parses a canonical six-letter pair. Separators or suffixes are a provider format, not this. */
export function fxPairSpec(pair: string): FxPairSpec {
  if (!/^[A-Z]{6}$/.test(pair)) {
    throw new FxPairError(`"${pair}" is not a canonical pair (six letters, e.g. EURUSD)`);
  }
  const base = pair.slice(0, 3);
  const quote = pair.slice(3);
  if (!isCurrency(base) || !isCurrency(quote)) {
    throw new FxPairError(
      `${pair}: ${!isCurrency(base) ? base : quote} is not a supported currency`,
    );
  }
  if (base === quote) throw new FxPairError(`${pair}: base and quote are the same currency`);
  const jpy = quote === "JPY";
  const cls: FxPairClass = (FX_MAJORS as readonly string[]).includes(pair)
    ? "major"
    : G10.has(base) && G10.has(quote)
      ? "minor"
      : "exotic";
  return {
    pair,
    base,
    quote,
    display: `${base}/${quote}`,
    class: cls,
    pipSize: decimal(jpy ? "0.01" : "0.0001"),
    pipetteSize: decimal(jpy ? "0.001" : "0.00001"),
    priceDecimals: jpy ? 3 : 5,
  };
}

export const fxInstrumentId = (pair: string): string => instrumentId("fx_otc", "fx_spot", pair);

export function defineFxInstrument(pair: string): CanonicalInstrument {
  const spec = fxPairSpec(pair);
  return defineInstrument({
    venue: "fx_otc",
    productType: "fx_spot",
    venueInstrumentId: spec.pair,
    baseAsset: spec.base,
    quoteAsset: spec.quote,
    settlementAsset: spec.quote,
    contractMultiplier: null,
    quantityUnit: "base",
    priceDecimals: spec.priceDecimals,
    quantityDecimals: 2,
    tickSize: spec.pipetteSize,
    minQuantity: decimal("0.01"),
    symbolMapVersion: "fx-canonical-v1",
    metadataVersion: "fx-spec-v1",
    effectiveFrom: "2000-01-01T00:00:00Z",
  });
}

/** Explicit provider → canonical pair tables. Absent means unknown, never inferred. */
export const PROVIDER_FX_SYMBOLS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // Market History fx/global uses the bare six-letter form (provider email, 22 Nov 2026).
  market_history: Object.fromEntries(
    [
      "EURUSD",
      "GBPUSD",
      "USDJPY",
      "USDCHF",
      "AUDUSD",
      "USDCAD",
      "NZDUSD",
      "EURJPY",
      "GBPJPY",
      "EURGBP",
    ].map((p) => [p, p]),
  ),
};

export function resolveProviderSymbol(provider: string, providerSymbol: string): string {
  const pair = PROVIDER_FX_SYMBOLS[provider]?.[providerSymbol];
  if (!pair) throw new UnknownSymbol("fx_otc", "fx_spot", `${provider}:${providerSymbol}`);
  return pair;
}

/**
 * The FX trading week, by the standard convention: it opens Sunday 17:00 and closes
 * Friday 17:00 America/New_York. That is 22:00 UTC in northern winter and 21:00 UTC in
 * summer, so DST is handled by computing New York local time, never a fixed UTC hour.
 * Holidays and venue-specific maintenance windows are NOT modelled.
 */
const NY = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "numeric",
  hourCycle: "h23",
});

export function isFxMarketClosed(utcMs: number): boolean {
  const parts = NY.formatToParts(new Date(utcMs));
  const weekday = parts.find((p) => p.type === "weekday")?.value;
  const hour = Number(parts.find((p) => p.type === "hour")?.value);
  if (weekday === "Sat") return true;
  if (weekday === "Fri") return hour >= 17;
  if (weekday === "Sun") return hour < 17;
  return false;
}

export interface GapClassification {
  /** Missing bars that fall inside the weekly market closure: expected, not defects. */
  expectedClosure: number[];
  /** Missing bars while the market was open: genuine data gaps. */
  genuine: number[];
}

/** Crypto trades 24/7, so every crypto gap is genuine; FX weekend gaps are expected. */
export function classifyGaps(gaps: readonly number[], productType: string): GapClassification {
  if (productType !== "fx_spot") return { expectedClosure: [], genuine: [...gaps] };
  const out: GapClassification = { expectedClosure: [], genuine: [] };
  for (const t of gaps) (isFxMarketClosed(t) ? out.expectedClosure : out.genuine).push(t);
  return out;
}
