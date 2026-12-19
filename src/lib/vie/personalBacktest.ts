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
import type { BacktestRunResult, StrategyRules } from "../backtest/engine";
import { replayRules } from "../backtest/replay";
import { instrumentSpec, type InstrumentSpec } from "../backtest/instrument";
import type { PriceSide } from "./events";
import { toEngineCandles, type BridgeResult } from "./bridge";
import {
  decisionFor,
  loadLocalSeriesForBacktest,
  registryForRecord,
  type LocalSeriesStore,
} from "./localStore";
import { EntitlementDenied } from "./entitlements";
import type { Candle } from "../marketData/types";
import type { Timeframe } from "../types";
import { IncrementalSha256 } from "./fingerprint";
import { classifyGaps } from "./fx";
import { ResearchStoreError, type ResearchStore } from "./researchStore";
import { SeriesTracker } from "./seriesTracker";
import type { AccountSettings } from "../backtest/instruments";
import { buildManifest } from "../backtest/manifest";
import { compareInput } from "../backtest/inputFingerprint";
import type { CostSource, RunManifest } from "../types/quant";
import type { BacktestDiagnostics } from "../types";

/**
 * The rules to replay. Callers pass a saved version's own rules (rulesOfVersion of its
 * stored definition), with that version's id, label, timeframe and confirmation state, so
 * the run is reproducible from the snapshot it names.
 */
export type ReplayStrategy = StrategyRules & {
  id?: string;
  version?: string;
  versionId?: string;
  versionConfirmed?: boolean;
  timeframe?: Timeframe;
};

export interface PersonalBacktestRequest {
  datasetId: string;
  ownerUserId: string;
  store: LocalSeriesStore;
  strategy: ReplayStrategy;

  initialCapital: number;
  riskPerTradePct: number;
  costs?: Partial<InstrumentSpec>;
  costSources?: Partial<Record<"spread" | "slippage" | "commission", CostSource>>;
  account?: AccountSettings;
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
  /** The saved version row replayed, and whether the trader had confirmed it (V1). */
  strategyVersionId?: string | null;
  strategyVersionConfirmed?: boolean | null;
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
  /** Research-store runs: the requested range (null = whole dataset) and bars in the dataset. */
  range?: { fromMs: number | null; toMs: number | null } | null;
  datasetBars?: number;
  readBatches?: number;
  /** FFB-007: the reproducibility manifest (engine 1.5.0+ runs). */
  manifest?: RunManifest;
  /** FFB-009..012: the engine's stored records for this run. */
  records?: Pick<
    BacktestDiagnostics,
    "sizing" | "costModel" | "fillModel" | "dataQuality" | "metricAudit" | "instrumentContract"
  >;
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

  const result = replayRules({
    rules: req.strategy,
    executionMs: record.intervalMs,
    productType: record.productType,
    ...(req.strategy.timeframe ? { strategyTimeframe: req.strategy.timeframe } : {}),
    candles: bridge.candles,
    instrument: symbol,
    initialCapital: req.initialCapital,
    riskPerTradePct: req.riskPerTradePct,
    periodStart,
    periodEnd,
    ...(req.costs ? { costs: req.costs } : {}),
    ...(req.costSources ? { costSources: req.costSources } : {}),
    ...(req.account ? { account: req.account } : {}),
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
      strategyVersionId: req.strategy.versionId ?? null,
      strategyVersionConfirmed: req.strategy.versionConfirmed ?? null,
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
      ...personalRecords(result, record, req, startedAt, null),
    },
  };
}

/** The manifest and engine records of a personal run (FFB-007). */
function personalRecords(
  result: BacktestRunResult,
  record: {
    id: string;
    instrumentId: string;
    intervalMs: number;
    sourceName: string;
    fileSha256: string | null;
    priceSide?: PriceSide | null;
    volumeSemantics?: string | null;
  },
  req: { strategy: ReplayStrategy; initialCapital: number; riskPerTradePct: number },
  startedAt: string,
  range: { fromMs?: number; toMs?: number } | null,
): Pick<PersonalRunProvenance, "manifest" | "records"> {
  const d = result.diagnostics;
  if (!d.input) return {};
  const iso = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString());
  return {
    manifest: buildManifest({
      kind: "personal",
      strategy: {
        id: req.strategy.id ?? null,
        name: req.strategy.name,
        versionId: req.strategy.versionId ?? null,
        version: req.strategy.version ?? null,
        confirmed: req.strategy.versionConfirmed ?? null,
      },
      instrument: record.instrumentId,
      diagnostics: d,
      dataset: {
        id: record.id,
        datasetFingerprint: record.fileSha256,
        source: record.sourceName,
        providerSymbol: record.instrumentId,
        timeframe: `${record.intervalMs / 60_000}m`,
        requested: { from: iso(range?.fromMs), to: iso(range?.toMs) },
        clamped: null,
        priceBasis: `${record.priceSide ?? "trade"} prices`,
        volumeSemantics: record.volumeSemantics ?? "none",
        retention: "retained-on-device",
        retentionNote:
          "The dataset is kept in this browser's research store (IndexedDB), readable only through your signed-in FortaFlow session; it is not encrypted by FortaFlow. Deleting the dataset or clearing browser data makes this run unverifiable.",
      },
      config: { initialCapital: req.initialCapital, riskPerTradePct: req.riskPerTradePct },
      lifecycle: { startedAt, completedAt: new Date().toISOString(), status: "completed" },
    }),
    records: {
      ...(d.sizing ? { sizing: d.sizing } : {}),
      ...(d.costModel ? { costModel: d.costModel } : {}),
      ...(d.fillModel ? { fillModel: d.fillModel } : {}),
      ...(d.dataQuality ? { dataQuality: d.dataQuality } : {}),
      ...(d.metricAudit ? { metricAudit: d.metricAudit } : {}),
      instrumentContract: d.instrumentContract ?? null,
    },
  };
}

export type RunVerification =
  | { state: "identical"; detail: string }
  | { state: "data-changed"; detail: string }
  | { state: "result-differs"; detail: string }
  | { state: "unverifiable"; detail: string };

/**
 * Re-run a stored personal run from its retained dataset and compare (AC-006.3): the input
 * bars against the stored fingerprint, then trades-derived metrics against the stored ones.
 * The caller supplies the strategy resolved from the run's own version id.
 */
export async function verifyResearchRun(
  store: ResearchStore,
  summary: PersonalRunSummary,
  strategy: ReplayStrategy,
): Promise<RunVerification> {
  const p = summary.provenance;
  const m = p.manifest;
  if (!m)
    return { state: "unverifiable", detail: "This run predates the reproducibility manifest." };
  if (strategy.versionId !== p.strategyVersionId) {
    return {
      state: "unverifiable",
      detail: "The saved strategy version this run used could not be resolved.",
    };
  }
  let outcome: PersonalBacktestOutcome;
  try {
    const a = p.executionAssumptions;
    const conversion = p.records?.sizing?.conversion;
    outcome = await runResearchDatasetBacktest({
      datasetId: p.datasetId,
      ownerUserId: p.ownerUserId,
      store,
      strategy,
      initialCapital: p.initialCapital,
      riskPerTradePct: p.riskPerTradePct,
      costs: { spread: a.spread, slippage: a.slippage, commissionRate: a.commissionRate },
      ...(m.config.accountCurrency
        ? {
            account: {
              currency: m.config.accountCurrency,
              currencySource: m.config.accountCurrencySource ?? "default",
              ...(conversion?.kind === "fixed-user-rate" && conversion.rate
                ? {
                    fixedRate: {
                      rate: conversion.rate,
                      source: conversion.source,
                      asOf: conversion.asOf ?? "",
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(p.range
        ? {
            range: {
              ...(p.range.fromMs !== null ? { fromMs: p.range.fromMs } : {}),
              ...(p.range.toMs !== null ? { toMs: p.range.toMs } : {}),
            },
          }
        : {}),
    });
  } catch (e) {
    return {
      state: "unverifiable",
      detail: `The dataset could not be replayed (${e instanceof Error ? e.message : String(e)}).`,
    };
  }
  const input = compareInput(m.input, outcome.bridge.candles);
  if (input.state !== "identical") {
    return { state: "data-changed", detail: input.detail };
  }
  const same = JSON.stringify(outcome.result.metrics) === JSON.stringify(summary.metrics);
  return same && outcome.result.trades.length === summary.trades
    ? {
        state: "identical",
        detail: `Same ${m.input.bars} input bars and the same ${summary.trades} trades and metrics.`,
      }
    : {
        state: "result-differs",
        detail: `Same input bars, but the replay produced different results (engine now ${outcome.result.diagnostics.engineVersion}, run used ${m.versions.engine}).`,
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

// ---------------------------------------------------------------------------------------
// Research-store path: the same bridge and the same engine, fed by bounded range reads.

/**
 * Most bars a single research-store backtest may load. The engine needs the whole series in
 * memory, so this is a hard, measured limit (docs/vie/research-store.md), not a hint.
 */
export const MAX_BACKTEST_BARS = 1_000_000;

export interface ResearchBacktestRequest {
  datasetId: string;
  ownerUserId: string;
  store: ResearchStore;
  strategy: ReplayStrategy;
  initialCapital: number;
  riskPerTradePct: number;
  costs?: Partial<InstrumentSpec>;
  costSources?: Partial<Record<"spread" | "slippage" | "commission", CostSource>>;
  account?: AccountSettings;
  now?: Date;
  range?: { fromMs?: number; toMs?: number };
  maxBars?: number;
  batchChunks?: number;
}

/** SHA-256 of JSON.stringify(candles), computed incrementally (identical digest). */
function candleDigest(candles: readonly Candle[]): string {
  const h = new IncrementalSha256();
  const enc = new TextEncoder();
  h.update(enc.encode("["));
  candles.forEach((c, i) => h.update(enc.encode((i ? "," : "") + JSON.stringify(c))));
  h.update(enc.encode("]"));
  return h.digest().hex;
}

export async function runResearchDatasetBacktest(
  req: ResearchBacktestRequest,
): Promise<PersonalBacktestOutcome> {
  if (!(req.initialCapital > 0)) throw new PersonalBacktestError("Starting capital must be > 0");
  if (!(req.riskPerTradePct > 0 && req.riskPerTradePct <= 100)) {
    throw new PersonalBacktestError("Risk per trade must be between 0 and 100%");
  }
  const at = req.now ?? new Date();
  const startedAt = new Date().toISOString();
  const record = await req.store.getDataset(req.datasetId, req.ownerUserId);
  if (!record) throw new ResearchStoreError("Dataset was not found for this user");
  const decision = decisionFor(record, "backtest", at);
  if (!decision.allowed) throw new EntitlementDenied(decision);
  const registry = registryForRecord(record);
  const maxBars = Math.min(req.maxBars ?? MAX_BACKTEST_BARS, MAX_BACKTEST_BARS);

  const candles: Candle[] = [];
  const decisions: BridgeResult["decisions"] = [];
  const attributionSet = new Set<string>();
  const excluded = { notFinal: 0, flagged: 0 };
  const tracker = new SeriesTracker(record.intervalMs);
  let volumeIsTraded = true;
  let volumeSemantics: string = record.volumeSemantics ?? "none";
  let read = 0;
  let batches = 0;
  for await (const events of req.store.readRange(record.id, req.ownerUserId, {
    ...(req.range?.fromMs !== undefined ? { fromMs: req.range.fromMs } : {}),
    ...(req.range?.toMs !== undefined ? { toMs: req.range.toMs } : {}),
    batchChunks: req.batchChunks ?? 8,
  })) {
    if (!events.length) continue;
    batches += 1;
    read += events.length;
    if (read > maxBars) {
      throw new PersonalBacktestError(
        `This range holds more than ${maxBars.toLocaleString("en")} bars, the most one backtest ` +
          "can load in the browser. Choose a shorter date range.",
      );
    }
    for (const e of events) tracker.observe(e.openTimeMs, "ok");
    volumeSemantics = events[0]?.volumeSemantics ?? volumeSemantics;
    // The unchanged bridge, per batch: provenance, entitlement, series checks, final/usable.
    const part = toEngineCandles(events, {
      registry,
      dataset: record.dataset,
      profile: "personal",
      environment: "local",
      userId: req.ownerUserId,
      at,
    });
    if (!decisions.length) decisions.push(...part.decisions);
    part.attribution.forEach((a) => attributionSet.add(a));
    excluded.notFinal += part.excluded.notFinal;
    excluded.flagged += part.excluded.flagged;
    if (!part.volumeIsTraded) volumeIsTraded = false;
    const lastTime = candles.length ? (candles[candles.length - 1] as Candle)[0] : -Infinity;
    const firstTime = part.candles[0]?.[0];
    // Duplicates/out-of-order bars were flagged at import and excluded by the bridge, so
    // usable bars are strictly increasing across batches. Anything else is corruption.
    if (firstTime !== undefined && firstTime <= lastTime) {
      throw new PersonalBacktestError(
        "Stored bars are out of order across chunks; re-import the file",
      );
    }
    for (const c of part.candles) candles.push(c);
  }
  const first = candles[0];
  const last = candles[candles.length - 1];
  if (!first || !last) throw new PersonalBacktestError("The selected range has no usable bars");
  if (!volumeIsTraded && strategyUsesVolume(req.strategy)) {
    throw new PersonalBacktestError(
      "This strategy uses volume, but this dataset has no traded volume (it has " +
        `${volumeSemantics}). The run was not started, so no ` +
        "volume rule is evaluated against a placeholder.",
    );
  }
  const periodStart = new Date(first[0]).toISOString();
  const periodEnd = new Date(last[0] + record.intervalMs).toISOString();
  const symbol = record.instrumentId.split(":")[2] ?? record.instrumentId;
  const market = record.productType === "fx_spot" ? "fx" : "crypto";
  const priceSide: PriceSide = record.priceSide ?? "trade";
  const result = replayRules({
    rules: req.strategy,
    executionMs: record.intervalMs,
    productType: record.productType,
    ...(req.strategy.timeframe ? { strategyTimeframe: req.strategy.timeframe } : {}),
    candles,
    instrument: symbol,
    initialCapital: req.initialCapital,
    riskPerTradePct: req.riskPerTradePct,
    periodStart,
    periodEnd,
    ...(req.costs ? { costs: req.costs } : {}),
    ...(req.costSources ? { costSources: req.costSources } : {}),
    ...(req.account ? { account: req.account } : {}),
  });
  const gaps = tracker.gaps();
  const classes = classifyGaps(gaps, record.productType);
  const attribution = [...attributionSet];
  if (record.attribution && !attribution.includes(record.attribution)) {
    attribution.push(record.attribution);
  }
  const bridge: BridgeResult = {
    candles,
    instrumentId: record.instrumentId,
    intervalMs: record.intervalMs,
    decisions,
    excluded,
    gaps,
    volumeIsTraded,
    attribution,
  };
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
      bars: candles.length,
      excluded,
      gaps: gaps.length,
      periodStart,
      periodEnd,
      strategyId: req.strategy.id ?? null,
      strategyName: req.strategy.name,
      strategyVersion: req.strategy.version ?? null,
      strategyVersionId: req.strategy.versionId ?? null,
      strategyVersionConfirmed: req.strategy.versionConfirmed ?? null,
      inputDigest: candleDigest(candles),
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
      volumeIsTraded,
      expectedClosureGaps: classes.expectedClosure.length,
      genuineGaps: classes.genuine.length,
      executionAssumptions: executionAssumptions(symbol, market, priceSide, req.costs),
      range: req.range ? { fromMs: req.range.fromMs ?? null, toMs: req.range.toMs ?? null } : null,
      datasetBars: record.barCount,
      readBatches: batches,
      ...personalRecords(result, record, req, startedAt, req.range ?? null),
    },
  };
}

/** Stores a run summary (metrics + provenance, never bars) in the research store. */
export async function recordResearchRun(
  store: ResearchStore,
  summary: PersonalRunSummary,
): Promise<void> {
  const p = summary.provenance;
  await store.putRun({
    runId: p.runId,
    ownerUserId: p.ownerUserId,
    datasetId: p.datasetId,
    ranAt: p.ranAt,
    summary,
  });
}

export async function listResearchRuns(
  store: ResearchStore,
  ownerUserId: string,
  limit = 50,
): Promise<PersonalRunSummary[]> {
  return (await store.listRuns(ownerUserId, limit))
    .map((r) => r.summary as PersonalRunSummary)
    .filter((s) => s?.provenance?.ownerUserId === ownerUserId);
}
