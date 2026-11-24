/**
 * Provider-neutral market-data adapter contract (MAVI/VIE), kept apart from the engine.
 *
 * Four separate concerns, four separate pieces:
 *   1. provider integration  — a `ProviderFetchPort` (network); none is wired by default
 *   2. normalisation         — `ProviderAdapter.parseBars` → canonical CandleEvents
 *   3. rights verification   — `ProviderIngestion` asks the entitlement registry for the
 *                              exact provider × venue × product × channel × operation
 *   4. engine consumption    — unchanged: the VIE bridge → runBacktest
 * There is no fallback provider. If a source is not entitled, or no fetch port exists, the
 * request fails with a reason; it is never silently served from somewhere else.
 */
import type { MappingResult } from "../adapters/binance";
import type { EntitlementRegistry, Decision, Operation } from "../entitlements";
import { EntitlementDenied } from "../entitlements";
import type { CandleEvent, PriceSide, VolumeSemantics } from "../events";
import type { CanonicalInstrument } from "../instrument";

export type CoverageSource = "provider_api" | "provider_statement" | "fixture";

/** What one provider dataset holds for one instrument (or a whole category, if not known). */
export interface DatasetCoverage {
  providerId: string;
  dataset: string; // e.g. "fx/crosses"
  /** Canonical instrument id, or null when only category-level coverage is known. */
  instrumentId: string | null;
  providerSymbol: string | null;
  earliestMs: number | null;
  latestMs: number | null;
  granularitiesMs: number[];
  priceSide: PriceSide;
  volumeSemantics: VolumeSemantics;
  sourceTimezone: "UTC";
  timestampPrecision: "s" | "ms" | "us";
  licenceClass: string; // entitlement row the data would be used under
  coverageSource: CoverageSource;
  retrievedAt: string;
  /** Free-text caveats from the provider (e.g. "33 of 164 crosses start before 2016"). */
  notes: string[];
}

export interface ProviderAdapter {
  readonly id: string;
  /** Dataset ids this adapter can normalise. */
  readonly datasets: readonly string[];
  /** The exact entitlement channel for a dataset × instrument. */
  channelFor(dataset: string, instrument: CanonicalInstrument): string;
  /** Provider symbol → canonical instrument; unknown symbols throw, never guessed. */
  instrumentFor(dataset: string, providerSymbol: string): CanonicalInstrument;
  /** Provider payload → canonical candles, with per-row rejections. */
  parseBars(
    dataset: string,
    instrument: CanonicalInstrument,
    intervalMs: number,
    payload: unknown,
    ctx: { receiveTimeMs: number; entitlementId: string },
  ): MappingResult<CandleEvent>;
  /** Coverage as currently known, labelled with how it is known. */
  coverage(): DatasetCoverage[];
}

export interface BarsRequest {
  dataset: string;
  providerSymbol: string;
  intervalMs: number;
  fromMs: number;
  toMs: number;
}

/** The only place network access would live. Tests inject fakes; production has none yet. */
export interface ProviderFetchPort {
  fetchBars(req: BarsRequest): Promise<unknown>;
}

export class ProviderHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "ProviderHttpError";
  }
}

export class LiveIngestionDisabled extends Error {
  override name = "LiveIngestionDisabled";
}

export interface RetryPolicy {
  retries: number;
  baseDelayMs: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Retries only rate limits and server errors; honours Retry-After; never retries 4xx. */
export async function withRetry<T>(fn: () => Promise<T>, policy: RetryPolicy): Promise<T> {
  const sleep = policy.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const retryable =
        error instanceof ProviderHttpError && (error.status === 429 || error.status >= 500);
      if (!retryable || attempt >= policy.retries) throw error;
      const wait = error.retryAfterMs ?? policy.baseDelayMs * 2 ** attempt;
      await sleep(wait);
    }
  }
}

export interface IngestionRequest extends BarsRequest {
  userId: string;
  profile: "personal" | "commercial" | "development";
  environment: "local" | "staging" | "production";
  operation?: Extract<Operation, "ingest">;
  at: Date;
}

export interface IngestionResult extends MappingResult<CandleEvent> {
  decision: Decision;
  channel: string;
  instrument: CanonicalInstrument;
}

/**
 * Rights check first, network second, normalisation third. With no fetch port the call
 * fails with LiveIngestionDisabled *after* the rights check, so a caller learns both
 * whether the source would be permitted and that live access is not switched on.
 */
export class ProviderIngestion {
  constructor(
    private readonly adapter: ProviderAdapter,
    private readonly registry: EntitlementRegistry,
    private readonly port: ProviderFetchPort | null,
    private readonly retry: RetryPolicy = { retries: 3, baseDelayMs: 1_000 },
  ) {}

  authorise(req: IngestionRequest): {
    decision: Decision;
    channel: string;
    instrument: CanonicalInstrument;
  } {
    if (!this.adapter.datasets.includes(req.dataset)) {
      throw new Error(`${this.adapter.id} has no dataset ${req.dataset}`);
    }
    const instrument = this.adapter.instrumentFor(req.dataset, req.providerSymbol);
    const channel = this.adapter.channelFor(req.dataset, instrument);
    const decision = this.registry.authorise({
      provider: this.adapter.id,
      dataset: "klines",
      operation: "ingest",
      profile: req.profile,
      environment: req.environment,
      venue: instrument.venue,
      productType: instrument.productType,
      channel,
      userId: req.userId,
      at: req.at,
    });
    return { decision, channel, instrument };
  }

  async ingest(req: IngestionRequest): Promise<IngestionResult> {
    const { decision, channel, instrument } = this.authorise(req);
    if (!decision.allowed) throw new EntitlementDenied(decision);
    if (!this.port) {
      throw new LiveIngestionDisabled(
        `Live ${this.adapter.id} ingestion is not enabled in this build; import a file you ` +
          "downloaded under your own account instead.",
      );
    }
    const port = this.port;
    const payload = await withRetry(() => port.fetchBars(req), this.retry);
    const mapped = this.adapter.parseBars(req.dataset, instrument, req.intervalMs, payload, {
      receiveTimeMs: req.at.getTime(),
      entitlementId: decision.entitlementId ?? "",
    });
    return { ...mapped, decision, channel, instrument };
  }
}

const YEAR_MS = 365.25 * 24 * 3_600_000;

export interface TierAssessment {
  years: number;
  meets: boolean | null; // null = coverage start unknown at this level
  shortfallYears: number | null;
}

/** Whether a coverage start reaches back `years` from `asOf`. Unknown stays unknown. */
export function assessHistoryTier(
  coverage: Pick<DatasetCoverage, "earliestMs">,
  years: number,
  asOf: Date,
): TierAssessment {
  if (coverage.earliestMs === null) return { years, meets: null, shortfallYears: null };
  const available = (asOf.getTime() - coverage.earliestMs) / YEAR_MS;
  const meets = available >= years;
  return { years, meets, shortfallYears: meets ? 0 : Math.round((years - available) * 10) / 10 };
}

/** The 10 / 5 / 2.5-year tiers apply to every category alike (never one tier per category). */
export const HISTORY_TIERS_YEARS = [10, 5, 2.5] as const;
