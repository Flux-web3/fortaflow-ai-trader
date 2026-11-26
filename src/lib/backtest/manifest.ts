/**
 * FFB-007 — the reproducibility manifest stored with every run.
 *
 * One record that answers "could this result be reproduced, from what, and how would I
 * know if the inputs changed?": the strategy version, the instrument contract, the
 * dataset and where it came from, a fingerprint of the exact bars evaluated, every model
 * version, the run configuration, its lifecycle, and — stated, not implied — whether the
 * evaluated bars can be retrieved again.
 *
 * A fingerprint alone is not reproducibility (AC-006.2): it detects change but cannot
 * restore data. So `dataset.retention` is explicit:
 *  - "retained-on-device": a personal dataset kept in this browser's IndexedDB research
 *    store (owner-only, local; NOT encrypted at rest by FortaFlow) — the run can be replayed
 *    from it and verified against the fingerprint;
 *  - "not-retained": server runs. The provider's bars were not stored (no retention right
 *    has been established for them); reopening re-fetches and compares fingerprints, and a
 *    mismatch is shown as a reconstruction, never as the evaluated input.
 */
import type { BacktestDiagnostics } from "../types";
import type { RunManifest } from "../types/quant";
import { COST_MODEL_VERSION } from "./costs";
import { DATA_QUALITY_VERSION } from "./dataQuality";
import { ENGINE_VERSION } from "./engine";
import { FILL_MODEL_VERSION } from "./fillModel";
import { INSTRUMENT_REGISTRY_VERSION, SIZING_VERSION } from "./instruments";
import { METRIC_AUDIT_VERSION } from "./metricAudit";

export const MANIFEST_VERSION = "rm-1";

export const SIMULATION_DISCLOSURE =
  "A historical simulation under the recorded assumptions — not a prediction, a guarantee or advice.";

type ManifestDataset = RunManifest["dataset"];

export interface ManifestInput {
  kind: RunManifest["kind"];
  strategy: RunManifest["strategy"];
  instrument: string;
  diagnostics: BacktestDiagnostics;
  dataset: Omit<ManifestDataset, "served" | "timezone"> & { served?: ManifestDataset["served"] };
  config: { initialCapital: number; riskPerTradePct: number };
  lifecycle: RunManifest["lifecycle"];
}

export function buildManifest(input: ManifestInput): RunManifest {
  const d = input.diagnostics;
  if (!d.input) throw new Error("A manifest needs the engine's input fingerprint (engine 1.5.0+).");
  const sizing = d.sizing;
  const retention =
    input.dataset.retention === "not-retained"
      ? " The evaluated bars were not retained; reopening re-fetches them and compares them with the input fingerprint."
      : " The evaluated dataset is kept on this device and can be replayed and checked against the input fingerprint.";
  return {
    version: MANIFEST_VERSION,
    kind: input.kind,
    strategy: input.strategy,
    instrument: {
      symbol: input.instrument,
      contractVersion: d.instrumentContract?.specVersion ?? null,
      registryVersion: INSTRUMENT_REGISTRY_VERSION,
    },
    dataset: {
      ...input.dataset,
      served: input.dataset.served ?? { from: d.input.firstBar, to: d.input.lastBar },
      timezone: "UTC",
    },
    input: d.input,
    versions: {
      engine: d.engineVersion ?? ENGINE_VERSION,
      instrumentRegistry: INSTRUMENT_REGISTRY_VERSION,
      costModel: d.costModel?.version ?? COST_MODEL_VERSION,
      fillModel: d.fillModel?.version ?? FILL_MODEL_VERSION,
      sizing: sizing?.version ?? SIZING_VERSION,
      dataQuality: d.dataQuality?.version ?? DATA_QUALITY_VERSION,
      metricAudit: d.metricAudit?.version ?? METRIC_AUDIT_VERSION,
    },
    config: {
      ...input.config,
      accountCurrency: sizing?.accountCurrency ?? null,
      accountCurrencySource: sizing?.accountCurrencySource ?? null,
    },
    lifecycle: input.lifecycle,
    disclosure: SIMULATION_DISCLOSURE + retention,
  };
}

/** What the server feed's bars mean, by provider (stated, not guessed beyond the provider). */
export function serverFeedSemantics(
  provider: string,
  volumeReported: boolean,
): { priceBasis: string; volumeSemantics: string } {
  if (provider === "binance") {
    return {
      priceBasis: "exchange trade prices (kline OHLC)",
      volumeSemantics: "traded base-asset volume",
    };
  }
  return {
    priceBasis: "provider quotes; bid / ask / mid basis not stated by the provider",
    volumeSemantics: volumeReported
      ? "provider volume (meaning not documented by the provider)"
      : "none reported",
  };
}

/** Manifest fields that differ between two runs, so a comparison can say why results differ. */
export function assumptionDifferences(
  a: RunManifest | undefined,
  b: RunManifest | undefined,
): string[] {
  if (!a || !b) return ["One of the runs predates the reproducibility manifest."];
  const out: string[] = [];
  const cmp = (label: string, x: unknown, y: unknown) => {
    if (JSON.stringify(x) !== JSON.stringify(y)) out.push(label);
  };
  cmp("engine version", a.versions.engine, b.versions.engine);
  cmp("fill model", a.versions.fillModel, b.versions.fillModel);
  cmp("cost model version", a.versions.costModel, b.versions.costModel);
  cmp("instrument contract", a.instrument.contractVersion, b.instrument.contractVersion);
  cmp("account currency", a.config.accountCurrency, b.config.accountCurrency);
  cmp("input data (fingerprint)", a.input.hex, b.input.hex);
  cmp("risk per trade", a.config.riskPerTradePct, b.config.riskPerTradePct);
  cmp("starting capital", a.config.initialCapital, b.config.initialCapital);
  cmp("strategy version", a.strategy.versionId, b.strategy.versionId);
  return out;
}
