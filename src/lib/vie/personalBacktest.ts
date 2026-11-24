/**
 * Personal backtests on a dataset stored on this device (FFB-131 / Milestone B).
 *
 * Owner-only, local-only. The dataset is loaded through `loadLocalSeriesForBacktest`, which
 * scopes the read to the signed-in user and checks the `backtest` entitlement of the exact
 * source the dataset came from. Bars then pass through the VIE bridge (final, usable bars
 * only) into the unchanged Quant Engine. Nothing here touches Supabase: no bars, trades or
 * results are uploaded. Run summaries (metrics and provenance, never bars) may be kept in a
 * bounded, per-user local history so a run can be compared and reproduced.
 */
import { type BacktestRunResult, runBacktest, type StrategyRules } from "../backtest/engine";
import { instrumentSpec, type InstrumentSpec } from "../backtest/instrument";
import type { PriceSide } from "./events";
import { toEngineCandles, type BridgeResult } from "./bridge";
import { loadLocalSeriesForBacktest, registryForRecord, type LocalSeriesStore } from "./localStore";

export interface PersonalBacktestRequest {
  datasetId: string;
  ownerUserId: string;
  store: LocalSeriesStore;
  strategy: StrategyRules & { id?: string; version?: string };
  initialCapital: number;
  riskPerTradePct: number;
  costs?: Partial<InstrumentSpec>;
  now?: Date;
}

export interface PersonalRunProvenance {
  runId: string;
  ownerUserId: string;
  datasetId: string;
  instrumentId: string;
  intervalMs: number;
  sourceKind: string;
  sourceName: string;
  fileSha256: string | null;
  entitlementId: string | null;
  entitlementStatus: string | null;
  evidenceRef: string | null;
  attribution: string[];
  bars: number;
  excluded: { notFinal: number; flagged: number };
  gaps: number;
  periodStart: string;
  periodEnd: string;
  strategyId: string | null;
  strategyName: string;
  strategyVersion: string | null;
  /** SHA-256 over the exact engine input bars: same digest + same strategy ⇒ same result. */
  inputDigest: string;
  initialCapital: number;
  riskPerTradePct: number;
  ranAt: string;
  /** Wall-clock start and completion of the run (for the record; not used in the result). */
  startedAt: string;
  completedAt: string;
  status: "completed";
  engine: "runBacktest";
  engineVersion: string;
  storage: "local-device-only";
  market: "crypto" | "fx";
  priceSide: PriceSide;
  volumeIsTraded: boolean;
  expectedClosureGaps: number;
  genuineGaps: number;
  /** The exact cost model the engine applied, so a re-run cannot silently use other defaults. */
  executionAssumptions: ExecutionAssumptions;
}

export interface ExecutionAssumptions {
  assetClass: string;
  classifiedBySymbol: boolean;
  pipSize: number;
  spread: number;
  slippage: number;
  commissionRate: number;
  precision: number;
  /** What the engine does NOT model for this run; shown with every result. */
  notModelled: string[];
}

/** Bumped whenever the engine bridge or execution model changes meaning. */
export const PERSONAL_ENGINE_VERSION = "vie-bridge-1/runBacktest-main-ce6fd36";

export function executionAssumptions(
  symbol: string,
  market: "crypto" | "fx",
  priceSide: PriceSide,
  costs?: Partial<InstrumentSpec>,
): ExecutionAssumptions {
  const { classified, ...spec } = instrumentSpec(symbol);
  const applied = { ...spec, ...(costs ?? {}) };
  const notModelled = [
    "No bid/ask execution: every fill is at the series price plus the configured spread/slippage.",
  ];
  if (market === "fx") {
    notModelled.push("No swap/rollover financing is charged on positions held overnight.");
    notModelled.push("No contract/lot specification: size is in base-currency units from risk.");
    if (priceSide !== "mid") {
      notModelled.push(
        `Prices are ${priceSide}-side; the configured spread is an approximation of the other side.`,
      );
    }
  } else {
    notModelled.push("No funding payments for perpetuals; no exchange fee tiers.");
  }
  return {
    assetClass: applied.assetClass,
    classifiedBySymbol: classified,
    pipSize: applied.pipSize,
    spread: applied.spread,
    slippage: applied.slippage,
    commissionRate: applied.commissionRate,
    precision: applied.precision,
    notModelled,
  };
}

/** True when any entry/exit condition reads volume (subject, operand or value text). */
export function strategyUsesVolume(strategy: StrategyRules): boolean {
  return /volume/i.test(JSON.stringify([strategy.entryConditions, strategy.exitConditions]));
}

export interface PersonalBacktestOutcome {
  result: BacktestRunResult;
  bridge: BridgeResult;
  provenance: PersonalRunProvenance;
}

export class PersonalBacktestError extends Error {
  override name = "PersonalBacktestError";
}

async function sha256Hex(text: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new PersonalBacktestError("SHA-256 is unavailable in this environment");
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newRunId(): string {
  if (!globalThis.crypto?.randomUUID) throw new PersonalBacktestError("Secure IDs are unavailable");
  return globalThis.crypto.randomUUID();
}

export async function runPersonalDatasetBacktest(
  req: PersonalBacktestRequest,
): Promise<PersonalBacktestOutcome> {
  if (!(req.initialCapital > 0)) throw new PersonalBacktestError("Starting capital must be > 0");
  if (!(req.riskPerTradePct > 0 && req.riskPerTradePct <= 100)) {
    throw new PersonalBacktestError("Risk per trade must be between 0 and 100%");
  }
  const at = req.now ?? new Date();
  const startedAt = new Date().toISOString();
  // Owner scope + exact-source `backtest` entitlement; throws EntitlementDenied otherwise.
  const { record, decision } = await loadLocalSeriesForBacktest(
    req.datasetId,
    req.ownerUserId,
    req.store,
    at,
  );
  const bridge = toEngineCandles(record.events, {
    registry: registryForRecord(record),
    dataset: record.dataset,
    profile: "personal",
    environment: "local",
    userId: req.ownerUserId,
    at,
  });
  const first = bridge.candles[0];
  const last = bridge.candles[bridge.candles.length - 1];
  if (!first || !last) throw new PersonalBacktestError("The dataset has no usable bars");
  const periodStart = new Date(first[0]).toISOString();
  const periodEnd = new Date(last[0] + record.intervalMs).toISOString();
  if (!bridge.volumeIsTraded && strategyUsesVolume(req.strategy)) {
    throw new PersonalBacktestError(
      "This strategy uses volume, but this dataset has no traded volume (it has " +
        `${record.events[0]?.volumeSemantics ?? "none"}). The run was not started, so no ` +
        "volume rule is evaluated against a placeholder.",
    );
  }
  const symbol = record.instrumentId.split(":")[2] ?? record.instrumentId;
  const market = record.productType === "fx_spot" ? "fx" : "crypto";
  const priceSide: PriceSide = record.priceSide ?? "trade";

  const result = runBacktest({
    strategy: req.strategy,
    candles: bridge.candles,
    instrument: symbol,
    initialCapital: req.initialCapital,
    riskPerTradePct: req.riskPerTradePct,
    periodStart,
    periodEnd,
    ...(req.costs ? { costs: req.costs } : {}),
  });

  const attribution = [...bridge.attribution];
  if (record.attribution && !attribution.includes(record.attribution)) {
    attribution.push(record.attribution);
  }
  return {
    result,
    bridge,
    provenance: {
      runId: newRunId(),
      ownerUserId: req.ownerUserId,
      datasetId: record.id,
      instrumentId: record.instrumentId,
      intervalMs: record.intervalMs,
      sourceKind: record.sourceKind,
      sourceName: record.sourceName,
      fileSha256: record.fileSha256,
      entitlementId: decision.entitlementId,
      entitlementStatus: decision.status,
      evidenceRef: decision.evidence?.ref ?? null,
      attribution,
      bars: bridge.candles.length,
      excluded: bridge.excluded,
      gaps: bridge.gaps.length,
      periodStart,
      periodEnd,
      strategyId: req.strategy.id ?? null,
      strategyName: req.strategy.name,
      strategyVersion: req.strategy.version ?? null,
      inputDigest: await sha256Hex(JSON.stringify(bridge.candles)),
      initialCapital: req.initialCapital,
      riskPerTradePct: req.riskPerTradePct,
      ranAt: at.toISOString(),
      startedAt,
      completedAt: new Date().toISOString(),
      status: "completed",
      engine: "runBacktest",
      engineVersion: PERSONAL_ENGINE_VERSION,
      storage: "local-device-only",
      market,
      priceSide,
      volumeIsTraded: bridge.volumeIsTraded,
      expectedClosureGaps: record.quality.expectedClosureGaps ?? 0,
      genuineGaps: record.quality.genuineGaps ?? bridge.gaps.length,
      executionAssumptions: executionAssumptions(symbol, market, priceSide, req.costs),
    },
  };
}

/** What a stored run keeps: metrics and provenance only. Never bars, never trade prices. */
export interface PersonalRunSummary {
  provenance: PersonalRunProvenance;
  metrics: BacktestRunResult["metrics"];
  trades: number;
}

export const MAX_LOCAL_RUNS = 50;
const KEY_PREFIX = "fortaflow:personal-runs:v1:";

/** A minimal Storage port (window.localStorage satisfies it; tests use a map). */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function summarise(outcome: PersonalBacktestOutcome): PersonalRunSummary {
  return {
    provenance: outcome.provenance,
    metrics: outcome.result.metrics,
    trades: outcome.result.trades.length,
  };
}

export function listPersonalRuns(
  storage: KeyValueStorage,
  ownerUserId: string,
): PersonalRunSummary[] {
  const raw = storage.getItem(KEY_PREFIX + ownerUserId);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    // Defence in depth: never surface a run recorded for another user.
    return (parsed as PersonalRunSummary[]).filter(
      (r) => r?.provenance?.ownerUserId === ownerUserId,
    );
  } catch {
    return [];
  }
}

export function recordPersonalRun(
  storage: KeyValueStorage,
  summary: PersonalRunSummary,
): PersonalRunSummary[] {
  const owner = summary.provenance.ownerUserId;
  const next = [summary, ...listPersonalRuns(storage, owner)].slice(0, MAX_LOCAL_RUNS);
  storage.setItem(KEY_PREFIX + owner, JSON.stringify(next));
  return next;
}
