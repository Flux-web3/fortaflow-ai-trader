/**
 * Local-only VIE series storage (FFB-131).
 *
 * Raw canonical events remain in browser IndexedDB, never Supabase. The store itself is a
 * persistence adapter; the helper functions below enforce the current user's entitlement
 * before storing, displaying or replaying a series. Client-side checks are a compliance
 * boundary, not a tamper-proof security boundary.
 */
import type { CandleEvent, PriceSide } from "./events";
import { EntitlementDenied, EntitlementRegistry, type Decision } from "./entitlements";
import { parseInstrumentId, type ProductType, type VenueId } from "./instrument";
import { defaultRegistry } from "./registry";
import { MAX_LOCAL_ROWS, type LocalImportResult } from "./localImport";
import { userSuppliedEntitlement, type UserRightsAttestation } from "./userSupplied";

export interface LocalSeriesQuality {
  accepted: number;
  rejected: number;
  duplicates: number;
  outOfOrder: number;
  gaps: number;
  /** FX only: missing bars inside the weekly closure (expected). Absent on older records. */
  expectedClosureGaps?: number;
  /** Missing bars while the market was open: genuine data gaps. */
  genuineGaps?: number;
  notFinal: number;
  flagged: number;
}

export interface LocalSeriesRecord {
  id: string;
  ownerUserId: string;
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
  fileSha256: string | null;
  format: string | null;
  importedAt: string;
  entitlementId: string;
  attribution: string | null;
  attestation: UserRightsAttestation | null;
  /** Which price the bars describe. Absent on records saved before FX support (= "trade"). */
  priceSide?: PriceSide;
  quality: LocalSeriesQuality;
  events: CandleEvent[];
}

export class LocalStoreError extends Error {
  override name = "LocalStoreError";
}

function validateRecord(record: LocalSeriesRecord): void {
  if (!record.id.trim() || !record.ownerUserId.trim() || !record.instrumentId.trim()) {
    throw new LocalStoreError("Series ID, owner ID and instrument ID are required");
  }
  if (!Number.isSafeInteger(record.intervalMs) || record.intervalMs <= 0) {
    throw new LocalStoreError("Series interval must be a positive integer");
  }
  if (record.events.length > MAX_LOCAL_ROWS) {
    throw new LocalStoreError(`Local series exceeds the ${MAX_LOCAL_ROWS}-event limit`);
  }
  const expectedProvider = {
    user_supplied: "user_supplied",
    synthetic: "synthetic",
    market_history: "market_history",
    binance_vision: "binance_vision",
  }[record.sourceKind];
  if (record.provider !== expectedProvider) {
    throw new LocalStoreError("Series provider does not match its declared source kind");
  }
  if (record.fileSha256 !== null && !/^[a-f0-9]{64}$/i.test(record.fileSha256)) {
    throw new LocalStoreError("Series file fingerprint is not a SHA-256 hex digest");
  }
  if (record.sourceKind === "user_supplied" && (!record.attestation || !record.fileSha256)) {
    throw new LocalStoreError("User-supplied series requires its attestation and exact file hash");
  }
  if (record.sourceKind === "user_supplied" && record.attestation?.userId !== record.ownerUserId) {
    throw new LocalStoreError(
      "User-supplied series attestation must match its local owner namespace",
    );
  }
}

export interface LocalSeriesStore {
  put(record: LocalSeriesRecord): Promise<void>;
  get(id: string, ownerUserId: string): Promise<LocalSeriesRecord | null>;
  list(ownerUserId: string): Promise<LocalSeriesRecord[]>;
  delete(id: string, ownerUserId: string): Promise<boolean>;
  clearUser(ownerUserId: string): Promise<number>;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class MemoryLocalSeriesStore implements LocalSeriesStore {
  private readonly records = new Map<string, LocalSeriesRecord>();

  async put(record: LocalSeriesRecord): Promise<void> {
    validateRecord(record);
    this.records.set(record.id, clone(record));
  }

  async get(id: string, ownerUserId: string): Promise<LocalSeriesRecord | null> {
    const record = this.records.get(id);
    return record?.ownerUserId === ownerUserId ? clone(record) : null;
  }

  async list(ownerUserId: string): Promise<LocalSeriesRecord[]> {
    return [...this.records.values()]
      .filter((record) => record.ownerUserId === ownerUserId)
      .sort((a, b) => b.importedAt.localeCompare(a.importedAt))
      .map(clone);
  }

  async delete(id: string, ownerUserId: string): Promise<boolean> {
    const record = this.records.get(id);
    if (!record || record.ownerUserId !== ownerUserId) return false;
    return this.records.delete(id);
  }

  async clearUser(ownerUserId: string): Promise<number> {
    let deleted = 0;
    for (const [id, record] of this.records) {
      if (record.ownerUserId === ownerUserId) {
        this.records.delete(id);
        deleted += 1;
      }
    }
    return deleted;
  }
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new LocalStoreError("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new LocalStoreError("IndexedDB transaction failed"));
    transaction.onabort = () =>
      reject(transaction.error ?? new LocalStoreError("IndexedDB transaction aborted"));
  });
}

export class IndexedDbLocalSeriesStore implements LocalSeriesStore {
  private readonly factory: IDBFactory;
  private readonly dbName: string;
  private database: Promise<IDBDatabase> | null = null;

  constructor(dbName = "fortaflow-vie-local", factory?: IDBFactory) {
    const resolvedFactory = factory ?? (typeof indexedDB === "undefined" ? undefined : indexedDB);
    if (!resolvedFactory) throw new LocalStoreError("IndexedDB is unavailable in this environment");
    this.factory = resolvedFactory;
    this.dbName = dbName;
  }

  private open(): Promise<IDBDatabase> {
    if (this.database) return this.database;
    this.database = new Promise((resolve, reject) => {
      const request = this.factory.open(this.dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("series")) {
          const store = db.createObjectStore("series", { keyPath: "id" });
          store.createIndex("ownerUserId", "ownerUserId", { unique: false });
          store.createIndex("ownerImportedAt", ["ownerUserId", "importedAt"], { unique: false });
        }
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () =>
        reject(request.error ?? new LocalStoreError("Unable to open IndexedDB"));
      request.onblocked = () =>
        reject(new LocalStoreError("IndexedDB upgrade is blocked by another tab"));
    });
    return this.database;
  }

  async put(record: LocalSeriesRecord): Promise<void> {
    validateRecord(record);
    const db = await this.open();
    const tx = db.transaction("series", "readwrite");
    const done = transactionDone(tx);
    tx.objectStore("series").put(clone(record));
    await done;
  }

  async get(id: string, ownerUserId: string): Promise<LocalSeriesRecord | null> {
    const db = await this.open();
    const tx = db.transaction("series", "readonly");
    const done = transactionDone(tx);
    const record = await requestValue(
      tx.objectStore("series").get(id) as IDBRequest<LocalSeriesRecord | undefined>,
    );
    await done;
    return record?.ownerUserId === ownerUserId ? clone(record) : null;
  }

  async list(ownerUserId: string): Promise<LocalSeriesRecord[]> {
    const db = await this.open();
    const tx = db.transaction("series", "readonly");
    const done = transactionDone(tx);
    const records = await requestValue(
      tx.objectStore("series").index("ownerUserId").getAll(ownerUserId) as IDBRequest<
        LocalSeriesRecord[]
      >,
    );
    await done;
    return records
      .filter((record) => record.ownerUserId === ownerUserId)
      .sort((a, b) => b.importedAt.localeCompare(a.importedAt))
      .map(clone);
  }

  async delete(id: string, ownerUserId: string): Promise<boolean> {
    const db = await this.open();
    const tx = db.transaction("series", "readwrite");
    const done = transactionDone(tx);
    const store = tx.objectStore("series");
    const record = await requestValue(store.get(id) as IDBRequest<LocalSeriesRecord | undefined>);
    if (record?.ownerUserId === ownerUserId) store.delete(id);
    await done;
    return record?.ownerUserId === ownerUserId;
  }

  async clearUser(ownerUserId: string): Promise<number> {
    const db = await this.open();
    const tx = db.transaction("series", "readwrite");
    const done = transactionDone(tx);
    const index = tx.objectStore("series").index("ownerUserId");
    let deleted = 0;
    await new Promise<void>((resolve, reject) => {
      const request = index.openCursor(ownerUserId);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve();
          return;
        }
        cursor.delete();
        deleted += 1;
        cursor.continue();
      };
      request.onerror = () =>
        reject(request.error ?? new LocalStoreError("Unable to clear user data"));
    });
    await done;
    return deleted;
  }
}

/** The fields that determine a record's entitlements (legacy and research-store records alike). */
export type EntitlementSubject = Pick<
  LocalSeriesRecord,
  | "ownerUserId"
  | "sourceKind"
  | "attestation"
  | "fileSha256"
  | "provider"
  | "dataset"
  | "venue"
  | "productType"
  | "channel"
>;

export function registryForRecord(record: EntitlementSubject): EntitlementRegistry {
  const base = defaultRegistry({ ownerUserId: record.ownerUserId });
  if (record.sourceKind !== "user_supplied") return base;
  if (!record.attestation || !record.fileSha256) {
    throw new LocalStoreError(
      "User-supplied series is missing its rights attestation or file hash",
    );
  }
  return new EntitlementRegistry([
    ...base.entitlements,
    userSuppliedEntitlement({ attestation: record.attestation, fileSha256: record.fileSha256 }),
  ]);
}

export function decisionFor(
  record: EntitlementSubject,
  operation: "store" | "backtest" | "display_personal",
  at: Date,
): Decision {
  const registry = registryForRecord(record);
  return registry.authorise({
    provider: record.provider,
    dataset: record.dataset,
    operation,
    profile: "personal",
    environment: "local",
    venue: record.venue,
    productType: record.productType,
    channel: record.channel,
    userId: record.ownerUserId,
    at,
  });
}

export function localRecordFromImport(
  result: LocalImportResult,
  ownerUserId: string,
  id: string,
): LocalSeriesRecord {
  if (result.attestation.userId !== ownerUserId) {
    throw new LocalStoreError("Import attestation does not belong to the current user");
  }
  const instrument = parseInstrumentId(result.instrumentId);
  if (!instrument) throw new LocalStoreError("Imported instrument identity is not canonical");
  return {
    id,
    ownerUserId,
    instrumentId: result.instrumentId,
    venue: instrument.venue,
    productType: instrument.productType,
    intervalMs: result.intervalMs,
    provider: "user_supplied",
    dataset: "klines",
    channel:
      result.format === "ohlcv_csv_v1" ? "user-supplied:ohlcv:v1" : "user-supplied:vie-json:v1",
    sourceKind: "user_supplied",
    sourceName: result.sourceName,
    fileName: result.fileName,
    fileSha256: result.fileSha256,
    format: result.format,
    importedAt: result.importedAt,
    entitlementId: result.entitlementId,
    attribution: null,
    attestation: clone(result.attestation),
    priceSide: result.priceSide,
    quality: {
      accepted: result.bridge.candles.length,
      rejected: result.rejected.length,
      duplicates: result.quality.duplicates,
      outOfOrder: result.quality.outOfOrder,
      gaps: result.quality.gaps.length,
      expectedClosureGaps: result.gapClassification.expectedClosure.length,
      genuineGaps: result.gapClassification.genuine.length,
      notFinal: result.bridge.excluded.notFinal,
      flagged: result.bridge.excluded.flagged,
    },
    events: clone(result.events),
  };
}

/** Entitlement is checked before the IndexedDB write. P1 Vision currently has no store grant. */
export async function saveLocalSeries(
  record: LocalSeriesRecord,
  store: LocalSeriesStore,
  at = new Date(),
): Promise<Decision> {
  const decision = decisionFor(record, "store", at);
  if (!decision.allowed) throw new EntitlementDenied(decision);
  // The same exact file for the same instrument and interval is one dataset, not two.
  if (record.fileSha256) {
    const existing = (await store.list(record.ownerUserId)).find(
      (r) =>
        r.id !== record.id &&
        r.fileSha256 === record.fileSha256 &&
        r.instrumentId === record.instrumentId &&
        r.intervalMs === record.intervalMs,
    );
    if (existing) {
      throw new LocalStoreError(
        `This exact file is already saved as a dataset (imported ${existing.importedAt}); nothing new was saved`,
      );
    }
  }
  await store.put(record);
  return decision;
}

export async function loadLocalSeriesForBacktest(
  id: string,
  ownerUserId: string,
  store: LocalSeriesStore,
  at = new Date(),
): Promise<{ record: LocalSeriesRecord; decision: Decision }> {
  const record = await store.get(id, ownerUserId);
  if (!record) throw new LocalStoreError("Local series was not found for this user");
  const decision = decisionFor(record, "backtest", at);
  if (!decision.allowed) throw new EntitlementDenied(decision);
  return { record, decision };
}

export async function listLocalSeriesForDisplay(
  ownerUserId: string,
  store: LocalSeriesStore,
  at = new Date(),
): Promise<LocalSeriesRecord[]> {
  const records = await store.list(ownerUserId);
  return records.filter((record) => decisionFor(record, "display_personal", at).allowed);
}

export async function deleteLocalSeries(
  id: string,
  ownerUserId: string,
  store: LocalSeriesStore,
): Promise<boolean> {
  return store.delete(id, ownerUserId);
}

export async function clearLocalSeriesForUser(
  ownerUserId: string,
  store: LocalSeriesStore,
): Promise<number> {
  return store.clearUser(ownerUserId);
}
