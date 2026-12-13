/**
 * Streaming import into the research store (FFB-131, research-workspace milestone).
 *
 * file bytes ──► incremental SHA-256 ─┐
 *            └─► incremental UTF-8 ──► CSV tokenizer ──► row validation ──► series checks
 *                                                                          │
 *                         staging dataset (invisible) ◄── bounded chunk writes
 *                                   │
 *                user reviews report ├── commit()  → one small transaction → visible
 *                                   └── discard() → staged bars deleted
 *
 * Every rule of the in-memory importer is kept (it shares the tokenizer, header plan, row
 * validation and price-side/volume rules). What changes is memory: the file is read in
 * slices and never held whole, bars go to IndexedDB in chunks, and per-row state is only
 * the open-time index used for duplicate/order/gap checks (8 bytes per bar).
 *
 * Progress never reaches 100% before the commit transaction has completed. Cancelling,
 * a validation failure, a quota error or a closed page leaves no visible dataset.
 */
import { STAGED_ENTITLEMENT } from "./chunkCodec";
import { CsvStreamParser, CsvSyntaxError, Utf8StreamDecoder } from "./csvStream";
import { EntitlementDenied, EntitlementRegistry } from "./entitlements";
import type { CandleEvent } from "./events";
import { IncrementalSha256, type FileFingerprint } from "./fingerprint";
import { classifyGaps } from "./fx";
import {
  CHANNEL,
  csvRowToEvent,
  LocalImportError,
  MAX_LOCAL_FILE_BYTES,
  parseJsonEvents,
  planCsvColumns,
  resolvePriceSide,
  safeFileName,
  validateInstrument,
  type CsvColumnPlan,
  type LocalImportInput,
} from "./localImport";
import { isUsable } from "./quality";
import { defaultRegistry } from "./registry";
import {
  DEFAULT_CHUNK_ROWS,
  isQuotaError,
  ResearchStoreError,
  StorageQuotaError,
  type DatasetRecord,
  type ImportHandle,
  type ResearchStore,
  type SessionStatus,
} from "./researchStore";
import { SeriesTracker } from "./seriesTracker";
import { userSuppliedEntitlement, type UserRightsAttestation } from "./userSupplied";

/**
 * Limits are explicit and configurable; there is no unlimited mode. Defaults are set from
 * the measured benchmarks in docs/vie/research-store.md (Chromium, real IndexedDB).
 */
export interface StreamLimits {
  maxFileBytes: number;
  maxRows: number;
  /** JSON is parsed whole (it is not streamed), so it keeps the in-memory limit. */
  maxJsonBytes: number;
  maxRecordChars: number;
  chunkRows: number;
  sliceBytes: number;
  rejectedSample: number;
  maxReasons: number;
  /** Projected stored bytes per input byte, used by the quota preflight. */
  expansionFactor: number;
  /** Headroom the preflight keeps free for the browser and other data. */
  safetyMarginBytes: number;
}

export const DEFAULT_STREAM_LIMITS: Readonly<StreamLimits> = Object.freeze({
  maxFileBytes: 200 * 1024 * 1024,
  maxRows: 2_000_000,
  maxJsonBytes: MAX_LOCAL_FILE_BYTES,
  maxRecordChars: 64 * 1024,
  chunkRows: DEFAULT_CHUNK_ROWS,
  sliceBytes: 1024 * 1024,
  rejectedSample: 100,
  maxReasons: 50,
  expansionFactor: 3,
  safetyMarginBytes: 16 * 1024 * 1024,
});

export interface ByteSource {
  size: number;
  read(sliceBytes: number): AsyncIterable<Uint8Array>;
}

/** Reads a File/Blob in slices; the whole file is never materialised. */
export function blobByteSource(blob: Blob): ByteSource {
  return {
    size: blob.size,
    async *read(sliceBytes: number) {
      for (let offset = 0; offset < blob.size; offset += sliceBytes) {
        yield new Uint8Array(await blob.slice(offset, offset + sliceBytes).arrayBuffer());
      }
    },
  };
}

/** For tests and small in-memory inputs. */
export function bytesByteSource(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.byteLength,
    async *read(sliceBytes: number) {
      for (let offset = 0; offset < bytes.byteLength; offset += sliceBytes) {
        yield bytes.subarray(offset, offset + sliceBytes);
      }
    },
  };
}

export type ImportPhase = "preflight" | "reading" | "staged" | "committing" | "complete";

export interface ImportProgress {
  phase: ImportPhase;
  bytesRead: number;
  bytesTotal: number;
  rows: number;
  rejected: number;
  /** 0–100; capped at 95 until the commit transaction completes. */
  percent: number;
}

export interface StreamImportInput extends Omit<LocalImportInput, "bytes" | "onProgress"> {
  source: ByteSource;
  store: ResearchStore;
  datasetId: string;
  sessionId: string;
  limits?: Partial<StreamLimits>;
  onProgress?: (progress: ImportProgress) => void;
  /** Override for tests; defaults to setTimeout(0) between slices. */
  yieldToUi?: () => Promise<void>;
}

export interface ImportSummary {
  datasetId: string;
  fileName: string;
  fileSha256: string;
  fingerprint: FileFingerprint;
  instrumentId: string;
  intervalMs: number;
  format: LocalImportInput["format"];
  priceSide: NonNullable<DatasetRecord["priceSide"]>;
  rows: number;
  /** Usable, final bars — what a backtest can use. */
  accepted: number;
  stored: number;
  rejectedCount: number;
  rejectedSample: Array<{ line: number; reason: string }>;
  reasonCounts: Record<string, number>;
  duplicates: number;
  outOfOrder: number;
  gaps: number;
  gapsCapped: boolean;
  genuineGaps: number;
  expectedClosureGaps: number;
  notFinal: number;
  flagged: number;
  volumeIsTraded: boolean;
  canBacktest: boolean;
  storageAllowed: boolean;
  entitlementId: string;
  firstOpenMs: number | null;
  lastOpenMs: number | null;
  bytes: number;
}

export interface StagedImport {
  summary: ImportSummary;
  /** Makes the dataset visible (one transaction). Progress reaches 100% only after this. */
  commit(): Promise<DatasetRecord>;
  /** Deletes the staged bars; nothing becomes visible. */
  discard(): Promise<void>;
}

/** The in-memory importer's input shape, for the shared validators (no bytes, no progress). */
function importInputView(input: StreamImportInput): LocalImportInput {
  const {
    source: _s,
    store: _st,
    datasetId: _d,
    sessionId: _se,
    limits: _l,
    onProgress: _p,
    yieldToUi: _y,
    ...rest
  } = input;
  return { ...rest, bytes: new ArrayBuffer(0) };
}

const PROVISIONAL_SHA = "0".repeat(64);
const HEARTBEAT_MS = 30_000;

function statusFor(
  error: unknown,
  signal?: AbortSignal,
): Exclude<SessionStatus, "streaming" | "staged" | "committed"> {
  if (signal?.aborted) return "cancelled";
  if (error instanceof StorageQuotaError || isQuotaError(error)) return "quota_exceeded";
  return "failed";
}

function authoriseAll(
  registry: EntitlementRegistry,
  base: Parameters<EntitlementRegistry["authorise"]>[0],
) {
  const out = {} as Record<
    "ingest" | "process" | "store",
    ReturnType<EntitlementRegistry["authorise"]>
  >;
  for (const operation of ["ingest", "process", "store"] as const) {
    const decision = registry.authorise({ ...base, operation });
    if (!decision.allowed) throw new EntitlementDenied(decision);
    out[operation] = decision;
  }
  return out;
}

export async function stageStreamingImport(input: StreamImportInput): Promise<StagedImport> {
  const limits: StreamLimits = { ...DEFAULT_STREAM_LIMITS, ...input.limits };
  const yieldToUi = input.yieldToUi ?? (() => new Promise<void>((r) => setTimeout(r, 0)));
  const total = input.source.size;
  const report = (p: Omit<ImportProgress, "bytesTotal">) =>
    input.onProgress?.({ ...p, bytesTotal: total, percent: Math.min(p.percent, 100) });

  // ---- preflight: nothing is written until every file-level rule has passed.
  report({ phase: "preflight", bytesRead: 0, rows: 0, rejected: 0, percent: 0 });
  validateInstrument(importInputView(input));
  const fileName = safeFileName(input.fileName);
  const expectedExtension = input.format === "ohlcv_csv_v1" ? ".csv" : ".json";
  if (!fileName.toLowerCase().endsWith(expectedExtension))
    throw new LocalImportError(`Expected a ${expectedExtension} file`);
  const maxBytes = input.format === "ohlcv_csv_v1" ? limits.maxFileBytes : limits.maxJsonBytes;
  if (total === 0 || total > maxBytes) {
    throw new LocalImportError(`File size must be between 1 byte and ${maxBytes} bytes`);
  }
  if (input.format === "ohlcv_csv_v1" && (!input.timestampFormat || !input.volumeSemantics)) {
    throw new LocalImportError(
      "CSV import requires an explicit timestamp format and volume semantics",
    );
  }
  const priceSide = resolvePriceSide(input);
  const importedAt = new Date(input.receiveTimeMs ?? Date.now()).toISOString();
  const receiveTimeMs = input.receiveTimeMs ?? Date.parse(importedAt);
  const attestation: UserRightsAttestation = { ...input.attestation, userId: input.userId };
  const channel = CHANNEL[input.format];
  const base = {
    provider: "user_supplied",
    dataset: "klines",
    profile: "personal" as const,
    environment: "local" as const,
    venue: input.instrument.venue,
    productType: input.instrument.productType,
    channel,
    userId: input.userId,
    at: new Date(receiveTimeMs),
    operation: "ingest" as const,
  };
  const registryFor = (sha: string) =>
    new EntitlementRegistry([
      ...defaultRegistry({ ownerUserId: input.userId }).entitlements,
      userSuppliedEntitlement({ attestation, fileSha256: sha }),
    ]);
  // Scope check before any byte is stored (the decision does not depend on the hash).
  authoriseAll(registryFor(PROVISIONAL_SHA), base);

  const estimate = await input.store.estimate();
  const projected = Math.ceil(total * limits.expansionFactor) + limits.safetyMarginBytes;
  if (estimate && estimate.quota > 0 && projected > estimate.available) {
    throw new StorageQuotaError(
      `Not enough browser storage for this file: about ${Math.ceil(projected / 1e6)} MB is needed ` +
        `and about ${Math.floor(estimate.available / 1e6)} MB is available. Nothing was saved and ` +
        "no existing dataset was deleted. Delete datasets you no longer need, or import a smaller file.",
    );
  }
  await input.store.recoverInterrupted();

  // ---- staging
  const instrument = input.instrument;
  const handle: ImportHandle = await input.store.beginImport({
    sessionId: input.sessionId,
    fileName,
    bytesTotal: total,
    dataset: {
      id: input.datasetId,
      ownerUserId: input.userId,
      instrumentId: instrument.id,
      venue: instrument.venue,
      productType: instrument.productType,
      intervalMs: input.intervalMs,
      provider: "user_supplied",
      dataset: "klines",
      channel,
      sourceKind: "user_supplied",
      sourceName: attestation.sourceName,
      fileName,
      fileSha256: null,
      fingerprint: null,
      format: input.format,
      importedAt,
      createdAt: new Date().toISOString(),
      entitlementId: STAGED_ENTITLEMENT,
      attribution: null,
      attestation,
      priceSide,
      volumeSemantics: input.format === "ohlcv_csv_v1" ? (input.volumeSemantics ?? null) : null,
      quality: {
        accepted: 0,
        rejected: 0,
        duplicates: 0,
        outOfOrder: 0,
        gaps: 0,
        notFinal: 0,
        flagged: 0,
      },
      validation: null,
      firstOpenMs: null,
      lastOpenMs: null,
      bytes: total,
      migratedFrom: null,
    },
  });

  const tracker = new SeriesTracker(input.intervalMs);
  const hasher = new IncrementalSha256();
  let rows = 0;
  let rejectedCount = 0;
  const rejectedSample: Array<{ line: number; reason: string }> = [];
  const reasonCounts: Record<string, number> = {};
  let notFinal = 0;
  let flagged = 0;
  let accepted = 0;
  let stored = 0;
  let volumeIsTraded = true;
  let buffer: CandleEvent[] = [];
  let bytesRead = 0;

  const reject = (line: number, reason: string) => {
    rejectedCount += 1;
    if (rejectedSample.length < limits.rejectedSample) rejectedSample.push({ line, reason });
    const key = reason.length > 120 ? `${reason.slice(0, 117)}…` : reason;
    if (key in reasonCounts || Object.keys(reasonCounts).length < limits.maxReasons)
      reasonCounts[key] = (reasonCounts[key] ?? 0) + 1;
    else reasonCounts["(other reasons)"] = (reasonCounts["(other reasons)"] ?? 0) + 1;
  };
  const accept = async (event: CandleEvent) => {
    event.quality = tracker.observe(event.openTimeMs, event.quality);
    if (!event.final) notFinal += 1;
    else if (!isUsable(event.quality)) flagged += 1;
    else {
      accepted += 1;
      if (!(event.volumeSemantics === "traded" && event.baseVolume !== null))
        volumeIsTraded = false;
    }
    buffer.push(event);
    if (buffer.length >= limits.chunkRows) await flush();
  };
  const flush = async () => {
    if (!buffer.length) return;
    const batch = buffer;
    buffer = [];
    await input.store.appendChunk(handle, batch, { bytesRead, rowsRead: rows });
    stored += batch.length;
  };
  const checkAbort = () => {
    if (input.signal?.aborted) throw new LocalImportError("Import cancelled; nothing was saved");
  };

  try {
    const ctx = {
      instrument,
      intervalMs: input.intervalMs,
      receiveTimeMs,
      entitlementId: STAGED_ENTITLEMENT,
    };
    if (input.format === "ohlcv_csv_v1") {
      const decoder = new Utf8StreamDecoder();
      const parser = new CsvStreamParser(limits.maxRecordChars);
      let plan: CsvColumnPlan | null = null;
      const consume = async (records: ReturnType<CsvStreamParser["push"]>) => {
        for (const record of records) {
          if (!plan) {
            plan = planCsvColumns(record.cells, input);
            continue;
          }
          rows += 1;
          if (rows > limits.maxRows)
            throw new LocalImportError(
              `CSV exceeds the ${limits.maxRows.toLocaleString("en")}-row limit`,
            );
          let event: CandleEvent;
          try {
            event = csvRowToEvent(plan, record.cells, record.line, ctx);
          } catch (error) {
            reject(record.line, error instanceof Error ? error.message : "Invalid CSV row");
            continue;
          }
          await accept(event);
        }
      };
      try {
        for await (const slice of input.source.read(limits.sliceBytes)) {
          checkAbort();
          hasher.update(slice);
          bytesRead += slice.byteLength;
          await consume(parser.push(decoder.push(slice)));
          report({
            phase: "reading",
            bytesRead,
            rows,
            rejected: rejectedCount,
            percent: (bytesRead / total) * 95,
          });
          await yieldToUi();
        }
        checkAbort();
        await consume(parser.push(decoder.end()));
        await consume(parser.end());
      } catch (error) {
        if (error instanceof CsvSyntaxError) throw new LocalImportError(error.message);
        throw error;
      }
      if (!plan || rows === 0)
        throw new LocalImportError("CSV needs a header and at least one data row");
    } else {
      // JSON is parsed whole (bounded by maxJsonBytes); bars still go through the same sink.
      const parts: Uint8Array[] = [];
      for await (const slice of input.source.read(limits.sliceBytes)) {
        checkAbort();
        hasher.update(slice);
        bytesRead += slice.byteLength;
        parts.push(slice.slice());
        report({
          phase: "reading",
          bytesRead,
          rows,
          rejected: 0,
          percent: (bytesRead / total) * 50,
        });
      }
      const joined = new Uint8Array(bytesRead);
      let offset = 0;
      for (const p of parts) {
        joined.set(p, offset);
        offset += p.byteLength;
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(joined);
      } catch {
        throw new LocalImportError("File is not valid UTF-8 text");
      }
      const parsed = parseJsonEvents(
        importInputView(input),
        text,
        receiveTimeMs,
        STAGED_ENTITLEMENT,
      );
      rows = parsed.events.length + parsed.rejected.length;
      for (const r of parsed.rejected) reject(r.line, r.reason);
      for (const event of parsed.events) {
        checkAbort();
        await accept(event);
      }
    }
    await flush();
    if (stored === 0) throw new LocalImportError("No valid candle rows were imported");

    const fingerprint = hasher.digest();
    const decisions = authoriseAll(registryFor(fingerprint.hex), base);
    const entitlement = userSuppliedEntitlement({ attestation, fileSha256: fingerprint.hex });
    const duplicate = await input.store.findDuplicate(
      input.userId,
      fingerprint.hex,
      instrument.id,
      input.intervalMs,
    );
    if (duplicate) {
      throw new LocalImportError(
        `This exact file is already saved as a dataset (imported ${duplicate.importedAt}); nothing new was saved`,
      );
    }
    const gapList = tracker.gaps();
    const classes = classifyGaps(gapList, instrument.productType);
    const summary: ImportSummary = {
      datasetId: handle.datasetId,
      fileName,
      fileSha256: fingerprint.hex,
      fingerprint,
      instrumentId: instrument.id,
      intervalMs: input.intervalMs,
      format: input.format,
      priceSide,
      rows,
      accepted,
      stored,
      rejectedCount,
      rejectedSample,
      reasonCounts,
      duplicates: tracker.duplicates,
      outOfOrder: tracker.outOfOrder,
      gaps: gapList.length,
      gapsCapped: gapList.length >= 100_000,
      genuineGaps: classes.genuine.length,
      expectedClosureGaps: classes.expectedClosure.length,
      notFinal,
      flagged,
      volumeIsTraded,
      canBacktest: accepted > 0,
      storageAllowed: decisions.store.allowed,
      entitlementId: entitlement.id,
      firstOpenMs: tracker.firstOpenMs,
      lastOpenMs: tracker.lastOpenMs,
      bytes: total,
    };
    await input.store.heartbeat(handle, "staged");
    report({ phase: "staged", bytesRead, rows, rejected: rejectedCount, percent: 95 });

    const timer = setInterval(
      () => void input.store.heartbeat(handle).catch(() => undefined),
      HEARTBEAT_MS,
    );
    let settled = false;
    const settle = () => {
      settled = true;
      clearInterval(timer);
    };
    return {
      summary,
      async commit() {
        if (settled) throw new ResearchStoreError("This import was already saved or discarded");
        report({ phase: "committing", bytesRead, rows, rejected: rejectedCount, percent: 97 });
        try {
          const record = await input.store.commitImport(handle, {
            fileSha256: fingerprint.hex,
            fingerprint,
            entitlementId: entitlement.id,
            bytes: total,
            firstOpenMs: summary.firstOpenMs,
            lastOpenMs: summary.lastOpenMs,
            quality: {
              accepted,
              rejected: rejectedCount,
              duplicates: summary.duplicates,
              outOfOrder: summary.outOfOrder,
              gaps: summary.gaps,
              expectedClosureGaps: summary.expectedClosureGaps,
              genuineGaps: summary.genuineGaps,
              notFinal,
              flagged,
            },
            validation: {
              rows,
              rejectedCount,
              rejectedSample,
              reasonCounts,
              gapsTotal: summary.gaps,
              gapsCapped: summary.gapsCapped,
              expectedClosureSample: classes.expectedClosure.slice(0, 200),
              genuineGapSample: classes.genuine.slice(0, 200),
            },
          });
          settle();
          report({ phase: "complete", bytesRead, rows, rejected: rejectedCount, percent: 100 });
          return record;
        } catch (error) {
          settle();
          await input.store.abortImport(
            handle,
            statusFor(error),
            error instanceof Error ? error.message : "commit failed",
          );
          throw error;
        }
      },
      async discard() {
        if (settled) return;
        settle();
        await input.store.abortImport(handle, "discarded", "Discarded by the user after review");
      },
    };
  } catch (error) {
    await input.store.abortImport(
      handle,
      statusFor(error, input.signal),
      error instanceof Error ? error.message : "import failed",
    );
    throw error;
  }
}
