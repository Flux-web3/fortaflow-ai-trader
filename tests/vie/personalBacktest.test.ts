/**
 * Milestone B: personal backtests on a device-local dataset. Owner isolation, entitlement
 * gating, deterministic replay (property-style over many seeds) and bounded local history.
 * Data: synthetic bars written in the user-supplied CSV layout (not provider data).
 */
import { describe, expect, test } from "bun:test";
import { syntheticCandles } from "../../src/lib/vie/adapters/synthetic";
import { importUserSuppliedFile } from "../../src/lib/vie/localImport";
import {
  localRecordFromImport,
  LocalStoreError,
  MemoryLocalSeriesStore,
  saveLocalSeries,
} from "../../src/lib/vie/localStore";
import {
  listPersonalRuns,
  MAX_LOCAL_RUNS,
  recordPersonalRun,
  runPersonalDatasetBacktest,
  summarise,
  type KeyValueStorage,
} from "../../src/lib/vie/personalBacktest";
import { crossUp, longStrategy, NO_COSTS } from "../backtest/fixtures";
import { binanceSpot } from "./fixtures";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-11-23T10:00:00.000Z");
const HOUR = 3_600_000;

function csvBytes(seed: number, count: number): ArrayBuffer {
  const rows = syntheticCandles({
    instrument: binanceSpot,
    startMs: Date.UTC(2025, 0, 1),
    intervalMs: HOUR,
    count,
    seed,
    startPrice: 100,
  }).map((c) => [c.openTimeMs, c.open, c.high, c.low, c.close, c.baseVolume].join(","));
  const text = ["timestamp,open,high,low,close,volume", ...rows].join("\n");
  const encoded = new TextEncoder().encode(text);
  return encoded.buffer.slice(
    encoded.byteOffset,
    encoded.byteOffset + encoded.byteLength,
  ) as ArrayBuffer;
}

async function storedDataset(seed = 7, count = 400, owner = OWNER, id = "ds-1") {
  const result = await importUserSuppliedFile({
    bytes: csvBytes(seed, count),
    fileName: `own-${seed}.csv`,
    format: "ohlcv_csv_v1",
    userId: owner,
    instrument: binanceSpot,
    intervalMs: HOUR,
    timestampFormat: "unix_ms",
    volumeSemantics: "traded",
    receiveTimeMs: NOW.getTime(),
    attestation: {
      id: `att-${seed}-${owner}`,
      sourceName: "My own exported bars",
      basis: "owned",
      acknowledgedAt: NOW.toISOString(),
      statementVersion: "local-personal-data-v1",
      acknowledged: true,
    },
  });
  const store = new MemoryLocalSeriesStore();
  await saveLocalSeries(localRecordFromImport(result, owner, id), store, NOW);
  return { store, result };
}

const request = (store: MemoryLocalSeriesStore, over: Record<string, unknown> = {}) => ({
  datasetId: "ds-1",
  ownerUserId: OWNER,
  store,
  strategy: longStrategy([crossUp(100)]),
  initialCapital: 10_000,
  riskPerTradePct: 1,
  costs: NO_COSTS,
  now: NOW,
  ...over,
});

class MapStorage implements KeyValueStorage {
  private readonly m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
}

describe("personal dataset backtest", () => {
  test("runs the stored dataset end to end through the unchanged engine, with provenance", async () => {
    const { store } = await storedDataset();
    const out = await runPersonalDatasetBacktest(request(store));
    expect(out.result.bars).toHaveLength(400);
    expect(out.provenance).toMatchObject({
      datasetId: "ds-1",
      instrumentId: "binance:spot:BTCUSDT",
      sourceKind: "user_supplied",
      bars: 400,
      storage: "local-device-only",
      engine: "runBacktest",
      entitlementStatus: "approved_personal",
    });
    expect(out.provenance.fileSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(out.provenance.inputDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  test("another signed-in user cannot run the owner's dataset", async () => {
    const { store } = await storedDataset();
    await expect(
      runPersonalDatasetBacktest(request(store, { ownerUserId: OTHER })),
    ).rejects.toThrow(LocalStoreError);
  });

  test("invalid run parameters are refused before any data is read", async () => {
    const { store } = await storedDataset();
    await expect(runPersonalDatasetBacktest(request(store, { initialCapital: 0 }))).rejects.toThrow(
      /capital/,
    );
    await expect(
      runPersonalDatasetBacktest(request(store, { riskPerTradePct: 150 })),
    ).rejects.toThrow(/Risk/);
  });

  test("property: for any seed, a re-run reproduces the same input digest, trades and metrics", async () => {
    for (let seed = 1; seed <= 25; seed += 1) {
      const { store, result } = await storedDataset(seed, 120);
      const a = await runPersonalDatasetBacktest(request(store));
      const b = await runPersonalDatasetBacktest(request(store));
      expect(a.provenance.inputDigest).toBe(b.provenance.inputDigest);
      expect(b.result.trades).toEqual(a.result.trades);
      expect(b.result.metrics).toEqual(a.result.metrics);
      // Every accepted row is a bar the engine saw; nothing was fabricated or dropped silently.
      expect(
        a.provenance.bars + a.provenance.excluded.flagged + a.provenance.excluded.notFinal,
      ).toBe(result.events.length);
    }
  });

  test("different data yields a different digest (the digest really identifies the input)", async () => {
    const one = await runPersonalDatasetBacktest(request((await storedDataset(1, 120)).store));
    const two = await runPersonalDatasetBacktest(request((await storedDataset(2, 120)).store));
    expect(one.provenance.inputDigest).not.toBe(two.provenance.inputDigest);
  });
});

describe("local run history", () => {
  test("keeps metrics and provenance only, newest first, bounded, per user", async () => {
    const { store } = await storedDataset();
    const out = await runPersonalDatasetBacktest(request(store));
    const storage = new MapStorage();
    for (let i = 0; i < MAX_LOCAL_RUNS + 5; i += 1) recordPersonalRun(storage, summarise(out));
    const runs = listPersonalRuns(storage, OWNER);
    expect(runs).toHaveLength(MAX_LOCAL_RUNS);
    expect(Object.keys(runs[0] ?? {}).sort()).toEqual(["metrics", "provenance", "trades"]);
    expect(JSON.stringify(runs)).not.toContain('"bars":[');
    expect(listPersonalRuns(storage, OTHER)).toEqual([]);
  });

  test("corrupted or foreign history entries are ignored, not surfaced", () => {
    const storage = new MapStorage();
    storage.setItem(`fortaflow:personal-runs:v1:${OWNER}`, "{not json");
    expect(listPersonalRuns(storage, OWNER)).toEqual([]);
    storage.setItem(
      `fortaflow:personal-runs:v1:${OWNER}`,
      JSON.stringify([{ provenance: { ownerUserId: OTHER }, metrics: {}, trades: 0 }]),
    );
    expect(listPersonalRuns(storage, OWNER)).toEqual([]);
  });
});

describe("user-declared instrument (personal import form)", () => {
  test("normalises case, qualifies venue/product and rejects malformed input", async () => {
    const { declaredInstrument } = await import("../../src/lib/vie/userInstrument");
    const spot = declaredInstrument({
      venue: "binance",
      productType: "spot",
      symbol: " ethbtc ",
      baseAsset: "eth",
      quoteAsset: "btc",
    });
    expect(spot.id).toBe("binance:spot:ETHBTC");
    expect(spot.contractMultiplier).toBeNull();
    const perp = declaredInstrument({
      venue: "bybit",
      productType: "linear_perpetual",
      symbol: "BTCUSDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
    });
    expect(perp.id).toBe("bybit:linear_perpetual:BTCUSDT");
    expect(perp.status).toBe("supported");
    expect(() =>
      declaredInstrument({
        venue: "binance",
        productType: "spot",
        symbol: "BTC/USDT",
        baseAsset: "BTC",
        quoteAsset: "USDT",
      }),
    ).toThrow();
    expect(() =>
      declaredInstrument({
        venue: "binance",
        productType: "spot",
        symbol: "BTCUSDT",
        baseAsset: "",
        quoteAsset: "USDT",
      }),
    ).toThrow();
  });
});
