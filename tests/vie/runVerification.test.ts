/**
 * FFB-007 — a personal run carries a manifest and can be verified by replaying it from the
 * retained dataset: identical when nothing changed, "data-changed" when the stored bars no
 * longer match the fingerprint, "unverifiable" when the dataset is gone. Real IndexedDB
 * semantics via fake-indexeddb.
 */
import "fake-indexeddb/auto";
import { describe, expect, test } from "bun:test";
import { syntheticCandles } from "../../src/lib/vie/adapters/synthetic";
import {
  runResearchDatasetBacktest,
  summarise,
  verifyResearchRun,
  type ReplayStrategy,
} from "../../src/lib/vie/personalBacktest";
import { ResearchStore } from "../../src/lib/vie/researchStore";
import { decimal } from "../../src/lib/vie/decimal";
import type { CandleEvent } from "../../src/lib/vie/events";
import { bytesByteSource, stageStreamingImport } from "../../src/lib/vie/streamingImport";
import { crossUp, longStrategy, NO_COSTS } from "../backtest/fixtures";
import { binanceSpot } from "./fixtures";

const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const NOW = Date.UTC(2026, 10, 24, 12);
const HOUR = 3_600_000;
let seq = 0;

function csv(seed: number, count: number): Uint8Array {
  const rows = syntheticCandles({
    instrument: binanceSpot,
    startMs: Date.UTC(2025, 0, 1),
    intervalMs: HOUR,
    count,
    seed,
    startPrice: 100,
  }).map((c) => [c.openTimeMs, c.open, c.high, c.low, c.close, c.baseVolume].join(","));
  return new TextEncoder().encode(["timestamp,open,high,low,close,volume", ...rows].join("\n"));
}

async function setup() {
  const store = new ResearchStore(indexedDB, `verify-test-${++seq}`, null);
  const staged = await stageStreamingImport({
    source: bytesByteSource(csv(7, 600)),
    store,
    datasetId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    fileName: "own.csv",
    format: "ohlcv_csv_v1",
    userId: A,
    instrument: binanceSpot,
    intervalMs: HOUR,
    timestampFormat: "unix_ms",
    volumeSemantics: "traded",
    receiveTimeMs: NOW,
    attestation: {
      id: "att-1",
      sourceName: "My own exported bars",
      basis: "owned",
      acknowledgedAt: new Date(NOW).toISOString(),
      statementVersion: "local-personal-data-v1",
      acknowledged: true,
    },
    limits: { sliceBytes: 4096, chunkRows: 97 },
    yieldToUi: async () => {},
  });
  const dataset = await staged.commit();
  const strategy: ReplayStrategy = {
    ...longStrategy([crossUp(100)]),
    id: "s1",
    version: "1.0",
    versionId: "v1",
    versionConfirmed: true,
  };
  const outcome = await runResearchDatasetBacktest({
    datasetId: dataset.id,
    ownerUserId: A,
    store,
    strategy,
    initialCapital: 10_000,
    riskPerTradePct: 1,
    costs: NO_COSTS,
    account: { currency: "USDT", currencySource: "user" },
    now: new Date(NOW),
  });
  return { store, dataset, strategy, outcome, summary: summarise(outcome) };
}

describe("personal run manifest", () => {
  test("records the dataset, retention, fingerprint, versions and contract sizing", async () => {
    const { outcome, dataset } = await setup();
    const m = outcome.provenance.manifest!;
    expect(m.version).toBe("rm-1");
    expect(m.kind).toBe("personal");
    expect(m.dataset).toMatchObject({
      id: dataset.id,
      datasetFingerprint: dataset.fileSha256,
      retention: "retained-on-device",
      timezone: "UTC",
      volumeSemantics: "traded",
    });
    expect(m.dataset.retentionNote).toContain("not encrypted");
    expect(m.input.bars).toBe(outcome.bridge.candles.length);
    expect(m.versions).toMatchObject({ engine: "1.5.0", costModel: "cm-1", fillModel: "fm-1" });
    expect(m.strategy).toMatchObject({ versionId: "v1", confirmed: true });
    // The dataset is binance:spot:BTCUSDT, so the BTCUSDT spot contract applies on a USDT account.
    expect(outcome.provenance.records?.sizing).toMatchObject({
      mode: "contract",
      accountCurrency: "USDT",
      conversion: { kind: "identity" },
    });
    expect(m.disclosure).toContain("not a prediction");
  });
});

describe("verifyResearchRun", () => {
  test("identical: same input fingerprint, same trades and metrics", async () => {
    const { store, strategy, summary } = await setup();
    const v = await verifyResearchRun(store, summary, strategy);
    expect(v.state).toBe("identical");
  });

  test("data-changed: a store whose bars differ from the evaluated input is detected", async () => {
    const { store, strategy, summary } = await setup();
    const tampered = Object.create(store) as ResearchStore;
    // A provider-style revision of ONE bar: its close moves up 0.1% (high widened to keep
    // the bar valid). Prices are decimal strings, so the revised values are too.
    tampered.readRange = async function* (...args: Parameters<ResearchStore["readRange"]>) {
      let first = true;
      for await (const batch of store.readRange(...args)) {
        const e = batch[0];
        if (first && e) {
          first = false;
          const close = Number(e.close) * 1.001;
          const revised: CandleEvent = {
            ...e,
            close: decimal(close.toFixed(8)),
            high: decimal(Math.max(Number(e.high), close).toFixed(8)),
          };
          yield [revised, ...batch.slice(1)];
        } else yield batch;
      }
    };
    const v = await verifyResearchRun(tampered, summary, strategy);
    expect(v.state).toBe("data-changed");
    expect(v.detail).toContain("differs");
  });

  test("unverifiable: the dataset was deleted", async () => {
    const { store, strategy, summary, dataset } = await setup();
    await store.deleteDataset(dataset.id, A);
    const v = await verifyResearchRun(store, summary, strategy);
    expect(v.state).toBe("unverifiable");
  });

  test("unverifiable: a different strategy version is refused rather than compared", async () => {
    const { store, strategy, summary } = await setup();
    const v = await verifyResearchRun(store, summary, { ...strategy, versionId: "v2" });
    expect(v.state).toBe("unverifiable");
  });
});
