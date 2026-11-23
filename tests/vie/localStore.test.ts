import { describe, expect, test } from "bun:test";
import { binanceSpot } from "./fixtures";
import { importUserSuppliedFile } from "../../src/lib/vie/localImport";
import {
  clearLocalSeriesForUser,
  deleteLocalSeries,
  listLocalSeriesForDisplay,
  loadLocalSeriesForBacktest,
  localRecordFromImport,
  MemoryLocalSeriesStore,
  saveLocalSeries,
  type LocalSeriesRecord,
} from "../../src/lib/vie/localStore";
import { EntitlementDenied } from "../../src/lib/vie/entitlements";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-11-22T10:00:00.000Z");

function bytes(text: string): ArrayBuffer {
  const encoded = new TextEncoder().encode(text);
  return encoded.buffer.slice(
    encoded.byteOffset,
    encoded.byteOffset + encoded.byteLength,
  ) as ArrayBuffer;
}

async function importedRecord() {
  const result = await importUserSuppliedFile({
    bytes: bytes("timestamp,open,high,low,close,volume\n1735689600000,100,102,99,101,1"),
    fileName: "own-data.csv",
    format: "ohlcv_csv_v1",
    userId: USER,
    instrument: binanceSpot,
    intervalMs: 60_000,
    timestampFormat: "unix_ms",
    volumeSemantics: "traded",
    receiveTimeMs: NOW,
    attestation: {
      id: "attestation-store-001",
      sourceName: "My own file",
      basis: "owned",
      acknowledgedAt: new Date(NOW).toISOString(),
      statementVersion: "local-personal-data-v1",
      acknowledged: true,
    },
  });
  return localRecordFromImport(result, USER, "local-series-001");
}

function baseRecord(overrides: Partial<LocalSeriesRecord>): LocalSeriesRecord {
  return {
    id: "series",
    ownerUserId: USER,
    instrumentId: binanceSpot.id,
    venue: "binance",
    productType: "spot",
    intervalMs: 60_000,
    provider: "synthetic",
    dataset: "klines",
    channel: "synthetic:seed:1",
    sourceKind: "synthetic",
    sourceName: "Synthetic fixture",
    fileName: null,
    fileSha256: null,
    format: null,
    importedAt: new Date(NOW).toISOString(),
    entitlementId: "P0-synthetic",
    attribution: null,
    attestation: null,
    quality: {
      accepted: 1,
      rejected: 0,
      duplicates: 0,
      outOfOrder: 0,
      gaps: 0,
      notFinal: 0,
      flagged: 0,
    },
    events: [],
    ...overrides,
  };
}

describe("local VIE series store", () => {
  test("stores, lists, loads and deletes only within the owning user namespace", async () => {
    const store = new MemoryLocalSeriesStore();
    const record = await importedRecord();
    const decision = await saveLocalSeries(record, store, new Date(NOW));
    expect(decision.allowed).toBe(true);
    expect((await store.get(record.id, USER))?.events).toHaveLength(1);
    expect(await store.get(record.id, OTHER)).toBeNull();
    expect(await store.list(OTHER)).toHaveLength(0);
    expect(await listLocalSeriesForDisplay(USER, store, new Date(NOW))).toHaveLength(1);
    expect(
      (await loadLocalSeriesForBacktest(record.id, USER, store, new Date(NOW))).record.id,
    ).toBe(record.id);
    expect(await deleteLocalSeries(record.id, OTHER, store)).toBe(false);
    expect(await deleteLocalSeries(record.id, USER, store)).toBe(true);
  });

  test("P1 Binance Vision cannot be persisted under its current entitlement", async () => {
    const store = new MemoryLocalSeriesStore();
    const record = baseRecord({
      id: "vision-spot",
      provider: "binance_vision",
      channel: "binance-vision:spot:klines",
      sourceKind: "binance_vision",
      sourceName: "Binance Vision Spot CSV",
      entitlementId: "P1-binance-vision-spot",
    });
    await expect(saveLocalSeries(record, store, new Date(NOW))).rejects.toBeInstanceOf(
      EntitlementDenied,
    );
    expect(await store.get(record.id, USER)).toBeNull();
  });

  test("P3 Market History personal historical bars can be stored locally", async () => {
    const store = new MemoryLocalSeriesStore();
    const record = baseRecord({
      id: "market-history-spot",
      provider: "market_history",
      channel: "market-history:crypto/spot:binance:bars",
      sourceKind: "market_history",
      sourceName: "Market History Binance Spot bars",
      entitlementId: "P3A-market-history-binance-spot",
    });
    const decision = await saveLocalSeries(record, store, new Date(NOW));
    expect(decision.allowed).toBe(true);
    expect(await store.get(record.id, USER)).not.toBeNull();
  });

  test("synthetic local series can be stored", async () => {
    const store = new MemoryLocalSeriesStore();
    const record = baseRecord({ id: "synthetic-1" });
    expect((await saveLocalSeries(record, store, new Date(NOW))).allowed).toBe(true);
  });

  test("clearUser removes only that user's local records", async () => {
    const store = new MemoryLocalSeriesStore();
    const record = await importedRecord();
    await saveLocalSeries(record, store, new Date(NOW));
    await store.put(baseRecord({ id: "other-user", ownerUserId: OTHER }));
    expect(await clearLocalSeriesForUser(USER, store)).toBe(1);
    expect(await store.get(record.id, USER)).toBeNull();
    expect(await store.get("other-user", OTHER)).not.toBeNull();
  });
});
