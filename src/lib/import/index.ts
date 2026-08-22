/**
 * The trade-import pipeline, in the order a file moves through it.
 *
 *   1. `csv.ts`        — bytes to a header and rows. Interprets nothing.
 *   2. `brokers.ts`    — headers to a column mapping, by broker profile or generically.
 *   3. `tradeImport.ts` — mapped cells to draft trades, or to skipped rows with reasons.
 *
 * A barrel rather than direct imports because the page needs pieces from all three
 * at once and the split between them is an implementation detail: the trader uploads
 * a file and confirms a preview, and which module decided the decimal separator is
 * not something the UI should have to know.
 *
 * Type-only re-exports are written `export type` because `verbatimModuleSyntax` is
 * on — without it the emitted module would name types at runtime.
 */

/* ---------------------------------- csv ---------------------------------- */

export {
  CSV_DELIMITERS,
  DELIMITER_LABELS,
  cellAt,
  columnsFrom,
  detectDelimiter,
  parseDelimited,
  readCsv,
  stripBom,
} from "./csv";

export type { CsvColumn, CsvDelimiter, CsvReadResult, CsvRecord, CsvTable } from "./csv";

/* -------------------------------- brokers -------------------------------- */

export {
  BROKER_PROFILES,
  IMPORT_FIELDS,
  REQUIRED_IMPORT_FIELDS,
  TIME_IMPORT_FIELDS,
  detectMapping,
  mappingIsComplete,
  normaliseHeader,
} from "./brokers";

export type {
  BrokerProfile,
  ColumnMapping,
  DetectionResult,
  ImportField,
  ImportFieldNeed,
  ImportFieldSpec,
} from "./brokers";

/* ------------------------------ tradeImport ------------------------------ */

export {
  buildImportPreview,
  detectDateOrder,
  detectDecimalSeparator,
  importedReview,
  isNonTradeRow,
  parseDirection,
  parseNumber,
  parseTimestamp,
} from "./tradeImport";

export type {
  BuildImportOptions,
  DateOrder,
  DateOrderChoice,
  DecimalSeparator,
  ImportDraft,
  ImportPreview,
  SkippedRow,
} from "./tradeImport";
