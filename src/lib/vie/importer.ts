/**
 * Strict, local-only OHLCV file importer for FFB-131.
 *
 * This module parses bytes into canonical VIE CandleEvents. It does not persist files,
 * call providers, infer source rights, or run a backtest. Rights are checked before the
 * first event is emitted, and every event carries the exact entitlement/provenance used.
 */
import { decimal, isZero, type Decimal } from "./decimal";
import type { CandleEvent, VolumeSemantics } from "./events";
import { candleViolations } from "./events";
import type { EntitlementRegistry, Profile } from "./entitlements";
import { EntitlementRegistry as Registry } from "./entitlements";
import type { CanonicalInstrument } from "./instrument";
import { parseInstrumentId } from "./instrument";
import { assessCandleSeries } from "./series";
import { USER_SUPPLIED_CHANNELS, userSuppliedEntitlement, type UserRightsAttestation } from "./userSupplied";

export type ImportFormat = "csv" | "vie-json";
export type TimestampUnit = "seconds" | "milliseconds" | "microseconds" | "iso8601";

export interface ImportSource {
  provider: "binance_vision" | "market_history" | "user_supplied";
  channel: string;
  schemaVersion: string;
  /** Required explicit confirmation for historical files without per-row finality. */
  assumeFinal: boolean;
  /** Required only when provider is user_supplied. */
  attestation?: UserRightsAttestation;
}

export interface ImportRequest {
  bytes: Uint8Array;
  fileName: string;
  format: ImportFormat;
  timestampUnit: TimestampUnit;
  instrument: CanonicalInstrument;
  intervalMs: number;
  volumeSemantics: VolumeSemantics;
  source: ImportSource;
  registry: EntitlementRegistry;
  profile: Profile;
  userId: string;
  receivedAtMs: number;
}

export interface RejectedRow {
  row: number;
  reasons: string[];
}

export interface ImportResult {
  fileSha256: string;
  fileName: string;
  provider: string;
  entitlementId: string;
  instrumentId: string;
  intervalMs: number;
  events: CandleEvent[];
  rejected: RejectedRow[];
  duplicates: number;
  outOfOrder: number;
  gaps: number[];
  backtestEligible: boolean;
  rightsAttestation: "user_attested" | "provider_registry";
}

export class ImportError extends Error {
  override name = "ImportError";
}

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_ROWS = 1_000_000;
const CSV_COLUMNS = new Set([
  "timestamp", "open_time", "open", "high", "low", "close",
  "base_volume", "quote_volume", "final", "source_event_id",
]);

function sha256(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest("SHA-256", bytes).then((digest) =>
    [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
  );
}

function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    throw new ImportError("File is not valid UTF-8.");
  }
}

/** RFC-4180-style CSV reader; malformed quoting is rejected, never guessed. */
function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let afterQuote = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (afterQuote && ch !== "," && ch !== "\n" && ch !== "\r") {
      throw new ImportError("CSV contains characters after a closing quote.");
    }
    if (ch === '"' && field.length === 0 && !afterQuote) {
      quoted = true;
    } else if (ch === '"') {
      throw new ImportError("CSV contains a quote inside an unquoted field.");
    } else if (ch === ",") {
      row.push(field);
      field = "";
      afterQuote = false;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      afterQuote = false;
      if (row.some((value) => value.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }

  if (quoted) throw new ImportError("CSV contains an unterminated quoted field.");
  row.push(field);
  if (row.some((value) => value.length > 0)) rows.push(row);
  if (!rows.length) throw new ImportError("CSV file is empty.");

  const headers = rows[0]!.map((value) => value.trim().toLowerCase());
  if (new Set(headers).size !== headers.length) throw new ImportError("CSV contains duplicate column names.");
  const unknown = headers.filter((header) => !CSV_COLUMNS.has(header));
  if (unknown.length) throw new ImportError(`Unsupported CSV column(s): ${unknown.join(", ")}.`);
  if (headers.includes("timestamp") && headers.includes("open_time")) {
    throw new ImportError("CSV must contain only one timestamp column: timestamp or open_time.");
  }
  const timestampHeader = headers.includes("timestamp") ? "timestamp" : "open_time";
  for (const required of [timestampHeader, "open", "high", "low", "close"]) {
    if (!headers.includes(required)) throw new ImportError(`CSV is missing required column '${required}'.`);
  }

  const data = rows.slice(1);
  if (data.length > MAX_ROWS) throw new ImportError(`CSV exceeds the ${MAX_ROWS.toLocaleString()} row limit.`);
  return data.map((values, index) => {
    if (values.length !== headers.length) {
      return { __row_error: `Row has ${values.length} fields; expected ${headers.length}.`, __row: String(index + 2) };
    }
    return { ...Object.fromEntries(headers.map((header, i) => [header, values[i] ?? ""])), __row: String(index + 2) };
  });
}

function parseJson(text: string): Array<Record<string, unknown>> {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new ImportError("JSON file is not valid JSON."); }
  const rows =
    parsed && typeof parsed === "object" &&
    (parsed as Record<string, unknown>).schemaVersion === "vie-candles-v1" &&
    Array.isArray((parsed as Record<string, unknown>).candles)
      ? (parsed as { candles: unknown[] }).candles
      : null;
  if (!rows) throw new ImportError("JSON must be a versioned vie-candles-v1 document with a candles array.");
  if (rows.length > MAX_ROWS) throw new ImportError(`JSON exceeds the ${MAX_ROWS.toLocaleString()} row limit.`);
  return rows.map((row, index) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      return { __row_error: "Row must be a JSON object.", __row: String(index + 1) };
    }
    const allowed = new Set(["timestamp", "open_time", "open", "high", "low", "close", "base_volume", "quote_volume", "final", "source_event_id"]);
    const record = row as Record<string, unknown>;
    if ("timestamp" in record && "open_time" in record) {
      return { __row_error: "Row must contain only one timestamp field: timestamp or open_time.", __row: String(index + 1) };
    }
    const unknown = Object.keys(record).filter((key) => !allowed.has(key));
    if (unknown.length) return { __row_error: `Unsupported field(s): ${unknown.join(", ")}.`, __row: String(index + 1) };
    return record;
  });
}

function timestampMs(value: unknown, unit: TimestampUnit): number {
  if (unit === "iso8601") {
    if (typeof value !== "string" || !/(Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
      throw new Error("ISO timestamp must include an explicit timezone.");
    }
    const ms = Date.parse(value);
    if (!Number.isSafeInteger(ms)) throw new Error("Timestamp is invalid.");
    return ms;
  }
  const raw = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isSafeInteger(raw)) throw new Error("Numeric timestamp must be an integer.");
  const ms = unit === "seconds" ? raw * 1000 : unit === "microseconds" ? raw / 1000 : raw;
  if (!Number.isSafeInteger(ms)) throw new Error("Timestamp cannot be represented exactly in milliseconds.");
  return ms;
}

function parseBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === "") return fallback;
  if (value === true || value === "true" || value === "1") return true;
  if (value === false || value === "false" || value === "0") return false;
  throw new Error("Finality must be true, false, 1 or 0.");
}

function decimalText(value: unknown): Decimal {
  if (typeof value !== "string") {
    throw new Error("Prices and quantities in JSON must be decimal strings to preserve exact precision.");
  }
  return decimal(value.trim());
}

function nullableDecimal(value: unknown): Decimal | null {
  if (value === undefined || value === null || value === "") return null;
  return decimalText(value);
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : value === undefined || value === null ? "" : String(value);
}

export async function importCandleFile(request: ImportRequest): Promise<ImportResult> {
  const {
    bytes, fileName, format, timestampUnit, instrument, intervalMs, volumeSemantics,
    source, registry, profile, userId, receivedAtMs,
  } = request;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_BYTES) {
    throw new ImportError(`File must be between 1 byte and ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  }
  if (!fileName.trim() || fileName.length > 255) throw new ImportError("A valid file name is required.");
  if (format !== "csv" && format !== "vie-json") throw new ImportError("Import format must be csv or vie-json.");
  if (!["seconds", "milliseconds", "microseconds", "iso8601"].includes(timestampUnit)) {
    throw new ImportError("Timestamp unit must be explicitly selected.");
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > 7 * 86_400_000) {
    throw new ImportError("Interval must be a positive integer no longer than seven days.");
  }
  if (!Number.isSafeInteger(receivedAtMs) || receivedAtMs <= 0 || !Number.isFinite(new Date(receivedAtMs).getTime())) throw new ImportError("Receive time must be a valid positive millisecond timestamp.");
  if (typeof source.assumeFinal !== "boolean") throw new ImportError("Historical bar finality must be explicitly declared.");
  const parsedInstrument = parseInstrumentId(instrument.id);
  if (
    !parsedInstrument ||
    parsedInstrument.venue !== instrument.venue ||
    parsedInstrument.productType !== instrument.productType ||
    parsedInstrument.venueInstrumentId !== instrument.venueInstrumentId
  ) {
    throw new ImportError("Instrument identity is not canonical or its dimensions do not match.");
  }
  if (source.provider === "user_supplied" && !source.attestation) throw new ImportError("User-supplied data requires a per-file rights attestation.");
  if (source.provider !== "user_supplied" && source.attestation) throw new ImportError("A user attestation cannot replace a provider entitlement.");
  if (!source.channel.trim() || !source.schemaVersion.trim()) throw new ImportError("Source channel and schema version are required.");
  if (profile === "personal" && !userId.trim()) throw new ImportError("Personal imports require the owner's user ID.");
  if (!["traded", "quoted_size", "none"].includes(volumeSemantics)) throw new ImportError("Volume semantics are not supported.");

  const fileSha256 = await sha256(bytes);
  let activeRegistry = registry;
  let rightsAttestation: ImportResult["rightsAttestation"] = "provider_registry";
  if (source.provider === "user_supplied") {
    const entitlement = userSuppliedEntitlement({ attestation: source.attestation!, fileSha256 });
    if (entitlement.scope.kind !== "user" || entitlement.scope.userId !== userId) {
      throw new ImportError("The file attestation belongs to a different user.");
    }
    activeRegistry = new Registry([...registry.entitlements, entitlement]);
    rightsAttestation = "user_attested";
  }

  const requests = (["ingest", "process"] as const).map((operation) =>
    activeRegistry.authorise({
      provider: source.provider,
      dataset: "klines",
      operation,
      profile,
      environment: "local",
      userId,
      venue: instrument.venue,
      productType: instrument.productType,
      channel: source.channel,
      at: new Date(receivedAtMs),
    }),
  );
  const denied = requests.find((decision) => !decision.allowed);
  if (denied) throw new ImportError(`Import denied by data-rights policy: ${denied.reason} (${denied.entitlementId ?? "no matching entitlement"}).`);

  const text = decode(bytes);
  const rows = format === "csv" ? parseCsv(text) : parseJson(text);
  const events: CandleEvent[] = [];
  const rejected: RejectedRow[] = [];
  const entitlementId = requests[0]!.entitlementId!;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const rowNumber = Number(row["__row"] ?? index + 1);
    const reasons: string[] = [];
    if (row["__row_error"]) {
      rejected.push({ row: rowNumber, reasons: [String(row["__row_error"])] });
      continue;
    }
    try {
      const openTimeMs = timestampMs(row["timestamp"] ?? row["open_time"], timestampUnit);
      const open = decimalText(row["open"]);
      const high = decimalText(row["high"]);
      const low = decimalText(row["low"]);
      const close = decimalText(row["close"]);
      const baseVolume = nullableDecimal(row["base_volume"]);
      const quoteVolume = nullableDecimal(row["quote_volume"]);
      if (volumeSemantics === "traded" && baseVolume === null) reasons.push("Traded volume requires base_volume.");
      if (volumeSemantics === "traded" && baseVolume !== null && isZero(baseVolume) && quoteVolume !== null && !isZero(quoteVolume)) {
        reasons.push("Zero base volume conflicts with non-zero quote volume.");
      }
      if (volumeSemantics === "quoted_size" && quoteVolume === null) reasons.push("Quoted-size volume requires quote_volume.");
      if (volumeSemantics === "quoted_size" && baseVolume !== null) reasons.push("Quoted-size volume must not populate base_volume.");
      if (volumeSemantics === "none" && (baseVolume !== null || quoteVolume !== null)) reasons.push("Volume fields must be empty when semantics are none.");
      if (reasons.length) throw new Error(reasons.join(" "));
      const final = parseBoolean(row["final"], source.assumeFinal);
      const event: CandleEvent = {
        kind: "candle",
        instrumentId: instrument.id,
        intervalMs,
        openTimeMs,
        sourceTimeMs: openTimeMs + intervalMs,
        receiveTimeMs: receivedAtMs,
        final,
        sequence: null,
        quality:
          (baseVolume !== null && isZero(baseVolume)) ||
          (volumeSemantics === "quoted_size" && quoteVolume !== null && isZero(quoteVolume))
            ? "measured_zero"
            : "ok",
        provenance: {
          provider: source.provider,
          venue: instrument.venue,
          channel: source.channel,
          sourceSchemaVersion: source.schemaVersion,
          sourceEventId: asText(row["source_event_id"]) || null,
          rawRef: null,
          entitlementId,
        },
        open, high, low, close,
        volumeSemantics,
        baseVolume: volumeSemantics === "traded" ? baseVolume : null,
        quoteVolume,
        takerBuyBase: null,
        takerBuyQuote: null,
      };
      const violations = candleViolations(event);
      if (violations.length) throw new Error(violations.join("; "));
      if (!Number.isSafeInteger(event.sourceTimeMs)) throw new Error("Bar close time exceeds safe timestamp range.");
      events.push(event);
    } catch (error) {
      rejected.push({ row: rowNumber, reasons: [error instanceof Error ? error.message : "Invalid row."] });
    }
  }
  if (!events.length) throw new ImportError("No valid candle rows were found; no import was created.");
  const report = assessCandleSeries(events);
  const backtestEligible =
    events.length > 0 &&
    rejected.length === 0 &&
    report.duplicates === 0 &&
    report.outOfOrder === 0 &&
    report.gaps.length === 0 &&
    report.events.every(
      (event) => event.final && (event.quality === "ok" || event.quality === "measured_zero"),
    );

  return {
    fileSha256,
    fileName,
    provider: source.provider,
    entitlementId,
    instrumentId: instrument.id,
    intervalMs,
    events: report.events,
    rejected,
    duplicates: report.duplicates,
    outOfOrder: report.outOfOrder,
    gaps: report.gaps,
    backtestEligible,
    rightsAttestation,
  };
}
