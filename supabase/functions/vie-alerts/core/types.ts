/**
 * FFR-070 — VIE evidence-backed alerts: shared types for the pure evaluator core.
 *
 * This directory is deliberately free of Deno and Node globals, so the same code runs in
 * the `vie-alerts` Edge Function and in `bun test`. It imports nothing outside itself.
 *
 * WHAT THIS IS NOT
 * - Not a second signal engine. It is the one implementation of the FFR-067 seven-day
 *   quote-turnover baseline (primary RVOL) and the cross-venue confluence rule; nothing else
 *   in the repository computes either.
 * - Not a trading component. Outputs are informational anomaly records. There is no order,
 *   position, execution or broker type anywhere in this module, and
 *   tests/security/vie-alerts-no-order-write.test.ts keeps it that way.
 */

/** Mirrors DATA_QUALITY in src/lib/vie/quality.ts (FFB-092 §3). Parity: tests/vie-alerts/parity.test.ts. */
export const DATA_QUALITY = [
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
] as const;
export type DataQuality = (typeof DATA_QUALITY)[number];
export const isUsableQuality = (q: DataQuality): boolean => q === "ok" || q === "measured_zero";

/**
 * Crypto VIE only. `fx_otc` / `fx_spot` belong to MAVI, a separate domain, and are refused.
 * Inverse perpetuals need separate unit validation (VIE spec) and are unsupported in v1.
 */
export const ALERT_VENUES = ["binance", "bybit", "okx"] as const;
export type AlertVenue = (typeof ALERT_VENUES)[number];
export const ALERT_PRODUCTS = ["spot", "linear_perpetual"] as const;
export type AlertProduct = (typeof ALERT_PRODUCTS)[number];

export const TIMEFRAMES = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000 } as const;
export type AlertTimeframe = keyof typeof TIMEFRAMES;
export const isAlertTimeframe = (t: string): t is AlertTimeframe =>
  Object.prototype.hasOwnProperty.call(TIMEFRAMES, t);

export const DAY_MS = 86_400_000;

/**
 * One closed (or knowingly incomplete) observation window for one venue instrument.
 * Written only by the trusted ingestion path (service role); see `vie_observations`.
 */
export interface Observation {
  /** `${venue}:${productType}:${venueSymbol}` — the canonical VIE instrument id. */
  instrumentId: string;
  venue: string;
  productType: string;
  venueSymbol: string;
  baseAsset: string;
  quoteAsset: string;
  timeframe: AlertTimeframe;
  windowStartMs: number;
  windowEndMs: number;
  /** Quote-currency turnover as a decimal string; null means MISSING, never zero. */
  quoteTurnover: string | null;
  quoteCurrency: string;
  /** Close price of the window, decimal string or null. Used only for descriptive outcomes. */
  closePrice: string | null;
  quality: DataQuality;
  /** The source marked the window final. An unfinished window is never used as a fact. */
  complete: boolean;
  sourceTimeMs: number;
  receiveTimeMs: number;
  provider: string;
  /** The entitlement row the data was admitted under, or null. */
  entitlementId: string | null;
  /** True for generated data; never presentable as market data. */
  synthetic: boolean;
}

/**
 * The minimum-sample rule and freshness limit are explicit pre-production decisions
 * (VIE spec, "Deterministic feature rules"). They have NO defaults here: the evaluator
 * refuses to run without them, so nothing silently chooses an unapproved value.
 */
export interface SignalPolicy {
  /** Minimum eligible baseline windows. Integer >= 1. */
  minSamples: number;
  /** "all_windows": every comparable window of the same duration in the 7 days.
   *  "same_slot": only windows at the same UTC time-of-day (intraday seasonality). */
  slotPolicy: "all_windows" | "same_slot";
  /** Max age of the current window's END relative to `now` before it is stale. */
  maxLagMs: number;
  /** Entitlement ids whose terms include the `alert` operation in this environment. */
  alertEntitlements: readonly string[];
  /** Synthetic data may be evaluated (labelled) only in a local environment. */
  allowSynthetic: boolean;
}

/** A user's saved alert settings (`vie_alert_rules`), as the evaluator sees them. */
export interface UserRule {
  id: string;
  userId: string;
  version: number;
  timeframe: AlertTimeframe;
  /** Primary RVOL threshold the user chose (> 1). Not an approved product default. */
  minMultiple: number;
  /** Venues that must qualify in the same window (cross-exchange confluence). */
  minVenues: number;
  cooldownMinutes: number;
  expiryMinutes: number;
  /** Quiet window in UTC minutes-of-day; both null for none. Delivery only. */
  quietStartMinute: number | null;
  quietEndMinute: number | null;
}

/** A group of venue instruments that are the same market: same product, base and quote. */
export interface Market {
  /** `${productType}:${baseAsset}/${quoteAsset}` — never spans products. */
  key: string;
  productType: string;
  baseAsset: string;
  quoteAsset: string;
  instruments: { instrumentId: string; venue: string; venueSymbol: string }[];
}

export const SIGNAL_RULE = { id: "vie.rvol-7d-mean", version: 1 } as const;
export const ENGINE = { name: "vie-alerts", version: "1.0.0" } as const;
export const EVIDENCE_SCHEMA = "fortaflow.vie-alert-evidence/1" as const;
