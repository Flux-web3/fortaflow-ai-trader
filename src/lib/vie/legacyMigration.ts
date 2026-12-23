/**
 * Migration from the v1 device-local store (IndexedDB `fortaflow-vie-local`, object store
 * `series`, one record per dataset with every bar inside it; run history in localStorage)
 * to the research store.
 *
 * Guarantees:
 *  - Idempotent: a dataset keeps its id; one already present (by id, or as the same file
 *    for the same instrument and interval) is not written again.
 *  - Interruption-safe: each dataset is written as an invisible staging row, then flipped
 *    complete; a crash leaves only an orphan that `recoverInterrupted` removes, and a re-run
 *    picks up where it stopped.
 *  - Verified: every migrated dataset is read back and compared bar by bar (canonical form)
 *    and field by field with the legacy record. A mismatch deletes the new copy and
 *    reports the record; it is never half-migrated.
 *  - Nothing is discarded: malformed or unrecognised legacy records are left untouched in
 *    the legacy store and listed in the report. Legacy copies are removed only by an
 *    explicit call (`removeVerifiedLegacyCopies`), and only after re-verifying each one.
 */
import { canonicalEvent } from "./chunkCodec";
import type { CandleEvent } from "./events";
import { FINGERPRINT_ALGORITHM, FINGERPRINT_VERSION } from "./fingerprint";
import { parseInstrumentId } from "./instrument";
import type { LocalSeriesRecord } from "./localStore";
import type { KeyValueStorage, PersonalRunSummary } from "./personalBacktest";
import { RESEARCH_SCHEMA_VERSION, type DatasetRecord, type ResearchStore } from "./researchStore";

export const LEGACY_DB_NAME = "fortaflow-vie-local";
export const LEGACY_SOURCE = "fortaflow-vie-local/series@v1";
export const LEGACY_RUNS_PREFIX = "fortaflow:personal-runs:v1:";
const META_KEY = "migration:legacy-v1";

export interface MigrationIssue {
  legacyId: string;
  reason: string;
}

export interface MigrationReport {
  status: "no_legacy_data" | "complete" | "partial";
  legacyRecords: number;
  migrated: string[];
  alreadyPresent: string[];
  /** Left untouched in the legacy store; never deleted by the migration. */
  quarantined: MigrationIssue[];
  runsMigrated: number;
  runsAlreadyPresent: number;
  finishedAt: string;
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** Opens the legacy DB only if it exists; never creates it. */
async function openLegacy(factory: IDBFactory, name: string): Promise<IDBDatabase | null> {
  // Prefer listing (Chromium, Firefox ≥126, Safari): a missing database is never opened.
  if (typeof factory.databases === "function") {
    try {
      const dbs = await factory.databases();
      if (!dbs.some((d) => d.name === name)) return null;
    } catch {
      // fall through to open-and-abort
    }
  }
  return new Promise((resolve, reject) => {
    let created = false;
    const r = factory.open(name);
    r.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) {
        created = true;
        r.transaction?.abort();
      }
    };
    r.onsuccess = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains("series")) {
        db.close();
        resolve(null);
      } else resolve(db);
    };
    r.onerror = () => (created ? resolve(null) : reject(r.error));
  });
}

export async function readLegacyRecords(
  factory: IDBFactory,
  name = LEGACY_DB_NAME,
): Promise<unknown[]> {
  const db = await openLegacy(factory, name);
  if (!db) return [];
  try {
    const tx = db.transaction("series", "readonly");
    return await request(tx.objectStore("series").getAll());
  } finally {
    db.close();
  }
}

/** Shape check of a legacy record. Returns a reason, or null if it can be migrated. */
export function legacyProblem(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return "record is not an object";
  const r = raw as Partial<LocalSeriesRecord>;
  if (typeof r.id !== "string" || !r.id.trim()) return "missing id";
  if (typeof r.ownerUserId !== "string" || !r.ownerUserId.trim()) return "missing owner";
  if (typeof r.instrumentId !== "string" || !parseInstrumentId(r.instrumentId))
    return "instrument identity is not canonical";
  if (!Number.isSafeInteger(r.intervalMs) || (r.intervalMs as number) <= 0)
    return "invalid interval";
  if (!Array.isArray(r.events) || r.events.length === 0) return "no bars";
  if (!r.quality || typeof r.quality !== "object") return "missing quality summary";
  if (typeof r.provider !== "string" || typeof r.channel !== "string") return "missing provenance";
  if (
    !["user_supplied", "synthetic", "market_history", "binance_vision"].includes(
      String(r.sourceKind),
    )
  )
    return `unrecognised source kind ${String(r.sourceKind)}`;
  if (r.fileSha256 != null && !/^[a-f0-9]{64}$/i.test(r.fileSha256))
    return "fingerprint is not SHA-256";
  if (r.sourceKind === "user_supplied" && (!r.attestation || !r.fileSha256))
    return "user-supplied record lacks its attestation or file fingerprint";
  for (const [i, e] of (r.events as CandleEvent[]).entries()) {
    if (!e || typeof e !== "object" || e.kind !== "candle") return `bar ${i} is not a candle`;
    if (e.instrumentId !== r.instrumentId || e.intervalMs !== r.intervalMs)
      return `bar ${i} belongs to another series`;
    if (!Number.isSafeInteger(e.openTimeMs)) return `bar ${i} has an invalid open time`;
    if (!e.provenance || typeof e.provenance !== "object") return `bar ${i} has no provenance`;
  }
  return null;
}

export function datasetFromLegacy(r: LocalSeriesRecord, migratedAt: string): DatasetRecord {
  const opens = r.events.map((e) => e.openTimeMs);
  const sha = r.fileSha256?.toLowerCase() ?? null;
  return {
    id: r.id,
    ownerUserId: r.ownerUserId,
    status: "complete",
    schemaVersion: RESEARCH_SCHEMA_VERSION,
    instrumentId: r.instrumentId,
    venue: r.venue,
    productType: r.productType,
    intervalMs: r.intervalMs,
    provider: r.provider,
    dataset: r.dataset,
    channel: r.channel,
    sourceKind: r.sourceKind,
    sourceName: r.sourceName,
    fileName: r.fileName,
    fileSha256: sha,
    fingerprint: sha
      ? {
          algorithm: FINGERPRINT_ALGORITHM,
          version: FINGERPRINT_VERSION,
          method: "webcrypto-whole-file",
          hex: sha,
          bytes: null,
        }
      : null,
    format: r.format,
    importedAt: r.importedAt,
    createdAt: r.importedAt,
    committedAt: migratedAt,
    entitlementId: r.entitlementId,
    attribution: r.attribution,
    attestation: r.attestation,
    // Records saved before FX support had no price side; they were exchange trade bars.
    priceSide: r.priceSide ?? "trade",
    volumeSemantics: r.events[0]?.volumeSemantics ?? null,
    quality: { ...r.quality },
    validation: null,
    barCount: r.events.length,
    firstOpenMs: Math.min(...opens),
    lastOpenMs: Math.max(...opens),
    chunkIndex: [],
    bytes: null,
    importSessionId: null,
    migratedFrom: { source: LEGACY_SOURCE, legacyId: r.id, migratedAt },
  };
}

/** Bar-by-bar and field-by-field comparison of a migrated dataset with its legacy record. */
export async function verifyMigrated(
  store: ResearchStore,
  legacy: LocalSeriesRecord,
): Promise<string | null> {
  const ds = await store.getDataset(legacy.id, legacy.ownerUserId);
  if (!ds) return "migrated dataset not found";
  const fields = [
    "instrumentId",
    "venue",
    "productType",
    "intervalMs",
    "provider",
    "channel",
    "sourceKind",
    "sourceName",
    "fileName",
    "format",
    "importedAt",
    "entitlementId",
    "attribution",
  ] as const;
  for (const f of fields) if (ds[f] !== legacy[f]) return `field ${f} differs`;
  if ((ds.fileSha256 ?? null) !== (legacy.fileSha256?.toLowerCase() ?? null))
    return "fingerprint differs";
  if (ds.priceSide !== (legacy.priceSide ?? "trade")) return "price side differs";
  if (JSON.stringify(ds.attestation) !== JSON.stringify(legacy.attestation))
    return "attestation differs";
  if (JSON.stringify(ds.quality) !== JSON.stringify(legacy.quality)) return "quality differs";
  let i = 0;
  for await (const batch of store.readRange(legacy.id, legacy.ownerUserId)) {
    for (const e of batch) {
      const original = legacy.events[i];
      if (!original || canonicalEvent(e) !== canonicalEvent(original)) return `bar ${i} differs`;
      i += 1;
    }
  }
  return i === legacy.events.length ? null : `bar count differs (${i} vs ${legacy.events.length})`;
}

function legacyRunKeys(
  storage: KeyValueStorage & { length?: number; key?(i: number): string | null },
) {
  const keys: string[] = [];
  if (typeof storage.length === "number" && storage.key) {
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k?.startsWith(LEGACY_RUNS_PREFIX)) keys.push(k);
    }
  }
  return keys;
}

export async function migrateLegacyStore(opts: {
  store: ResearchStore;
  legacyFactory: IDBFactory;
  legacyName?: string;
  runStorage?: (KeyValueStorage & { length?: number; key?(i: number): string | null }) | null;
  now?: () => Date;
}): Promise<MigrationReport> {
  const now = opts.now ?? (() => new Date());
  const store = opts.store;
  // Normal staleness window: an import still running in another tab must not be killed.
  await store.recoverInterrupted();
  const raws = await readLegacyRecords(opts.legacyFactory, opts.legacyName ?? LEGACY_DB_NAME);
  const report: MigrationReport = {
    status: "no_legacy_data",
    legacyRecords: raws.length,
    migrated: [],
    alreadyPresent: [],
    quarantined: [],
    runsMigrated: 0,
    runsAlreadyPresent: 0,
    finishedAt: "",
  };

  for (const raw of raws) {
    const problem = legacyProblem(raw);
    const legacyId = (raw as { id?: unknown })?.id;
    if (problem) {
      report.quarantined.push({
        legacyId: typeof legacyId === "string" ? legacyId : "(no id)",
        reason: problem,
      });
      continue;
    }
    const r = raw as LocalSeriesRecord;
    const existing = await store.getDataset(r.id, r.ownerUserId);
    if (existing) {
      // Verified bar by bar when it was migrated (and again before any legacy copy is
      // removed); not re-read on every page load.
      report.alreadyPresent.push(r.id);
      continue;
    }
    if (r.fileSha256) {
      const dupe = await store.findDuplicate(
        r.ownerUserId,
        r.fileSha256,
        r.instrumentId,
        r.intervalMs,
      );
      if (dupe) {
        report.alreadyPresent.push(r.id);
        continue;
      }
    }
    try {
      await store.putMigratedDataset(datasetFromLegacy(r, now().toISOString()), r.events);
      const mismatch = await verifyMigrated(store, r);
      if (mismatch) {
        await store.deleteDataset(r.id, r.ownerUserId);
        report.quarantined.push({ legacyId: r.id, reason: `verification failed: ${mismatch}` });
      } else {
        report.migrated.push(r.id);
      }
    } catch (error) {
      report.quarantined.push({
        legacyId: r.id,
        reason: `could not be written: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  // Run history: summaries only (no bars). runId is the key, so re-runs are no-ops.
  if (opts.runStorage) {
    for (const key of legacyRunKeys(opts.runStorage)) {
      const owner = key.slice(LEGACY_RUNS_PREFIX.length);
      let runs: PersonalRunSummary[] = [];
      try {
        const parsed = JSON.parse(opts.runStorage.getItem(key) ?? "[]") as unknown;
        runs = Array.isArray(parsed) ? (parsed as PersonalRunSummary[]) : [];
      } catch {
        report.quarantined.push({ legacyId: key, reason: "run history is not valid JSON" });
        continue;
      }
      const present = new Set(
        (await store.listRuns(owner, Number.MAX_SAFE_INTEGER)).map((x) => x.runId),
      );
      for (const run of runs) {
        const p = run?.provenance;
        if (!p?.runId || p.ownerUserId !== owner) {
          report.quarantined.push({
            legacyId: `${key}#${String(p?.runId)}`,
            reason: "run summary is malformed or not this owner's",
          });
          continue;
        }
        if (present.has(p.runId)) {
          report.runsAlreadyPresent += 1;
          continue;
        }
        await store.putRun({
          runId: p.runId,
          ownerUserId: owner,
          datasetId: p.datasetId,
          ranAt: p.ranAt,
          summary: run,
        });
        report.runsMigrated += 1;
      }
    }
  }

  report.finishedAt = now().toISOString();
  const anything = raws.length > 0 || report.runsMigrated + report.runsAlreadyPresent > 0;
  report.status = !anything ? "no_legacy_data" : report.quarantined.length ? "partial" : "complete";
  await store.putMeta(META_KEY, report);
  return report;
}

export async function lastMigrationReport(store: ResearchStore): Promise<MigrationReport | null> {
  return store.getMeta<MigrationReport>(META_KEY);
}

/**
 * Explicit, user-initiated: deletes legacy records whose migrated copy re-verifies now.
 * Quarantined/unverified records are always kept.
 */
export async function removeVerifiedLegacyCopies(opts: {
  store: ResearchStore;
  legacyFactory: IDBFactory;
  legacyName?: string;
  ownerUserId: string;
}): Promise<{ removed: string[]; kept: MigrationIssue[] }> {
  const raws = await readLegacyRecords(opts.legacyFactory, opts.legacyName ?? LEGACY_DB_NAME);
  const removed: string[] = [];
  const kept: MigrationIssue[] = [];
  const toDelete: string[] = [];
  for (const raw of raws) {
    if (legacyProblem(raw)) continue;
    const r = raw as LocalSeriesRecord;
    if (r.ownerUserId !== opts.ownerUserId) continue;
    const mismatch = await verifyMigrated(opts.store, r);
    if (mismatch) kept.push({ legacyId: r.id, reason: mismatch });
    else toDelete.push(r.id);
  }
  if (toDelete.length) {
    const db = await openLegacy(opts.legacyFactory, opts.legacyName ?? LEGACY_DB_NAME);
    if (db) {
      const tx = db.transaction("series", "readwrite");
      for (const id of toDelete) tx.objectStore("series").delete(id);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      removed.push(...toDelete);
    }
  }
  return { removed, kept };
}

/** Account deletion: remove every v1 copy and stored run of this owner, verified or not. */
export async function removeLegacyOwnerData(
  factory: IDBFactory,
  ownerUserId: string,
  storage: Pick<Storage, "removeItem"> = globalThis.localStorage,
  name = LEGACY_DB_NAME,
): Promise<void> {
  storage.removeItem(`${LEGACY_RUNS_PREFIX}${ownerUserId}`);
  const db = await openLegacy(factory, name);
  if (!db) return;
  try {
    const store = db.transaction("series", "readwrite").objectStore("series");
    const finished = new Promise<void>((resolve, reject) => {
      store.transaction.oncomplete = () => resolve();
      store.transaction.onerror = () => reject(store.transaction.error);
    });
    const rows = (await request(store.getAll())) as Partial<LocalSeriesRecord>[];
    for (const row of rows) {
      if (row?.ownerUserId === ownerUserId && row.id) store.delete(row.id);
    }
    await finished;
  } finally {
    db.close();
  }
}
