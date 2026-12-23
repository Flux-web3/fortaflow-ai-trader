/**
 * Personal research store: versioned IndexedDB schema for device-local datasets (FFB-131).
 *
 * WHAT IT IS
 *  - Dataset metadata, bars (in bounded chunks), import sessions, validation summaries,
 *    provenance and local backtest run history, partitioned by owner (the signed-in user).
 *  - The library lists metadata only; bars are read by range, chunk by chunk.
 *  - Imports are atomic: bars are written to a STAGING dataset in bounded transactions,
 *    and the dataset becomes visible only when one small commit transaction flips it to
 *    `complete`. A cancelled, failed, quota-exceeded or interrupted import is cleaned up
 *    and is never listed.
 *
 * WHAT IT IS NOT
 *  - Not a security boundary. Owner partitioning is enforced by this code (every read is
 *    scoped to the owner), but anyone with access to this browser profile can read the
 *    IndexedDB database directly (developer tools). Nothing is encrypted. Nothing is
 *    uploaded: there is no account-level sync and no server-side copy.
 *  - Not durable storage. The browser may evict site data under storage pressure unless
 *    persistence is granted, and even then the user can clear it. Treat it as a cache of
 *    files you still have.
 *
 * RETENTION
 *  - Datasets are kept until the user deletes them. Nothing here ever deletes a complete
 *    dataset to make room: an import that does not fit fails, and says so.
 *  - Staging bars of a cancelled/failed/interrupted import are deleted automatically (they
 *    never became a dataset). The import-session audit row is kept (metadata only).
 *  - Up to MAX_SESSIONS_PER_OWNER session rows and MAX_RUNS_PER_OWNER run summaries are
 *    kept per owner; older ones are pruned. Neither holds bars.
 */
import { decodeChunk, encodeChunk, type EncodedRows } from "./chunkCodec";
import type { CandleEvent, PriceSide, VolumeSemantics } from "./events";
import type { FileFingerprint } from "./fingerprint";
import type { ProductType, VenueId } from "./instrument";
import type { LocalSeriesQuality } from "./localStore";
import type { UserRightsAttestation } from "./userSupplied";

export const RESEARCH_DB_NAME = "fortaflow-research";
export const RESEARCH_DB_VERSION = 1;
/** Version of the record shapes below (independent of the IndexedDB version number). */
export const RESEARCH_SCHEMA_VERSION = 1;
export const DEFAULT_CHUNK_ROWS = 5_000;
export const MAX_SESSIONS_PER_OWNER = 200;
export const MAX_RUNS_PER_OWNER = 200;
/** A streaming or staged import whose heartbeat is older than this is "interrupted". */
export const STALE_IMPORT_MS = 2 * 60_000;

export type DatasetStatus = "staging" | "complete";
export type SessionStatus =
  | "streaming"
  | "staged"
  | "committed"
  | "cancelled"
  | "failed"
  | "quota_exceeded"
  | "interrupted"
  | "discarded";

export interface ChunkSummary {
  seq: number;
  startMs: number;
  endMs: number;
  count: number;
}

export interface ValidationSummary {
  rows: number;
  rejectedCount: number;
  /** First rejected rows only (bounded); `rejectedCount` is the exact total. */
  rejectedSample: Array<{ line: number; reason: string }>;
  /** Exact count per reason (bounded number of distinct reasons). */
  reasonCounts: Record<string, number>;
  gapsTotal: number;
  /** True when more gaps exist than were enumerated (MAX_REPORTED_GAPS). */
  gapsCapped: boolean;
  expectedClosureSample: number[];
  genuineGapSample: number[];
}

export interface DatasetRecord {
  id: string;
  ownerUserId: string;
  status: DatasetStatus;
  schemaVersion: number;
  instrumentId: string;
  venue: VenueId;
  productType: ProductType;
  intervalMs: number;
  provider: string;
  dataset: "klines";
  channel: string;
  sourceKind: "user_supplied" | "synthetic" | "market_history" | "binance_vision";
  sourceName: string;
  fileName: string | null;
  /** Lower-case SHA-256 hex (same value whichever method computed it). */
  fileSha256: string | null;
  fingerprint: FileFingerprint | null;
  format: string | null;
  importedAt: string;
  createdAt: string;
  committedAt: string | null;
  entitlementId: string;
  attribution: string | null;
  attestation: UserRightsAttestation | null;
  priceSide: PriceSide;
  volumeSemantics: VolumeSemantics | null;
  quality: LocalSeriesQuality;
  validation: ValidationSummary | null;
  barCount: number;
  firstOpenMs: number | null;
  lastOpenMs: number | null;
  chunkIndex: ChunkSummary[];
  bytes: number | null;
  importSessionId: string | null;
  migratedFrom: { source: string; legacyId: string; migratedAt: string } | null;
}

export interface ImportSession {
  id: string;
  ownerUserId: string;
  datasetId: string;
  status: SessionStatus;
  fileName: string;
  bytesTotal: number;
  bytesRead: number;
  rowsRead: number;
  startedAt: string;
  heartbeatAt: string;
  endedAt: string | null;
  message: string | null;
}

interface StoredChunk {
  datasetId: string;
  seq: number;
  ownerUserId: string;
  startMs: number;
  endMs: number;
  count: number;
  rows: EncodedRows;
}

export interface StoredRun {
  runId: string;
  ownerUserId: string;
  datasetId: string;
  ranAt: string;
  summary: unknown;
}

export class ResearchStoreError extends Error {
  override name = "ResearchStoreError";
}

/** The browser refused a write because the origin's storage quota is exhausted. */
export class StorageQuotaError extends ResearchStoreError {
  override name = "StorageQuotaError";
}

export interface StorageEstimateLike {
  estimate(): Promise<{ usage?: number; quota?: number }>;
  persisted?(): Promise<boolean>;
}

export function isQuotaError(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name ?? "";
  return (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    (error as { code?: number } | null)?.code === 22
  );
}

function req<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new ResearchStoreError("IndexedDB request failed"));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new ResearchStoreError("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new ResearchStoreError("IndexedDB transaction aborted"));
  });
}

/** Upgrade steps, one per IndexedDB version. Never edit a shipped step; add the next one. */
const UPGRADES: Array<(db: IDBDatabase, tx: IDBTransaction) => void> = [
  // v0 → v1
  (db) => {
    const datasets = db.createObjectStore("datasets", { keyPath: "id" });
    datasets.createIndex("owner_status", ["ownerUserId", "status"]);
    datasets.createIndex("owner_instrument_interval", [
      "ownerUserId",
      "instrumentId",
      "intervalMs",
    ]);
    datasets.createIndex("owner_fingerprint", ["ownerUserId", "fileSha256"]);
    datasets.createIndex("owner_created", ["ownerUserId", "createdAt"]);
    datasets.createIndex("status", "status");
    datasets.createIndex("migrated_legacy", "migratedFrom.legacyId");
    const chunks = db.createObjectStore("chunks", { keyPath: ["datasetId", "seq"] });
    chunks.createIndex("dataset_start", ["datasetId", "startMs"]);
    const sessions = db.createObjectStore("sessions", { keyPath: "id" });
    sessions.createIndex("owner_started", ["ownerUserId", "startedAt"]);
    sessions.createIndex("status", "status");
    const runs = db.createObjectStore("runs", { keyPath: "runId" });
    runs.createIndex("owner_ran", ["ownerUserId", "ranAt"]);
    runs.createIndex("dataset", "datasetId");
    db.createObjectStore("meta", { keyPath: "key" });
  },
];

export interface ImportHandle {
  sessionId: string;
  datasetId: string;
  ownerUserId: string;
  nextSeq: number;
  chunkIndex: ChunkSummary[];
}

export interface RecoveryReport {
  interrupted: number;
  chunksDeleted: number;
}

const clone = <T>(value: T): T => structuredClone(value);

export class ResearchStore {
  private db: Promise<IDBDatabase> | null = null;
  /** Imports owned by this page; recovery never touches them. */
  private readonly live = new Set<string>();

  constructor(
    private readonly factory: IDBFactory = globalThis.indexedDB,
    private readonly name = RESEARCH_DB_NAME,
    private readonly storage: StorageEstimateLike | null = (globalThis.navigator?.storage ??
      null) as StorageEstimateLike | null,
  ) {
    if (!factory) throw new ResearchStoreError("IndexedDB is unavailable in this environment");
  }

  open(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    this.db = new Promise((resolve, reject) => {
      const request = this.factory.open(this.name, RESEARCH_DB_VERSION);
      request.onupgradeneeded = (event) => {
        const db = request.result;
        const tx = request.transaction as IDBTransaction;
        for (let v = event.oldVersion; v < RESEARCH_DB_VERSION; v += 1) UPGRADES[v]?.(db, tx);
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () =>
        reject(request.error ?? new ResearchStoreError("Unable to open IndexedDB"));
      request.onblocked = () =>
        reject(new ResearchStoreError("The research store upgrade is blocked by another open tab"));
    });
    return this.db;
  }

  close(): void {
    void this.db?.then((db) => db.close());
    this.db = null;
  }

  // ---------------------------------------------------------------- quota

  async estimate(): Promise<{ usage: number; quota: number; available: number } | null> {
    if (!this.storage?.estimate) return null;
    try {
      const { usage = 0, quota = 0 } = await this.storage.estimate();
      return { usage, quota, available: Math.max(0, quota - usage) };
    } catch {
      return null;
    }
  }

  async persisted(): Promise<boolean | null> {
    try {
      return this.storage?.persisted ? await this.storage.persisted() : null;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- datasets

  async listDatasets(ownerUserId: string): Promise<DatasetRecord[]> {
    const db = await this.open();
    const tx = db.transaction("datasets", "readonly");
    const finished = done(tx);
    const rows = await req(
      tx
        .objectStore("datasets")
        .index("owner_status")
        .getAll([ownerUserId, "complete"]) as IDBRequest<DatasetRecord[]>,
    );
    await finished;
    return rows
      .filter((r) => r.ownerUserId === ownerUserId && r.status === "complete")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Only complete datasets of this owner; staging rows are never returned. */
  async getDataset(id: string, ownerUserId: string): Promise<DatasetRecord | null> {
    const db = await this.open();
    const tx = db.transaction("datasets", "readonly");
    const finished = done(tx);
    const row = await req(
      tx.objectStore("datasets").get(id) as IDBRequest<DatasetRecord | undefined>,
    );
    await finished;
    return row && row.ownerUserId === ownerUserId && row.status === "complete" ? row : null;
  }

  async findDuplicate(
    ownerUserId: string,
    fileSha256: string,
    instrumentId: string,
    intervalMs: number,
    exceptId?: string,
  ): Promise<DatasetRecord | null> {
    const db = await this.open();
    const tx = db.transaction("datasets", "readonly");
    const finished = done(tx);
    const rows = await req(
      tx
        .objectStore("datasets")
        .index("owner_fingerprint")
        .getAll([ownerUserId, fileSha256.toLowerCase()]) as IDBRequest<DatasetRecord[]>,
    );
    await finished;
    return (
      rows.find(
        (r) =>
          r.status === "complete" &&
          r.id !== exceptId &&
          r.instrumentId === instrumentId &&
          r.intervalMs === intervalMs,
      ) ?? null
    );
  }

  /** Deletes a dataset of this owner: chunks in bounded batches, then the record. */
  async deleteDataset(id: string, ownerUserId: string): Promise<boolean> {
    const db = await this.open();
    const tx = db.transaction("datasets", "readonly");
    const finished = done(tx);
    const row = await req(
      tx.objectStore("datasets").get(id) as IDBRequest<DatasetRecord | undefined>,
    );
    await finished;
    if (!row || row.ownerUserId !== ownerUserId) return false;
    await this.deleteChunks(id);
    const tx2 = db.transaction(["datasets", "runs"], "readwrite");
    const finished2 = done(tx2);
    tx2.objectStore("datasets").delete(id);
    await finished2;
    return true;
  }

  async clearOwner(ownerUserId: string): Promise<number> {
    const rows = await this.listDatasets(ownerUserId);
    let n = 0;
    for (const r of rows) if (await this.deleteDataset(r.id, ownerUserId)) n += 1;
    return n;
  }

  /**
   * Remove everything this owner has here, unfinished imports, history and runs included.
   * Other people who use this browser keep theirs.
   */
  async purgeOwner(ownerUserId: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(["datasets", "sessions", "runs"], "readwrite");
    const finished = done(tx);
    const datasetIds: string[] = [];
    for (const name of ["datasets", "sessions", "runs"] as const) {
      const store = tx.objectStore(name);
      const rows = (await req(store.getAll())) as Record<string, string>[];
      for (const row of rows) {
        if (row["ownerUserId"] !== ownerUserId) continue;
        const key = row[store.keyPath as string]!;
        if (name === "datasets") datasetIds.push(key);
        store.delete(key);
      }
    }
    await finished;
    for (const id of datasetIds) await this.deleteChunks(id);
  }

  private async deleteChunks(datasetId: string, batch = 50): Promise<number> {
    const db = await this.open();
    let deleted = 0;
    for (;;) {
      const tx = db.transaction("chunks", "readwrite");
      const finished = done(tx);
      const store = tx.objectStore("chunks");
      const range = IDBKeyRange.bound([datasetId, -Infinity], [datasetId, Infinity]);
      const keys = await req(store.getAllKeys(range, batch));
      for (const key of keys) store.delete(key);
      await finished;
      deleted += keys.length;
      if (keys.length < batch) return deleted;
    }
  }

  // ---------------------------------------------------------------- import lifecycle

  /** Creates the import session and an invisible staging dataset in one transaction. */
  async beginImport(input: {
    sessionId: string;
    dataset: Omit<
      DatasetRecord,
      "status" | "schemaVersion" | "chunkIndex" | "barCount" | "committedAt" | "importSessionId"
    >;
    fileName: string;
    bytesTotal: number;
    now?: Date;
  }): Promise<ImportHandle> {
    const db = await this.open();
    const now = (input.now ?? new Date()).toISOString();
    const dataset: DatasetRecord = {
      ...clone(input.dataset),
      status: "staging",
      schemaVersion: RESEARCH_SCHEMA_VERSION,
      chunkIndex: [],
      barCount: 0,
      committedAt: null,
      importSessionId: input.sessionId,
    };
    const session: ImportSession = {
      id: input.sessionId,
      ownerUserId: dataset.ownerUserId,
      datasetId: dataset.id,
      status: "streaming",
      fileName: input.fileName,
      bytesTotal: input.bytesTotal,
      bytesRead: 0,
      rowsRead: 0,
      startedAt: now,
      heartbeatAt: now,
      endedAt: null,
      message: null,
    };
    const tx = db.transaction(["datasets", "sessions"], "readwrite");
    const finished = done(tx);
    tx.objectStore("datasets").add(dataset);
    tx.objectStore("sessions").add(session);
    await this.guardQuota(finished);
    this.live.add(session.id);
    return {
      sessionId: session.id,
      datasetId: dataset.id,
      ownerUserId: dataset.ownerUserId,
      nextSeq: 0,
      chunkIndex: [],
    };
  }

  /** Writes one chunk of staged bars in its own (bounded) transaction. */
  async appendChunk(
    handle: ImportHandle,
    events: readonly CandleEvent[],
    progress?: { bytesRead: number; rowsRead: number },
  ): Promise<void> {
    if (events.length === 0) return;
    let startMs = Infinity;
    let endMs = -Infinity;
    for (const e of events) {
      if (e.openTimeMs < startMs) startMs = e.openTimeMs;
      if (e.openTimeMs > endMs) endMs = e.openTimeMs;
    }
    const chunk: StoredChunk = {
      datasetId: handle.datasetId,
      seq: handle.nextSeq,
      ownerUserId: handle.ownerUserId,
      startMs,
      endMs,
      count: events.length,
      rows: encodeChunk(events),
    };
    const db = await this.open();
    const tx = db.transaction(["chunks", "sessions"], "readwrite");
    const finished = done(tx);
    tx.objectStore("chunks").add(chunk);
    const sessions = tx.objectStore("sessions");
    const session = await req(
      sessions.get(handle.sessionId) as IDBRequest<ImportSession | undefined>,
    );
    if (session) {
      session.heartbeatAt = new Date().toISOString();
      if (progress) {
        session.bytesRead = progress.bytesRead;
        session.rowsRead = progress.rowsRead;
      }
      sessions.put(session);
    }
    await this.guardQuota(finished);
    handle.chunkIndex.push({ seq: chunk.seq, startMs, endMs, count: chunk.count });
    handle.nextSeq += 1;
  }

  async heartbeat(handle: ImportHandle, status?: "staged"): Promise<void> {
    const db = await this.open();
    const tx = db.transaction("sessions", "readwrite");
    const finished = done(tx);
    const store = tx.objectStore("sessions");
    const session = await req(store.get(handle.sessionId) as IDBRequest<ImportSession | undefined>);
    if (session) {
      session.heartbeatAt = new Date().toISOString();
      if (status) session.status = status;
      store.put(session);
    }
    await finished;
  }

  /**
   * The single visibility switch: one small transaction makes the staged dataset complete
   * and marks the session committed. Refuses a duplicate of an existing complete dataset.
   */
  async commitImport(
    handle: ImportHandle,
    final: Pick<
      DatasetRecord,
      | "fileSha256"
      | "fingerprint"
      | "entitlementId"
      | "quality"
      | "validation"
      | "firstOpenMs"
      | "lastOpenMs"
    > &
      Partial<Pick<DatasetRecord, "bytes">>,
    now = new Date(),
  ): Promise<DatasetRecord> {
    const db = await this.open();
    const tx = db.transaction(["datasets", "sessions"], "readwrite");
    const finished = done(tx);
    const datasets = tx.objectStore("datasets");
    const row = await req(datasets.get(handle.datasetId) as IDBRequest<DatasetRecord | undefined>);
    if (!row || row.status !== "staging" || row.ownerUserId !== handle.ownerUserId) {
      tx.abort();
      await finished.catch(() => undefined);
      throw new ResearchStoreError(
        "The staged import no longer exists (it may have been recovered)",
      );
    }
    if (final.fileSha256) {
      const dupes = await req(
        datasets
          .index("owner_fingerprint")
          .getAll([handle.ownerUserId, final.fileSha256.toLowerCase()]) as IDBRequest<
          DatasetRecord[]
        >,
      );
      const dupe = dupes.find(
        (d) =>
          d.status === "complete" &&
          d.id !== row.id &&
          d.instrumentId === row.instrumentId &&
          d.intervalMs === row.intervalMs,
      );
      if (dupe) {
        tx.abort();
        await finished.catch(() => undefined);
        throw new ResearchStoreError(
          `This exact file is already saved as a dataset (imported ${dupe.importedAt}); nothing new was saved`,
        );
      }
    }
    const committed: DatasetRecord = {
      ...row,
      ...clone(final),
      fileSha256: final.fileSha256?.toLowerCase() ?? null,
      status: "complete",
      committedAt: now.toISOString(),
      chunkIndex: [...handle.chunkIndex],
      barCount: handle.chunkIndex.reduce((n, c) => n + c.count, 0),
    };
    datasets.put(committed);
    const sessions = tx.objectStore("sessions");
    const session = await req(
      sessions.get(handle.sessionId) as IDBRequest<ImportSession | undefined>,
    );
    if (session) {
      session.status = "committed";
      session.endedAt = now.toISOString();
      session.heartbeatAt = now.toISOString();
      sessions.put(session);
    }
    await this.guardQuota(finished);
    this.live.delete(handle.sessionId);
    await this.pruneSessions(handle.ownerUserId);
    return committed;
  }

  /** Removes all staged data of an import; the session row records why. Never throws on cleanup. */
  async abortImport(
    handle: Pick<ImportHandle, "sessionId" | "datasetId" | "ownerUserId">,
    status: Exclude<SessionStatus, "streaming" | "staged" | "committed">,
    message: string,
  ): Promise<void> {
    this.live.delete(handle.sessionId);
    const db = await this.open();
    await this.deleteChunks(handle.datasetId).catch(() => 0);
    const tx = db.transaction(["datasets", "sessions"], "readwrite");
    const finished = done(tx);
    const datasets = tx.objectStore("datasets");
    const row = await req(datasets.get(handle.datasetId) as IDBRequest<DatasetRecord | undefined>);
    // Only a staging row is ever removed here; a complete dataset is never touched.
    if (row && row.status === "staging") datasets.delete(handle.datasetId);
    const sessions = tx.objectStore("sessions");
    const session = await req(
      sessions.get(handle.sessionId) as IDBRequest<ImportSession | undefined>,
    );
    if (session && session.status !== "committed") {
      session.status = status;
      session.message = message.slice(0, 500);
      session.endedAt = new Date().toISOString();
      sessions.put(session);
    }
    await finished.catch(() => undefined);
  }

  /**
   * Finds imports left streaming/staged by a closed or crashed page (heartbeat older than
   * `staleMs`, not owned by this page), deletes their staging bars and marks them
   * `interrupted`. Complete datasets are never touched.
   */
  async recoverInterrupted(staleMs = STALE_IMPORT_MS, now = Date.now()): Promise<RecoveryReport> {
    const db = await this.open();
    const tx = db.transaction("sessions", "readonly");
    const finished = done(tx);
    const index = tx.objectStore("sessions").index("status");
    const open = [
      ...(await req(index.getAll("streaming") as IDBRequest<ImportSession[]>)),
      ...(await req(index.getAll("staged") as IDBRequest<ImportSession[]>)),
    ];
    await finished;
    let interrupted = 0;
    let chunksDeleted = 0;
    for (const s of open) {
      if (this.live.has(s.id)) continue;
      if (now - Date.parse(s.heartbeatAt) < staleMs) continue;
      chunksDeleted += await this.deleteChunks(s.datasetId);
      await this.abortImport(
        { sessionId: s.id, datasetId: s.datasetId, ownerUserId: s.ownerUserId },
        "interrupted",
        "The page closed or reloaded before the import finished; nothing was saved",
      );
      interrupted += 1;
    }
    // Orphan staging rows without a live session (defensive).
    const tx2 = db.transaction(["datasets", "sessions"], "readonly");
    const finished2 = done(tx2);
    const staging = await req(
      tx2.objectStore("datasets").index("status").getAll("staging") as IDBRequest<DatasetRecord[]>,
    );
    const sessionsById = new Map<string, ImportSession | undefined>();
    for (const d of staging)
      sessionsById.set(
        d.id,
        d.importSessionId
          ? await req(
              tx2.objectStore("sessions").get(d.importSessionId) as IDBRequest<
                ImportSession | undefined
              >,
            )
          : undefined,
      );
    await finished2;
    for (const d of staging) {
      const s = sessionsById.get(d.id);
      if (s && (s.status === "streaming" || s.status === "staged")) continue;
      chunksDeleted += await this.deleteChunks(d.id);
      const tx3 = db.transaction("datasets", "readwrite");
      const finished3 = done(tx3);
      tx3.objectStore("datasets").delete(d.id);
      await finished3;
    }
    return { interrupted, chunksDeleted };
  }

  async listSessions(ownerUserId: string, limit = 20): Promise<ImportSession[]> {
    const db = await this.open();
    const tx = db.transaction("sessions", "readonly");
    const finished = done(tx);
    const range = IDBKeyRange.bound([ownerUserId, ""], [ownerUserId, "￿"]);
    const rows = await req(
      tx.objectStore("sessions").index("owner_started").getAll(range) as IDBRequest<
        ImportSession[]
      >,
    );
    await finished;
    return rows.reverse().slice(0, limit);
  }

  private async pruneSessions(ownerUserId: string): Promise<void> {
    const rows = await this.listSessions(ownerUserId, Number.MAX_SAFE_INTEGER);
    const old = rows
      .slice(MAX_SESSIONS_PER_OWNER)
      .filter((s) => s.status !== "streaming" && s.status !== "staged");
    if (!old.length) return;
    const db = await this.open();
    const tx = db.transaction("sessions", "readwrite");
    const finished = done(tx);
    for (const s of old) tx.objectStore("sessions").delete(s.id);
    await finished;
  }

  private async guardQuota(finished: Promise<void>): Promise<void> {
    try {
      await finished;
    } catch (error) {
      if (isQuotaError(error))
        throw new StorageQuotaError(
          "Browser storage is full. Nothing from this import was kept, and no existing dataset was deleted.",
        );
      throw error;
    }
  }

  // ---------------------------------------------------------------- range reads

  /**
   * Yields the owner's bars in source order, one batch of chunks at a time. Only chunks
   * whose time span overlaps [fromMs, toMs] are read; rows outside it are filtered out.
   */
  async *readRange(
    id: string,
    ownerUserId: string,
    opts: { fromMs?: number; toMs?: number; batchChunks?: number } = {},
  ): AsyncGenerator<CandleEvent[]> {
    const dataset = await this.getDataset(id, ownerUserId);
    if (!dataset) throw new ResearchStoreError("Dataset was not found for this user");
    const from = opts.fromMs ?? -Infinity;
    const to = opts.toMs ?? Infinity;
    const wanted = dataset.chunkIndex
      .filter((c) => c.endMs >= from && c.startMs <= to)
      .map((c) => c.seq);
    const batch = Math.max(1, opts.batchChunks ?? 8);
    const db = await this.open();
    for (let i = 0; i < wanted.length; i += batch) {
      const seqs = wanted.slice(i, i + batch);
      const tx = db.transaction("chunks", "readonly");
      const finished = done(tx);
      const store = tx.objectStore("chunks");
      const chunks = await Promise.all(
        seqs.map((seq) => req(store.get([id, seq]) as IDBRequest<StoredChunk | undefined>)),
      );
      await finished;
      const out: CandleEvent[] = [];
      for (const chunk of chunks) {
        if (!chunk || chunk.ownerUserId !== ownerUserId) {
          throw new ResearchStoreError("Dataset bars are missing or belong to another user");
        }
        for (const e of decodeChunk(chunk.rows, dataset.entitlementId))
          if (e.openTimeMs >= from && e.openTimeMs <= to) out.push(e);
      }
      yield out;
    }
  }

  // ---------------------------------------------------------------- legacy migration support

  /** Writes a fully-formed complete dataset (migration). Chunks first, record last. */
  async putMigratedDataset(
    record: DatasetRecord,
    events: readonly CandleEvent[],
    chunkRows = DEFAULT_CHUNK_ROWS,
  ): Promise<void> {
    const db = await this.open();
    const chunkIndex: ChunkSummary[] = [];
    // Write as staging first so a crash mid-way leaves only an invisible orphan.
    const staging: DatasetRecord = {
      ...clone(record),
      status: "staging",
      chunkIndex: [],
      barCount: 0,
    };
    {
      const tx = db.transaction("datasets", "readwrite");
      const finished = done(tx);
      tx.objectStore("datasets").put(staging);
      await this.guardQuota(finished);
    }
    const handle: ImportHandle = {
      sessionId: `migration:${record.id}`,
      datasetId: record.id,
      ownerUserId: record.ownerUserId,
      nextSeq: 0,
      chunkIndex,
    };
    try {
      for (let i = 0; i < events.length; i += chunkRows) {
        await this.appendChunk(handle, events.slice(i, i + chunkRows));
      }
      const tx = db.transaction("datasets", "readwrite");
      const finished = done(tx);
      tx.objectStore("datasets").put({
        ...clone(record),
        status: "complete",
        chunkIndex,
        barCount: events.length,
      });
      await this.guardQuota(finished);
    } catch (error) {
      await this.deleteChunks(record.id).catch(() => 0);
      const tx = db.transaction("datasets", "readwrite");
      tx.objectStore("datasets").delete(record.id);
      await done(tx).catch(() => undefined);
      throw error;
    }
  }

  async findMigrated(legacyId: string): Promise<DatasetRecord | null> {
    const db = await this.open();
    const tx = db.transaction("datasets", "readonly");
    const finished = done(tx);
    const rows = await req(
      tx.objectStore("datasets").index("migrated_legacy").getAll(legacyId) as IDBRequest<
        DatasetRecord[]
      >,
    );
    await finished;
    return rows.find((r) => r.status === "complete") ?? null;
  }

  // ---------------------------------------------------------------- runs + meta

  async putRun(run: StoredRun): Promise<void> {
    const db = await this.open();
    const tx = db.transaction("runs", "readwrite");
    const finished = done(tx);
    tx.objectStore("runs").put(clone(run));
    await this.guardQuota(finished);
    const all = await this.listRuns(run.ownerUserId, Number.MAX_SAFE_INTEGER);
    const old = all.slice(MAX_RUNS_PER_OWNER);
    if (old.length) {
      const tx2 = db.transaction("runs", "readwrite");
      const finished2 = done(tx2);
      for (const r of old) tx2.objectStore("runs").delete(r.runId);
      await finished2;
    }
  }

  async listRuns(ownerUserId: string, limit = 50): Promise<StoredRun[]> {
    const db = await this.open();
    const tx = db.transaction("runs", "readonly");
    const finished = done(tx);
    const range = IDBKeyRange.bound([ownerUserId, ""], [ownerUserId, "￿"]);
    const rows = await req(
      tx.objectStore("runs").index("owner_ran").getAll(range) as IDBRequest<StoredRun[]>,
    );
    await finished;
    return rows
      .filter((r) => r.ownerUserId === ownerUserId)
      .reverse()
      .slice(0, limit);
  }

  async getMeta<T>(key: string): Promise<T | null> {
    const db = await this.open();
    const tx = db.transaction("meta", "readonly");
    const finished = done(tx);
    const row = await req(
      tx.objectStore("meta").get(key) as IDBRequest<{ key: string; value: T } | undefined>,
    );
    await finished;
    return row?.value ?? null;
  }

  async putMeta<T>(key: string, value: T): Promise<void> {
    const db = await this.open();
    const tx = db.transaction("meta", "readwrite");
    const finished = done(tx);
    tx.objectStore("meta").put({ key, value: clone(value) });
    await this.guardQuota(finished);
  }
}
