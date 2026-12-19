/**
 * Records a backtest stores about HOW its numbers were produced (SPR-06 / SPR-07).
 *
 * Every record is versioned and travels inside `diagnostics` (one jsonb column, no
 * migration), so a stored run can say which instrument contract, cost model, fill model,
 * sizing rule, input data and metric definitions it was computed under. A record that is
 * absent means the run predates it — never "the current default applied".
 */

import type { BacktestMetrics } from "./index";

/** FFB-009: one instrument's versioned contract, as the registry declared it. */
export interface InstrumentContract {
  /** Canonical symbol, e.g. "EURUSD", "BTCUSDT". */
  symbol: string;
  assetClass: "fx" | "crypto";
  base: string;
  quote: string;
  /** Base-currency units in one quantity unit (FX: 100,000 per standard lot; crypto: 1). */
  contractSize: number;
  quantityUnit: "lot" | "coin";
  minQuantity: number;
  maxQuantity: number;
  quantityStep: number;
  /** Smallest price increment the venue quotes. */
  tickSize: number;
  /** The FX pip (null where pips are not a convention, e.g. crypto). */
  pipSize: number | null;
  pricePrecision: number;
  /** Smallest order value in quote currency, where the venue publishes one. */
  minNotional: number | null;
  /** Product types this contract applies to (a perpetual is a different contract). */
  products: string[];
  calendar: "fx-newyork" | "crypto-utc";
  /** Per-contract revision, e.g. "EURUSD@1". Bumped when any field above changes. */
  specVersion: string;
  provenance: {
    source: string;
    /** "convention": a market convention, not a broker's sheet; "venue-published": copied from
     *  the venue's published filters at authoring time, not re-verified live. */
    basis: "convention" | "venue-published";
    note: string;
  };
}

/** How quote-currency amounts became account-currency amounts. */
export interface ConversionRecord {
  kind: "identity" | "inverse-instrument-price" | "fixed-user-rate" | "unavailable";
  /** Quote currency -> account currency; null when it varies per fill (inverse price). */
  rate: number | null;
  /** Where the rate came from, in words. */
  source: string;
  /** When the rate was observed (fixed user rates) or "at each fill" (inverse price). */
  asOf: string | null;
  /** The pair the rate is for, e.g. "GBPUSD" for an EURGBP run on a USD account. */
  pair: string | null;
}

export interface SizingRecord {
  version: string;
  /** "contract": quantity in lots/coins, rounded to the step, money in the account currency.
   *  "risk-normalised": legacy sizing (units = risk / stop), money in quote currency treated
   *  as the account currency — R and percentages are meaningful, money is INDICATIVE. */
  mode: "contract" | "risk-normalised";
  indicative: boolean;
  /** Why the run is indicative, in words; empty for a contract-mode run. */
  reasons: string[];
  accountCurrency: string | null;
  accountCurrencySource: "user" | "default" | null;
  conversion: ConversionRecord | null;
  contract: { symbol: string; specVersion: string; registryVersion: string } | null;
  rounding: "floor-to-quantity-step" | "none";
  declinedBelowMinimum: number;
  clampedToMaximum: number;
  /** Realised risk at entry as % of equity, after rounding (contract mode only). */
  actualRiskPct: { min: number; max: number; mean: number } | null;
}

export type CostSource = "default" | "user";

export interface CostItem {
  key: "spread" | "slippage" | "commission";
  /** The value the engine applied, in `unit`. */
  value: number;
  unit: "price-round-trip" | "price-per-side" | "fraction-of-notional-per-side";
  /** The same value as the trader would state it, e.g. "1.2 pips", "0.075% per side". */
  display: string;
  source: CostSource;
  applicability: string;
}

/** FFB-010: the costs a run applied, each with unit, source and applicability. */
export interface CostModelRecord {
  version: string;
  items: CostItem[];
  /** Overnight financing. Not modelled by this engine; stated, never silently zero. */
  financing: { modelled: false; note: string };
  /** Currency the price-unit costs are denominated in (the quote currency). */
  quoteCurrency: string | null;
  defaultsBasis: string;
}

/** FFB-011: the fill model a run used. */
export interface FillModelRecord {
  version: string;
  rules: { id: string; rule: string }[];
  /** Deterministic stress variants applied to this run (empty for a normal run). */
  variant: { entryDelayBars: number; skipEveryNthSignal: number | null };
}

/** FFB-007: a fingerprint over the exact bars the engine evaluated. */
export interface InputFingerprint {
  algorithm: "sha-256";
  /** Canonical serialisation version. */
  version: string;
  hex: string;
  bars: number;
  firstBar: string;
  lastBar: string;
}

/** FFB-008: the data-quality record of a run's input. */
export interface DataQualityRecord {
  version: string;
  status: "clean" | "advisory";
  intervalMs: number;
  /** Gaps explained by a market closure (weekend) — expected, not missing data. */
  expectedClosureGaps: number;
  /** Gaps no closure explains — bars missing from the feed. */
  unexplainedGaps: number;
  /** Bars with open = high = low = close (often a carried-forward price). */
  flatBars: number;
  volumeReported: boolean;
  findings: { kind: string; count: number; firstTime: string; message: string }[];
}

export type MetricStatus = "ok" | "undefined" | "not-meaningful";

export interface MetricAssessment {
  status: MetricStatus;
  /** Shown instead of the stored number when status is not "ok". */
  reason: string | null;
  /** Caveats that apply even when the value is shown. */
  caveats: string[];
}

/** FFB-012: per-metric availability and caveats. */
export interface MetricAuditRecord {
  version: string;
  sample: { trades: number; wins: number; losses: number; days: number; windowDays: number };
  /** True when fewer trades than the documented minimum: every rate is shown with a caveat. */
  lowSample: boolean;
  metrics: Partial<Record<keyof BacktestMetrics, MetricAssessment>>;
}

/** FFB-007: the reproducibility manifest stored with every run. */
export interface RunManifest {
  version: string;
  kind: "server" | "personal";
  strategy: {
    id: string | null;
    name: string;
    versionId: string | null;
    version: string | null;
    confirmed: boolean | null;
  };
  instrument: { symbol: string; contractVersion: string | null; registryVersion: string };
  dataset: {
    /** Personal runs: the stored dataset id. Server runs: null (no stored dataset). */
    id: string | null;
    /** Personal runs: the file fingerprint of the imported dataset. */
    datasetFingerprint: string | null;
    source: string;
    providerSymbol: string | null;
    timeframe: string;
    requested: { from: string | null; to: string | null };
    served: { from: string; to: string };
    clamped: string | null;
    timezone: "UTC";
    priceBasis: string;
    volumeSemantics: string;
    /** Whether the exact evaluated bars can be retrieved later. */
    retention: "retained-on-device" | "not-retained";
    retentionNote: string;
  };
  input: InputFingerprint;
  versions: {
    engine: string;
    instrumentRegistry: string;
    costModel: string;
    fillModel: string;
    sizing: string;
    dataQuality: string;
    metricAudit: string;
  };
  config: {
    initialCapital: number;
    riskPerTradePct: number;
    accountCurrency: string | null;
    accountCurrencySource: "user" | "default" | null;
  };
  lifecycle: { startedAt: string; completedAt: string | null; status: string };
  disclosure: string;
}
