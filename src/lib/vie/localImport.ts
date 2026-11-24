/**
 * Local user-supplied CSV/JSON import for FFB-131.
 *
 * The importer never trusts provider/provenance fields inside a user file. It computes a
 * SHA-256 fingerprint, records an explicit per-file user rights attestation, creates the
 * provenance itself, validates OHLC/timestamps/volume semantics and runs the VIE bridge.
 * It performs no network calls and does not upload file bytes or events.
 */
import { decimal, isPositive, isZero, type Decimal } from "./decimal";
import { candleViolations, type CandleEvent, type PriceSide, type VolumeSemantics } from "./events";
import { classifyGaps, type GapClassification } from "./fx";
import { defineInstrument, parseInstrumentId, type CanonicalInstrument } from "./instrument";
import { assessCandleSeries, type SeriesReport } from "./series";
import { EntitlementDenied, EntitlementRegistry, type Decision } from "./entitlements";
import { defaultRegistry } from "./registry";
import { toEngineCandles, type BridgeResult } from "./bridge";
import { userSuppliedEntitlement, type UserRightsAttestation } from "./userSupplied";

export const MAX_LOCAL_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_LOCAL_ROWS = 250_000;

export type LocalFileFormat = "ohlcv_csv_v1" | "vie_candles_json_v1";
export type TimestampFormat = "unix_ms" | "unix_us" | "iso8601";

export interface LocalImportInput {
  bytes: ArrayBuffer;
  fileName: string;
  format: LocalFileFormat;
  userId: string;
  instrument: CanonicalInstrument;
  intervalMs: number;
  attestation: Omit<UserRightsAttestation, "userId">;
  receiveTimeMs?: number;
  /** Required for CSV; JSON carries volume semantics per row. */
  timestampFormat?: TimestampFormat;
  volumeSemantics?: VolumeSemantics;
  /**
   * Which price the file's OHLC describes. FX files must declare bid, ask or mid (spot FX has
   * no consolidated trade print); crypto exchange OHLCV is "trade". Never inferred.
   */
  priceSide?: PriceSide;
  /** Called between row chunks with rows validated so far and the total. */
  onProgress?: (done: number, total: number) => void;
  /** Aborting stops validation between chunks; nothing has been saved at that point. */
  signal?: AbortSignal;
}

export interface LocalImportResult {
  events: CandleEvent[];
  rejected: Array<{ line: number; reason: string }>;
  quality: SeriesReport<CandleEvent>;
  /** Gaps split into expected market closures (FX weekends) and genuine missing data. */
  gapClassification: GapClassification;
  priceSide: PriceSide;
  bridge: BridgeResult;
  entitlementId: string;
  entitlementDecision: Decision;
  storageDecision: Decision;
  storageAllowed: boolean;
  canBacktest: boolean;
  fileName: string;
  fileSha256: string;
  importedAt: string;
  instrumentId: string;
  intervalMs: number;
  attestation: UserRightsAttestation;
  sourceName: string;
  format: LocalFileFormat;
}

export class LocalImportError extends Error {
  override name = "LocalImportError";
}

const CHANNEL: Record<LocalFileFormat, string> = {
  ohlcv_csv_v1: "user-supplied:ohlcv:v1",
  vie_candles_json_v1: "user-supplied:vie-json:v1",
};

function safeFileName(name: string): string {
  const base = name.trim();
  if (
    !base ||
    base.includes("/") ||
    base.includes("\\") ||
    base.length > 255 ||
    [...base].some((ch) => ch.charCodeAt(0) < 0x20)
  ) {
    throw new LocalImportError("File name is empty, too long or contains control characters");
  }
  return base;
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new LocalImportError("Web Crypto SHA-256 is unavailable");
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function decodeUtf8(bytes: ArrayBuffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new LocalImportError("File is not valid UTF-8 text");
  }
}

/** RFC-4180-style CSV reader: quoted commas, escaped quotes and quoted newlines are supported. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
        // Strict RFC 4180: a closing quote must end the field.
        const next = text[i + 1];
        if (next !== undefined && next !== "," && next !== "\n" && next !== "\r") {
          throw new LocalImportError(`CSV has characters after a closing quote near offset ${i}`);
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      // A quote may only open a field; a stray quote inside an unquoted field is malformed.
      if (field.length !== 0) throw new LocalImportError(`CSV has a stray quote near offset ${i}`);
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field.replace(/\r$/, ""));
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
      field = "";
      if (rows.length > MAX_LOCAL_ROWS + 1) {
        throw new LocalImportError(`CSV exceeds ${MAX_LOCAL_ROWS} data rows`);
      }
    } else {
      field += ch;
    }
  }
  if (quoted) throw new LocalImportError("CSV contains an unterminated quoted field");
  if (field.length || row.length) {
    row.push(field.replace(/\r$/, ""));
    if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  }
  if (rows.length > MAX_LOCAL_ROWS + 1) {
    throw new LocalImportError(`CSV exceeds ${MAX_LOCAL_ROWS} data rows`);
  }
  return rows;
}

function timestampMs(value: string, format: TimestampFormat): number {
  const input = value.trim();
  let result: number;
  if (format === "iso8601") {
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(input)) {
      throw new LocalImportError("ISO timestamps must include an explicit timezone");
    }
    result = Date.parse(input);
  } else {
    if (!/^\d+$/.test(input)) throw new LocalImportError("Unix timestamp must be an integer");
    const n = Number(input);
    if (!Number.isSafeInteger(n) || n <= 0)
      throw new LocalImportError("Unix timestamp is out of range");
    if (format === "unix_us") {
      if (n % 1000 !== 0)
        throw new LocalImportError("Microsecond timestamp is not an exact millisecond");
      result = n / 1000;
    } else {
      result = n;
    }
  }
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new LocalImportError("Timestamp is invalid or outside the supported range");
  }
  return result;
}

function validateInstrument(input: LocalImportInput): void {
  if (!input.userId.trim()) throw new LocalImportError("A signed-in user is required");
  if (input.instrument.status !== "supported")
    throw new LocalImportError("Unsupported instruments cannot be imported");
  const parsed = parseInstrumentId(input.instrument.id);
  if (
    !parsed ||
    parsed.venue !== input.instrument.venue ||
    parsed.productType !== input.instrument.productType ||
    parsed.venueInstrumentId !== input.instrument.venueInstrumentId
  ) {
    throw new LocalImportError("Instrument identity is not canonical");
  }
  const rebuilt = defineInstrument({
    venue: input.instrument.venue,
    productType: input.instrument.productType,
    venueInstrumentId: input.instrument.venueInstrumentId,
    baseAsset: input.instrument.baseAsset,
    quoteAsset: input.instrument.quoteAsset,
    settlementAsset: input.instrument.settlementAsset,
    contractMultiplier: input.instrument.contractMultiplier,
    quantityUnit: input.instrument.quantityUnit,
    priceDecimals: input.instrument.priceDecimals,
    quantityDecimals: input.instrument.quantityDecimals,
    tickSize: input.instrument.tickSize,
    minQuantity: input.instrument.minQuantity,
    symbolMapVersion: input.instrument.symbolMapVersion,
    metadataVersion: input.instrument.metadataVersion,
    effectiveFrom: input.instrument.effectiveFrom,
  });
  if (
    rebuilt.id !== input.instrument.id ||
    rebuilt.notional !== input.instrument.notional ||
    rebuilt.status !== input.instrument.status
  ) {
    throw new LocalImportError("Instrument metadata does not match its canonical identity");
  }
  if (!Number.isSafeInteger(input.intervalMs) || input.intervalMs <= 0) {
    throw new LocalImportError("Interval must be a positive integer in milliseconds");
  }
}

function makeEvent(input: {
  instrument: CanonicalInstrument;
  intervalMs: number;
  openTimeMs: number;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  volumeSemantics: VolumeSemantics;
  baseVolume: Decimal | null;
  quoteVolume: Decimal | null;
  tickVolume?: Decimal | null;
  priceSide: PriceSide;
  final?: boolean;
  receiveTimeMs: number;
  sourceEventId: string;
  entitlementId: string;
  channel: string;
  schema: string;
}): CandleEvent {
  const sourceTimeMs = input.openTimeMs + input.intervalMs;
  if (!Number.isSafeInteger(sourceTimeMs))
    throw new LocalImportError("Candle end timestamp is outside the supported range");
  const volume = input.baseVolume ?? input.quoteVolume ?? input.tickVolume ?? null;
  const quality =
    candleViolations(input).length > 0
      ? "invalid"
      : volume !== null && isZero(volume)
        ? "measured_zero"
        : "ok";
  return {
    kind: "candle",
    instrumentId: input.instrument.id,
    intervalMs: input.intervalMs,
    openTimeMs: input.openTimeMs,
    sourceTimeMs,
    receiveTimeMs: input.receiveTimeMs,
    final: input.final === false ? false : sourceTimeMs <= input.receiveTimeMs,
    sequence: null,
    quality,
    provenance: {
      provider: "user_supplied",
      venue: input.instrument.venue,
      channel: input.channel,
      sourceSchemaVersion: input.schema,
      sourceEventId: input.sourceEventId,
      rawRef: null,
      entitlementId: input.entitlementId,
    },
    open: input.open,
    high: input.high,
    low: input.low,
    close: input.close,
    volumeSemantics: input.volumeSemantics,
    baseVolume: input.baseVolume,
    quoteVolume: input.quoteVolume,
    priceSide: input.priceSide,
    tickVolume: input.tickVolume ?? null,
    takerBuyBase: null,
    takerBuyQuote: null,
  };
}

/**
 * Market rules for price side and volume. FX spot: bid/ask/mid only, and never "traded"
 * volume (OTC FX has no consolidated tape). Crypto exchange bars: trade prices only.
 */
export function resolvePriceSide(
  input: Pick<LocalImportInput, "instrument" | "priceSide" | "volumeSemantics">,
): PriceSide {
  const fx = input.instrument.productType === "fx_spot";
  const side = input.priceSide ?? (fx ? undefined : "trade");
  if (!side) throw new LocalImportError("FX files must declare whether prices are bid, ask or mid");
  if (fx && side === "trade") {
    throw new LocalImportError("Spot FX has no consolidated trade price; choose bid, ask or mid");
  }
  if (!fx && side !== "trade") {
    throw new LocalImportError(
      `${input.instrument.id} bars are exchange trade prices; ${side} is not valid here`,
    );
  }
  if (fx && input.volumeSemantics === "traded") {
    throw new LocalImportError(
      "Spot FX has no traded volume; choose quoted size, tick volume or no volume",
    );
  }
  return side;
}

/** Rows validated between yields to the browser; keeps the UI responsive on large files. */
export const IMPORT_CHUNK_ROWS = 5_000;

async function parseCsvEvents(
  input: LocalImportInput,
  text: string,
  receiveTimeMs: number,
  entitlementId: string,
) {
  if (!input.timestampFormat || !input.volumeSemantics) {
    throw new LocalImportError(
      "CSV import requires an explicit timestamp format and volume semantics",
    );
  }
  const rows = parseCsv(text);
  if (rows.length < 2) throw new LocalImportError("CSV needs a header and at least one data row");
  const header = (rows[0] ?? []).map((cell, index) =>
    (index === 0 ? cell.replace(/^\uFEFF/, "") : cell).trim().toLowerCase(),
  );
  const indexes = new Map<string, number>();
  header.forEach((name, index) => {
    if (!name) return;
    if (indexes.has(name)) throw new LocalImportError(`Duplicate CSV column: ${name}`);
    indexes.set(name, index);
  });
  const required = ["timestamp", "open", "high", "low", "close"];
  for (const name of required) {
    if (!indexes.has(name)) throw new LocalImportError(`Missing CSV column: ${name}`);
  }
  const volumeColumn =
    indexes.get("volume") ??
    indexes.get(
      input.volumeSemantics === "traded"
        ? "base_volume"
        : input.volumeSemantics === "tick_volume"
          ? "tick_volume"
          : "quote_volume",
    );
  if (input.volumeSemantics !== "none" && volumeColumn === undefined) {
    throw new LocalImportError("Selected volume semantics require a matching volume column");
  }

  const events: CandleEvent[] = [];
  const rejected: Array<{ line: number; reason: string }> = [];
  const dataRows = rows.slice(1);
  for (let index = 0; index < dataRows.length; index += 1) {
    if (index % IMPORT_CHUNK_ROWS === 0) {
      if (input.signal?.aborted) throw new LocalImportError("Import cancelled; nothing was saved");
      input.onProgress?.(index, dataRows.length);
      if (index > 0) await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const row = dataRows[index] as string[];
    const line = index + 2;
    try {
      const get = (name: string) => row[indexes.get(name) as number]?.trim() ?? "";
      const openTimeMs = timestampMs(get("timestamp"), input.timestampFormat as TimestampFormat);
      const open = decimal(get("open"));
      const high = decimal(get("high"));
      const low = decimal(get("low"));
      const close = decimal(get("close"));
      let baseVolume: Decimal | null = null;
      let quoteVolume: Decimal | null = null;
      let tickVolume: Decimal | null = null;
      if (input.volumeSemantics !== "none") {
        const rawVolume = row[volumeColumn as number]?.trim() ?? "";
        if (!rawVolume)
          throw new LocalImportError("Volume is missing; it is not assumed to be zero");
        const volume = decimal(rawVolume);
        if (!isPositive(volume) && !isZero(volume))
          throw new LocalImportError("Volume cannot be negative");
        if (input.volumeSemantics === "traded") baseVolume = volume;
        else if (input.volumeSemantics === "tick_volume") tickVolume = volume;
        else quoteVolume = volume;
      }
      const event = makeEvent({
        instrument: input.instrument,
        intervalMs: input.intervalMs,
        openTimeMs,
        open,
        high,
        low,
        close,
        volumeSemantics: input.volumeSemantics as VolumeSemantics,
        baseVolume,
        quoteVolume,
        tickVolume,
        priceSide: resolvePriceSide(input),
        receiveTimeMs,
        sourceEventId: `csv-row-${line}`,
        entitlementId,
        channel: CHANNEL.ohlcv_csv_v1,
        schema: "user-supplied-ohlcv-v1",
      });
      events.push(event);
    } catch (error) {
      rejected.push({
        line,
        reason: error instanceof Error ? error.message : "Invalid CSV row",
      });
    }
  }
  input.onProgress?.(dataRows.length, dataRows.length);
  return { events, rejected };
}

interface JsonCandle {
  openTimeMs: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volumeSemantics: VolumeSemantics;
  baseVolume: string | null;
  quoteVolume: string | null;
  final?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonEvents(
  input: LocalImportInput,
  text: string,
  receiveTimeMs: number,
  entitlementId: string,
) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LocalImportError("JSON file is malformed");
  }
  if (
    !isRecord(parsed) ||
    parsed["format"] !== "fortaflow-vie-candles-v1" ||
    parsed["instrumentId"] !== input.instrument.id ||
    parsed["intervalMs"] !== input.intervalMs ||
    !Array.isArray(parsed["candles"])
  ) {
    throw new LocalImportError(
      "JSON must match fortaflow-vie-candles-v1 and the selected instrument/interval",
    );
  }
  const rows = parsed["candles"] as unknown[];
  if (rows.length === 0 || rows.length > MAX_LOCAL_ROWS) {
    throw new LocalImportError(`JSON candles must contain 1–${MAX_LOCAL_ROWS} rows`);
  }
  const events: CandleEvent[] = [];
  const rejected: Array<{ line: number; reason: string }> = [];
  rows.forEach((raw, index) => {
    const line = index + 1;
    try {
      if (!isRecord(raw)) throw new LocalImportError("Candle row must be an object");
      const openTimeMs = raw["openTimeMs"];
      if (!Number.isSafeInteger(openTimeMs) || (openTimeMs as number) <= 0) {
        throw new LocalImportError("openTimeMs must be a positive safe integer");
      }
      const volumeSemantics = raw["volumeSemantics"];
      if (!["traded", "quoted_size", "none"].includes(String(volumeSemantics))) {
        throw new LocalImportError("Unknown volumeSemantics");
      }
      const open = decimal(raw["open"]);
      const high = decimal(raw["high"]);
      const low = decimal(raw["low"]);
      const close = decimal(raw["close"]);
      const baseRaw = raw["baseVolume"] ?? null;
      const quoteRaw = raw["quoteVolume"] ?? null;
      const baseVolume = baseRaw === null ? null : decimal(baseRaw);
      const quoteVolume = quoteRaw === null ? null : decimal(quoteRaw);
      if (volumeSemantics === "traded" && (baseVolume === null || quoteVolume !== null)) {
        throw new LocalImportError("Traded volume requires baseVolume only");
      }
      if (volumeSemantics === "quoted_size" && (quoteVolume === null || baseVolume !== null)) {
        throw new LocalImportError("Quoted size requires quoteVolume only");
      }
      if (volumeSemantics === "none" && (baseVolume !== null || quoteVolume !== null)) {
        throw new LocalImportError("Volume semantics none requires null volume fields");
      }
      if (
        (baseVolume !== null && !isPositive(baseVolume) && !isZero(baseVolume)) ||
        (quoteVolume !== null && !isPositive(quoteVolume) && !isZero(quoteVolume))
      ) {
        throw new LocalImportError("Volume cannot be negative");
      }
      if (raw["final"] !== undefined && typeof raw["final"] !== "boolean") {
        throw new LocalImportError("final must be a boolean when supplied");
      }
      events.push(
        makeEvent({
          instrument: input.instrument,
          intervalMs: input.intervalMs,
          openTimeMs: openTimeMs as number,
          open,
          high,
          low,
          close,
          volumeSemantics: volumeSemantics as VolumeSemantics,
          baseVolume,
          quoteVolume,
          priceSide: resolvePriceSide(input),
          ...(typeof raw["final"] === "boolean" ? { final: raw["final"] } : {}),
          receiveTimeMs,
          sourceEventId: `json-row-${line}`,
          entitlementId,
          channel: CHANNEL.vie_candles_json_v1,
          schema: "user-supplied-vie-json-v1",
        }),
      );
    } catch (error) {
      rejected.push({
        line,
        reason: error instanceof Error ? error.message : "Invalid JSON candle",
      });
    }
  });
  return { events, rejected };
}

export async function importUserSuppliedFile(input: LocalImportInput): Promise<LocalImportResult> {
  validateInstrument(input);
  if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_LOCAL_FILE_BYTES) {
    throw new LocalImportError(
      `File size must be between 1 byte and ${MAX_LOCAL_FILE_BYTES} bytes`,
    );
  }
  const fileName = safeFileName(input.fileName);
  const expectedExtension = input.format === "ohlcv_csv_v1" ? ".csv" : ".json";
  if (!fileName.toLowerCase().endsWith(expectedExtension))
    throw new LocalImportError(`Expected a ${expectedExtension} file`);
  const importedAt = new Date(input.receiveTimeMs ?? Date.now()).toISOString();
  const receiveTimeMs = input.receiveTimeMs ?? Date.parse(importedAt);
  const fileSha256 = await sha256Hex(input.bytes);
  const text = decodeUtf8(input.bytes);
  const attestation: UserRightsAttestation = { ...input.attestation, userId: input.userId };
  const entitlement = userSuppliedEntitlement({ attestation, fileSha256 });
  const registry = new EntitlementRegistry([
    ...defaultRegistry({ ownerUserId: input.userId }).entitlements,
    entitlement,
  ]);
  const channel = CHANNEL[input.format];
  const baseRequest = {
    provider: "user_supplied",
    dataset: "klines",
    profile: "personal" as const,
    environment: "local" as const,
    venue: input.instrument.venue,
    productType: input.instrument.productType,
    channel,
    userId: input.userId,
    at: new Date(receiveTimeMs),
  };
  const entitlementDecision = registry.authorise({ ...baseRequest, operation: "ingest" });
  if (!entitlementDecision.allowed) throw new EntitlementDenied(entitlementDecision);
  const processDecision = registry.authorise({ ...baseRequest, operation: "process" });
  if (!processDecision.allowed) throw new EntitlementDenied(processDecision);

  // Market rules first: a wrong price side or volume type fails the file, not every row.
  const priceSide = resolvePriceSide(input);
  const parsed =
    input.format === "ohlcv_csv_v1"
      ? await parseCsvEvents(input, text, receiveTimeMs, entitlement.id)
      : parseJsonEvents(input, text, receiveTimeMs, entitlement.id);
  if (parsed.events.length === 0) {
    throw new LocalImportError("No valid candle rows were imported");
  }
  const quality = assessCandleSeries(parsed.events);
  const bridge = toEngineCandles(parsed.events, {
    registry,
    dataset: "klines",
    profile: "personal",
    environment: "local",
    userId: input.userId,
    at: new Date(receiveTimeMs),
  });
  const storageDecision = registry.authorise({ ...baseRequest, operation: "store" });

  return {
    events: quality.events,
    rejected: parsed.rejected,
    quality,
    gapClassification: classifyGaps(quality.gaps, input.instrument.productType),
    priceSide,
    bridge,
    entitlementId: entitlement.id,
    entitlementDecision,
    storageDecision,
    storageAllowed: storageDecision.allowed,
    canBacktest: bridge.candles.length > 0,
    fileName,
    fileSha256,
    importedAt,
    instrumentId: input.instrument.id,
    intervalMs: input.intervalMs,
    attestation,
    sourceName: attestation.sourceName,
    format: input.format,
  };
}
