/**
 * Research store + streaming import + legacy migration + research backtests, against a
 * real IndexedDB implementation (fake-indexeddb, the W3C-conformance-tested in-memory
 * engine). Browser IndexedDB itself is exercised by scripts/e2e/research-workspace.mjs.
 */
import "fake-indexeddb/auto";
import { describe, expect, test } from "bun:test";
import { syntheticCandles } from "../../src/lib/vie/adapters/synthetic";
import { canonicalEvent } from "../../src/lib/vie/chunkCodec";
import type { CandleEvent } from "../../src/lib/vie/events";
import { defineFxInstrument } from "../../src/lib/vie/fx";
import type { CanonicalInstrument } from "../../src/lib/vie/instrument";
import { importUserSuppliedFile, type LocalImportInput } from "../../src/lib/vie/localImport";
import {
  IndexedDbLocalSeriesStore,
  localRecordFromImport,
  saveLocalSeries,
} from "../../src/lib/vie/localStore";
import {
  lastMigrationReport,
  LEGACY_RUNS_PREFIX,
  migrateLegacyStore,
  readLegacyRecords,
  removeVerifiedLegacyCopies,
} from "../../src/lib/vie/legacyMigration";
import {
  runPersonalDatasetBacktest,
  runResearchDatasetBacktest,
  summarise,
} from "../../src/lib/vie/personalBacktest";
import { ResearchStore, StorageQuotaError } from "../../src/lib/vie/researchStore";
import {
  bytesByteSource,
  stageStreamingImport,
  type ImportProgress,
  type StreamImportInput,
} from "../../src/lib/vie/streamingImport";
import { crossUp, longStrategy, NO_COSTS } from "../backtest/fixtures";
import { binanceSpot } from "./fixtures";

const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const B = "bbbbbbbb-0000-4000-8000-00000000000b";
const NOW = Date.UTC(2026, 10, 24, 12);
const HOUR = 3_600_000;
let dbSeq = 0;
const freshStore = (storage: ConstructorParameters<typeof ResearchStore>[2] = null) =>
  new ResearchStore(indexedDB, `research-test-${++dbSeq}`, storage);

const attestation = (id: string) => ({
  id,
  sourceName: "My own exported bars",
  basis: "owned" as const,
  acknowledgedAt: new Date(NOW).toISOString(),
  statementVersion: "local-personal-data-v1" as const,
  acknowledged: true as const,
});

function cryptoCsv(seed: number, count: number, extra: string[] = []): Uint8Array {
  const rows = syntheticCandles({
    instrument: binanceSpot,
    startMs: Date.UTC(2025, 0, 1),
    intervalMs: HOUR,
    count,
    seed,
    startPrice: 100,
  }).map((c) => [c.openTimeMs, c.open, c.high, c.low, c.close, c.baseVolume].join(","));
  return new TextEncoder().encode(
    ["timestamp,open,high,low,close,volume", ...rows, ...extra].join("\n"),
  );
}

/** EURUSD hourly bid bars across a weekend: Fri 2026-11-06 12:00 UTC → Mon 2026-11-09 12:00. */
function fxCsv(): Uint8Array {
  const rows: string[] = [];
  for (let t = Date.UTC(2026, 10, 6, 12); t <= Date.UTC(2026, 10, 9, 12); t += HOUR) {
    const closed = t >= Date.UTC(2026, 10, 6, 22) && t < Date.UTC(2026, 10, 8, 22);
    if (closed || t === Date.UTC(2026, 10, 9, 3)) continue; // weekend closure + one genuine gap
    rows.push(`${t},1.10000,1.10050,1.09950,1.10020,12.5`);
  }
  return new TextEncoder().encode(["timestamp,open,high,low,close,volume", ...rows].join("\n"));
}

function stageInput(
  store: ResearchStore,
  bytes: Uint8Array,
  over: Partial<StreamImportInput> = {},
): StreamImportInput {
  return {
    source: bytesByteSource(bytes),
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
    attestation: attestation("att-1"),
    limits: { sliceBytes: 4096, chunkRows: 97 },
    yieldToUi: async () => {},
    ...over,
  };
}

async function readAll(store: ResearchStore, id: string, owner = A, range = {}) {
  const out: CandleEvent[] = [];
  for await (const batch of store.readRange(id, owner, { batchChunks: 3, ...range }))
    out.push(...batch);
  return out;
}

async function chunkCount(store: ResearchStore): Promise<number> {
  const db = await store.open();
  const tx = db.transaction("chunks", "readonly");
  return new Promise((resolve) => {
    const r = tx.objectStore("chunks").count();
    r.onsuccess = () => resolve(r.result);
  });
}

describe("atomic import lifecycle", () => {
  test("staged data is invisible until commit; progress reaches 100 only after commit", async () => {
    const store = freshStore();
    const seen: ImportProgress[] = [];
    const staged = await stageStreamingImport(
      stageInput(store, cryptoCsv(1, 1000), { onProgress: (p) => seen.push(p) }),
    );
    expect(await store.listDatasets(A)).toEqual([]);
    expect(await store.getDataset(staged.summary.datasetId, A)).toBeNull();
    expect(Math.max(...seen.map((p) => p.percent))).toBeLessThanOrEqual(95);
    expect(seen.at(-1)?.phase).toBe("staged");
    const record = await staged.commit();
    expect(seen.at(-1)).toMatchObject({ phase: "complete", percent: 100 });
    expect(record).toMatchObject({ status: "complete", barCount: 1000, ownerUserId: A });
    expect((await store.listDatasets(A)).map((d) => d.id)).toEqual([record.id]);
    expect(record.chunkIndex.length).toBe(Math.ceil(1000 / 97));
  });

  test("the streamed result equals the in-memory importer, bar for bar", async () => {
    const bytes = cryptoCsv(2, 700, ["bad,row", `${Date.UTC(2025, 0, 1)},1,1,1,1,1`]);
    const base: LocalImportInput = {
      bytes: bytes.slice().buffer as ArrayBuffer,
      fileName: "own.csv",
      format: "ohlcv_csv_v1",
      userId: A,
      instrument: binanceSpot,
      intervalMs: HOUR,
      timestampFormat: "unix_ms",
      volumeSemantics: "traded",
      receiveTimeMs: NOW,
      attestation: attestation("att-1"),
    };
    const memory = await importUserSuppliedFile(base);
    const store = freshStore();
    const staged = await stageStreamingImport(stageInput(store, bytes));
    const s = staged.summary;
    expect([s.fileSha256, s.entitlementId]).toEqual([memory.fileSha256, memory.entitlementId]);
    expect([s.accepted, s.rejectedCount, s.duplicates, s.outOfOrder, s.gaps]).toEqual([
      memory.bridge.candles.length,
      memory.rejected.length,
      memory.quality.duplicates,
      memory.quality.outOfOrder,
      memory.quality.gaps.length,
    ]);
    expect(s.rejectedSample).toEqual(memory.rejected);
    const record = await staged.commit();
    const events = await readAll(store, record.id);
    expect(events.map(canonicalEvent)).toEqual(memory.events.map(canonicalEvent));
  });

  test("cancel mid-stream: nothing visible, no staged bars left, session says cancelled", async () => {
    const store = freshStore();
    const ctl = new AbortController();
    const input = stageInput(store, cryptoCsv(3, 3000), {
      signal: ctl.signal,
      onProgress: (p) => p.bytesRead > 20_000 && ctl.abort(),
    });
    await expect(stageStreamingImport(input)).rejects.toThrow(/cancelled; nothing was saved/);
    expect(await store.listDatasets(A)).toEqual([]);
    expect(await chunkCount(store)).toBe(0);
    expect((await store.listSessions(A))[0]?.status).toBe("cancelled");
  });

  test("discard after review deletes the staged bars", async () => {
    const store = freshStore();
    const staged = await stageStreamingImport(stageInput(store, cryptoCsv(4, 500)));
    expect(await chunkCount(store)).toBeGreaterThan(0);
    await staged.discard();
    expect([await chunkCount(store), (await store.listDatasets(A)).length]).toEqual([0, 0]);
    expect((await store.listSessions(A))[0]?.status).toBe("discarded");
    await expect(staged.commit()).rejects.toThrow(/already saved or discarded/);
  });

  test("structural CSV errors fail the file and leave nothing behind", async () => {
    const store = freshStore();
    const bytes = new TextEncoder().encode(
      'timestamp,open,high,low,close,volume\n1,2,3,"4"x,5,6\n',
    );
    await expect(stageStreamingImport(stageInput(store, bytes))).rejects.toThrow(
      /after a closing quote/,
    );
    expect([await chunkCount(store), (await store.listDatasets(A)).length]).toEqual([0, 0]);
    expect((await store.listSessions(A))[0]?.status).toBe("failed");
  });

  test("file-level rules are checked before anything is written", async () => {
    const store = freshStore();
    await expect(
      stageStreamingImport(stageInput(store, cryptoCsv(1, 5), { fileName: "own.txt" })),
    ).rejects.toThrow(/Expected a \.csv file/);
    await expect(
      stageStreamingImport(stageInput(store, cryptoCsv(1, 5), { limits: { maxFileBytes: 10 } })),
    ).rejects.toThrow(/File size must be/);
    await expect(
      stageStreamingImport(
        stageInput(store, new TextEncoder().encode("timestamp,open,high,low\n1,1,1,1\n")),
      ),
    ).rejects.toThrow(/Missing CSV column: close/);
    expect(await store.listSessions(A)).toHaveLength(1); // only the missing-column one started
  });

  test("row limit is enforced and configurable", async () => {
    const store = freshStore();
    await expect(
      stageStreamingImport(
        stageInput(store, cryptoCsv(1, 300), {
          limits: { maxRows: 250, chunkRows: 97, sliceBytes: 4096 },
        }),
      ),
    ).rejects.toThrow(/exceeds the 250-row limit/);
    expect(await chunkCount(store)).toBe(0);
  });

  test("an identical file is refused, not duplicated", async () => {
    const store = freshStore();
    await (await stageStreamingImport(stageInput(store, cryptoCsv(5, 200)))).commit();
    await expect(stageStreamingImport(stageInput(store, cryptoCsv(5, 200)))).rejects.toThrow(
      /already saved as a dataset/,
    );
    expect(await store.listDatasets(A)).toHaveLength(1);
  });

  test("FX: bid side, weekend closure vs genuine gap, no traded volume", async () => {
    const store = freshStore();
    const staged = await stageStreamingImport(
      stageInput(store, fxCsv(), {
        instrument: defineFxInstrument("EURUSD"),
        priceSide: "bid",
        volumeSemantics: "quoted_size",
      }),
    );
    expect(staged.summary).toMatchObject({
      priceSide: "bid",
      genuineGaps: 1,
      volumeIsTraded: false,
    });
    expect(staged.summary.expectedClosureGaps).toBe(48);
    await expect(
      stageStreamingImport(
        stageInput(freshStore(), fxCsv(), {
          instrument: defineFxInstrument("EURUSD"),
          priceSide: "bid",
          volumeSemantics: "traded",
        }),
      ),
    ).rejects.toThrow(/no traded volume/);
  });
});

describe("quota", () => {
  test("preflight refuses a file that will not fit, before writing anything", async () => {
    const store = freshStore({ estimate: async () => ({ usage: 99_000_000, quota: 100_000_000 }) });
    await expect(stageStreamingImport(stageInput(store, cryptoCsv(1, 100)))).rejects.toThrow(
      StorageQuotaError,
    );
    expect(await store.listSessions(A)).toEqual([]);
  });

  test("a quota error mid-import rolls back the import and never touches existing datasets", async () => {
    const store = freshStore();
    const kept = await (await stageStreamingImport(stageInput(store, cryptoCsv(6, 150)))).commit();
    const keptBars = await chunkCount(store);
    let calls = 0;
    const original = store.appendChunk.bind(store);
    store.appendChunk = async (...args) => {
      calls += 1;
      if (calls === 3) throw new StorageQuotaError("Browser storage is full.");
      return original(...args);
    };
    await expect(stageStreamingImport(stageInput(store, cryptoCsv(7, 1000)))).rejects.toThrow(
      /storage is full/,
    );
    expect((await store.listDatasets(A)).map((d) => d.id)).toEqual([kept.id]);
    expect(await chunkCount(store)).toBe(keptBars);
    expect((await store.listSessions(A))[0]?.status).toBe("quota_exceeded");
  });
});

describe("interrupted-import recovery", () => {
  test("a staged import from a closed page is cleaned up and never exposed", async () => {
    const name = `research-test-${++dbSeq}`;
    const first = new ResearchStore(indexedDB, name, null);
    const staged = await stageStreamingImport(stageInput(first, cryptoCsv(8, 400)));
    expect(staged.summary.stored).toBe(400);
    // Simulate a reload: a new page has a new store instance with no live imports.
    const second = new ResearchStore(indexedDB, name, null);
    expect(await second.listDatasets(A)).toEqual([]);
    expect(await second.recoverInterrupted(60_000)).toEqual({ interrupted: 0, chunksDeleted: 0 });
    const report = await second.recoverInterrupted(0);
    expect(report.interrupted).toBe(1);
    expect(report.chunksDeleted).toBe(Math.ceil(400 / 97));
    expect(await chunkCount(second)).toBe(0);
    expect((await second.listSessions(A))[0]?.status).toBe("interrupted");
    await expect(staged.commit()).rejects.toThrow(/no longer exists/);
    expect(await second.listDatasets(A)).toEqual([]);
  });
});

describe("owner partitioning (application-enforced, not a security boundary)", () => {
  test("A imports; B sees nothing and cannot read or delete it; deletes are independent", async () => {
    const store = freshStore();
    const a = await (await stageStreamingImport(stageInput(store, cryptoCsv(9, 120)))).commit();
    const b = await (
      await stageStreamingImport(
        stageInput(store, cryptoCsv(10, 80), { userId: B, attestation: attestation("att-b") }),
      )
    ).commit();
    expect((await store.listDatasets(B)).map((d) => d.id)).toEqual([b.id]);
    expect(await store.getDataset(a.id, B)).toBeNull();
    await expect(readAll(store, a.id, B)).rejects.toThrow(/not found for this user/);
    expect(await store.deleteDataset(a.id, B)).toBe(false);
    expect((await store.listDatasets(A)).map((d) => d.id)).toEqual([a.id]);
    expect(await store.deleteDataset(b.id, B)).toBe(true);
    expect((await store.listDatasets(A)).map((d) => d.id)).toEqual([a.id]);
    expect(await readAll(store, a.id)).toHaveLength(120);
    // The same file imported by B is B's own dataset, not a duplicate of A's.
    const bSame = await stageStreamingImport(
      stageInput(store, cryptoCsv(9, 120), { userId: B, attestation: attestation("att-b2") }),
    );
    expect(bSame.summary.fileSha256).toBe(a.fileSha256 ?? "missing");
    await bSame.commit();
    expect(await store.listDatasets(B)).toHaveLength(1);
  });
});

describe("range reads", () => {
  test("only the requested time range is returned, read chunk-batch by chunk-batch", async () => {
    const store = freshStore();
    const d = await (await stageStreamingImport(stageInput(store, cryptoCsv(11, 1000)))).commit();
    const from = Date.UTC(2025, 0, 10);
    const to = Date.UTC(2025, 0, 12) - 1;
    const events = await readAll(store, d.id, A, { fromMs: from, toMs: to });
    expect(events).toHaveLength(48);
    expect(events.every((e) => e.openTimeMs >= from && e.openTimeMs <= to)).toBe(true);
    let batches = 0;
    for await (const _ of store.readRange(d.id, A, { fromMs: from, toMs: to, batchChunks: 1 }))
      batches += 1;
    expect(batches).toBeLessThanOrEqual(2); // 48 bars span at most two 97-row chunks
  });
});

describe("research backtests: same bridge, same engine, same answer", () => {
  const strategy = longStrategy([crossUp(100)]);
  test("identical metrics and input digest to the in-memory path; deterministic", async () => {
    const bytes = cryptoCsv(12, 900);
    const memory = await importUserSuppliedFile({
      bytes: bytes.slice().buffer as ArrayBuffer,
      fileName: "own.csv",
      format: "ohlcv_csv_v1",
      userId: A,
      instrument: binanceSpot,
      intervalMs: HOUR,
      timestampFormat: "unix_ms",
      volumeSemantics: "traded",
      receiveTimeMs: NOW,
      attestation: attestation("att-1"),
    });
    const legacy = new IndexedDbLocalSeriesStore(`legacy-bt-${++dbSeq}`, indexedDB);
    await saveLocalSeries(localRecordFromImport(memory, A, "legacy-ds"), legacy, new Date(NOW));
    const viaLegacy = await runPersonalDatasetBacktest({
      datasetId: "legacy-ds",
      ownerUserId: A,
      store: legacy,
      strategy,
      initialCapital: 10_000,
      riskPerTradePct: 1,
      costs: NO_COSTS,
      now: new Date(NOW),
    });
    const store = freshStore();
    const d = await (await stageStreamingImport(stageInput(store, bytes))).commit();
    const run = (batchChunks: number) =>
      runResearchDatasetBacktest({
        datasetId: d.id,
        ownerUserId: A,
        store,
        strategy,
        initialCapital: 10_000,
        riskPerTradePct: 1,
        costs: NO_COSTS,
        now: new Date(NOW),
        batchChunks,
      });
    const r1 = await run(1);
    const r2 = await run(5);
    expect(r1.result.metrics).toEqual(viaLegacy.result.metrics);
    expect(r1.result.trades).toEqual(viaLegacy.result.trades);
    expect(r1.provenance.inputDigest).toBe(viaLegacy.provenance.inputDigest);
    expect(r2.provenance.inputDigest).toBe(r1.provenance.inputDigest);
    expect(r2.result.metrics).toEqual(r1.result.metrics);
    expect(r1.provenance).toMatchObject({
      engine: "runBacktest",
      storage: "local-device-only",
      fileSha256: d.fileSha256,
      entitlementId: d.entitlementId,
      datasetBars: 900,
      bars: viaLegacy.provenance.bars,
    });
    expect(summarise(r1).trades).toBe(r1.result.trades.length);
  });

  test("range runs, bar limits and owner scope", async () => {
    const store = freshStore();
    const d = await (await stageStreamingImport(stageInput(store, cryptoCsv(13, 600)))).commit();
    const base = {
      datasetId: d.id,
      ownerUserId: A,
      store,
      strategy,
      initialCapital: 10_000,
      riskPerTradePct: 1,
      costs: NO_COSTS,
      now: new Date(NOW),
    };
    const ranged = await runResearchDatasetBacktest({
      ...base,
      range: { fromMs: Date.UTC(2025, 0, 5), toMs: Date.UTC(2025, 0, 10) - 1 },
    });
    expect(ranged.provenance.bars).toBe(120);
    expect(ranged.provenance.range).toEqual({
      fromMs: Date.UTC(2025, 0, 5),
      toMs: Date.UTC(2025, 0, 10) - 1,
    });
    await expect(runResearchDatasetBacktest({ ...base, maxBars: 100 })).rejects.toThrow(
      /more than 100 bars/,
    );
    await expect(runResearchDatasetBacktest({ ...base, ownerUserId: B })).rejects.toThrow(
      /not found/,
    );
  });
});

describe("legacy migration (v1 device store → research store)", () => {
  async function legacyFixture() {
    const legacyName = `fortaflow-vie-local-test-${++dbSeq}`;
    const legacy = new IndexedDbLocalSeriesStore(legacyName, indexedDB);
    const crypto1 = await importUserSuppliedFile({
      bytes: cryptoCsv(20, 300).slice().buffer as ArrayBuffer,
      fileName: "btc.csv",
      format: "ohlcv_csv_v1",
      userId: A,
      instrument: binanceSpot,
      intervalMs: HOUR,
      timestampFormat: "unix_ms",
      volumeSemantics: "traded",
      receiveTimeMs: NOW,
      attestation: attestation("att-c"),
    });
    const fx = await importUserSuppliedFile({
      bytes: fxCsv().slice().buffer as ArrayBuffer,
      fileName: "eurusd.csv",
      format: "ohlcv_csv_v1",
      userId: B,
      instrument: defineFxInstrument("EURUSD") as CanonicalInstrument,
      intervalMs: HOUR,
      timestampFormat: "unix_ms",
      volumeSemantics: "quoted_size",
      priceSide: "bid",
      receiveTimeMs: NOW,
      attestation: attestation("att-fx"),
    });
    const cryptoRecord = localRecordFromImport(crypto1, A, "legacy-crypto");
    // A pre-FX record: no priceSide on the record or its bars.
    delete (cryptoRecord as { priceSide?: unknown }).priceSide;
    for (const e of cryptoRecord.events) delete (e as { priceSide?: unknown }).priceSide;
    await saveLocalSeries(cryptoRecord, legacy, new Date(NOW));
    await saveLocalSeries(localRecordFromImport(fx, B, "legacy-fx"), legacy, new Date(NOW));
    // A malformed record, written around the legacy validator.
    const db = await new Promise<IDBDatabase>((resolve) => {
      const r = indexedDB.open(legacyName, 1);
      r.onsuccess = () => resolve(r.result);
    });
    await new Promise<void>((resolve) => {
      const tx = db.transaction("series", "readwrite");
      tx.objectStore("series").put({
        id: "legacy-bad",
        ownerUserId: A,
        instrumentId: "nope",
        events: [],
      });
      tx.oncomplete = () => resolve();
    });
    db.close();
    const runs = new Map<string, string>();
    const runStorage = {
      getItem: (k: string) => runs.get(k) ?? null,
      setItem: (k: string, v: string) => void runs.set(k, v),
      get length() {
        return runs.size;
      },
      key: (i: number) => [...runs.keys()][i] ?? null,
    };
    runs.set(
      LEGACY_RUNS_PREFIX + A,
      JSON.stringify([
        {
          provenance: {
            runId: "run-1",
            ownerUserId: A,
            datasetId: "legacy-crypto",
            ranAt: "2026-11-01T00:00:00Z",
          },
          metrics: {},
          trades: 3,
        },
        {
          provenance: {
            runId: "run-x",
            ownerUserId: B,
            datasetId: "x",
            ranAt: "2026-11-01T00:00:00Z",
          },
          metrics: {},
          trades: 0,
        },
      ]),
    );
    return { legacyName, cryptoRecord, runStorage };
  }

  test("migrates FX and crypto exactly, keeps ids, quarantines malformed data, keeps legacy copies", async () => {
    const { legacyName, cryptoRecord, runStorage } = await legacyFixture();
    const store = freshStore();
    const report = await migrateLegacyStore({
      store,
      legacyFactory: indexedDB,
      legacyName,
      runStorage,
    });
    expect(report.status).toBe("partial");
    expect(report.migrated.sort()).toEqual(["legacy-crypto", "legacy-fx"]);
    expect(report.quarantined.map((q) => q.legacyId)).toContain("legacy-bad");
    expect(report.quarantined.some((q) => /not this owner/.test(q.reason))).toBe(true);
    expect(report.runsMigrated).toBe(1);
    const c = await store.getDataset("legacy-crypto", A);
    expect(c).toMatchObject({
      priceSide: "trade",
      fileSha256: cryptoRecord.fileSha256,
      migratedFrom: { legacyId: "legacy-crypto" },
    });
    expect(c?.fingerprint?.method).toBe("webcrypto-whole-file");
    const events = await readAll(store, "legacy-crypto");
    expect(events.map(canonicalEvent)).toEqual(cryptoRecord.events.map(canonicalEvent));
    expect("priceSide" in (events[0] as object)).toBe(false);
    const fx = await store.getDataset("legacy-fx", B);
    expect(fx).toMatchObject({
      priceSide: "bid",
      productType: "fx_spot",
      volumeSemantics: "quoted_size",
    });
    expect(fx?.quality.expectedClosureGaps).toBe(48);
    expect(await store.getDataset("legacy-fx", A)).toBeNull();
    expect((await readLegacyRecords(indexedDB, legacyName)).length).toBe(3); // nothing deleted
    expect((await lastMigrationReport(store))?.migrated).toHaveLength(2);
  });

  test("idempotent: a second run writes nothing new", async () => {
    const { legacyName, runStorage } = await legacyFixture();
    const store = freshStore();
    await migrateLegacyStore({ store, legacyFactory: indexedDB, legacyName, runStorage });
    const again = await migrateLegacyStore({
      store,
      legacyFactory: indexedDB,
      legacyName,
      runStorage,
    });
    expect(again.migrated).toEqual([]);
    expect(again.alreadyPresent.sort()).toEqual(["legacy-crypto", "legacy-fx"]);
    expect([again.runsMigrated, again.runsAlreadyPresent]).toEqual([0, 1]);
    expect(await store.listDatasets(A)).toHaveLength(1);
  });

  test("interrupted mid-dataset: nothing half-visible; a re-run completes it", async () => {
    const { legacyName } = await legacyFixture();
    const store = freshStore();
    const original = store.appendChunk.bind(store);
    let calls = 0;
    store.appendChunk = async (...args) => {
      if (++calls === 1) throw new Error("tab closed");
      return original(...args);
    };
    const first = await migrateLegacyStore({ store, legacyFactory: indexedDB, legacyName });
    expect(first.quarantined.some((q) => /could not be written: tab closed/.test(q.reason))).toBe(
      true,
    );
    const visible = [...(await store.listDatasets(A)), ...(await store.listDatasets(B))].length;
    expect(visible).toBe(first.migrated.length);
    store.appendChunk = original;
    const second = await migrateLegacyStore({ store, legacyFactory: indexedDB, legacyName });
    expect([...first.migrated, ...second.migrated].sort()).toEqual(["legacy-crypto", "legacy-fx"]);
  });

  test("no legacy database: nothing is created and the report says so", async () => {
    const store = freshStore();
    const name = `never-created-${++dbSeq}`;
    const report = await migrateLegacyStore({ store, legacyFactory: indexedDB, legacyName: name });
    expect(report.status).toBe("no_legacy_data");
    const dbs = await indexedDB.databases();
    expect(dbs.some((d) => d.name === name)).toBe(false);
  });

  test("legacy copies are removed only on request, only for the owner, only once re-verified", async () => {
    const { legacyName } = await legacyFixture();
    const store = freshStore();
    await migrateLegacyStore({ store, legacyFactory: indexedDB, legacyName });
    const out = await removeVerifiedLegacyCopies({
      store,
      legacyFactory: indexedDB,
      legacyName,
      ownerUserId: A,
    });
    expect(out.removed).toEqual(["legacy-crypto"]);
    const left = (await readLegacyRecords(indexedDB, legacyName))
      .map((r) => (r as { id: string }).id)
      .sort();
    expect(left).toEqual(["legacy-bad", "legacy-fx"]);
  });
});
