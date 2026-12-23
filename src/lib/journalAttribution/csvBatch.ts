/**
 * SPR-08 (FFB-015): turns a parsed CSV into the payload of import_journal_batch.
 *
 * Reuses the legacy importer's field readers (numbers, directions, non-trade lines) so a
 * price or a direction is read exactly as before. What changes is everything about
 * identity and time:
 *   - no duplicate is dropped here: every source line is sent with its raw cells, and the
 *     DATABASE decides, by identity, what was already imported (no value-based dedupe);
 *   - times are wall-clock text read strictly with the DECLARED date order; an offset
 *     written in a cell is kept; nothing is read as UTC unless the trader said UTC;
 *   - an initial stop on the wrong side of entry is not stored (the database refuses it)
 *     and the row says so.
 *
 * Only relative imports: type-checked and unit-tested directly.
 */
import { primarySession } from "../backtest/rules";
import type { ColumnMapping } from "../import/brokers";
import { cellAt, type CsvTable } from "../import/csv";
import {
  detectDecimalSeparator,
  isNonTradeRow,
  parseDirection,
  parseNumber,
  type DecimalSeparator,
} from "../import/tradeImport";
import type { Direction, Session } from "../types";
import {
  detectColumnDateOrder,
  localTextToMs,
  parseWallClockCell,
  resolveLocalTime,
  type ColumnDateOrder,
  type CsvDateOrder,
  type DeclaredZoneKind,
} from "./localTime";

/** The most rows one import may hold; the database enforces the same cap. */
export const MAX_IMPORT_ROWS = 5000;

export interface BatchEntryPayload {
  instrument: string;
  direction: Direction;
  entry_price: number;
  exit_price: number;
  pnl: number;
  position_size: number;
  r_multiple: number;
  stop_price: number | null;
  session: Session;
  entered_local: string | null;
  exited_local: string | null;
  entered_offset_seconds: number | null;
  exited_offset_seconds: number | null;
  notes: string;
  ai_review: string;
}

export interface BatchRowPayload {
  row_number: number;
  cells: string[];
  entry?: BatchEntryPayload;
  skip?: { reason: string; benign: boolean };
  decision?: "import" | "skip" | "import-as-new";
}

export interface BatchRowNote {
  rowNumber: number;
  warnings: string[];
}

export interface BatchBuild {
  rows: BatchRowPayload[];
  notes: BatchRowNote[];
  decimalSeparator: DecimalSeparator;
}

/** What the time columns say about their date order (shown before the trader declares it). */
export function timeColumnsDateOrder(table: CsvTable, mapping: ColumnMapping): ColumnDateOrder {
  const values: string[] = [];
  for (const row of table.rows) {
    values.push(cellAt(row, mapping.openTime), cellAt(row, mapping.closeTime));
  }
  return detectColumnDateOrder(values);
}

const round = (value: number, digits: number) => Number(value.toFixed(digits));

export const IMPORT_REVIEW =
  "Imported from a broker history export rather than logged at the time, so there is no " +
  "rule checklist and no adherence score for this trade.";

export function buildBatchRows(options: {
  table: CsvTable;
  mapping: ColumnMapping;
  dateOrder: CsvDateOrder;
  timeZoneKind: DeclaredZoneKind;
  timeZone: string;
  fileName: string;
  brokerName?: string;
}): BatchBuild {
  const { table, mapping, dateOrder, fileName } = options;
  const numeric = (
    ["entryPrice", "exitPrice", "stopPrice", "profit", "commission", "swap", "volume"] as const
  ).flatMap((field) =>
    table.rows.map((row) => cellAt(row, mapping[field])).filter((v) => v !== ""),
  );
  const decimalSeparator = detectDecimalSeparator(numeric);
  const num = (row: (typeof table.rows)[number], field: keyof ColumnMapping) =>
    parseNumber(cellAt(row, mapping[field]), decimalSeparator);

  const rows: BatchRowPayload[] = [];
  const notes: BatchRowNote[] = [];

  for (const row of table.rows) {
    const base = { row_number: row.line, cells: row.fields.map((cell) => cell ?? "") };
    const skip = (reason: string, benign = false) =>
      rows.push({ ...base, skip: { reason, benign } });

    const directionCell = cellAt(row, mapping.direction);
    if (isNonTradeRow(directionCell)) {
      skip(`Not a trade: the ${directionCell.toLowerCase()} line in your statement.`, true);
      continue;
    }
    const instrument = cellAt(row, mapping.symbol).trim().toUpperCase();
    if (instrument === "") {
      skip("No symbol in this row.");
      continue;
    }
    const direction = parseDirection(directionCell);
    if (!direction) {
      skip(
        directionCell === ""
          ? "No direction in this row."
          : `Could not read "${directionCell}" as a buy or a sell.`,
      );
      continue;
    }

    const openCell = cellAt(row, mapping.openTime);
    const closeCell = cellAt(row, mapping.closeTime);
    const open = openCell.trim() === "" ? undefined : parseWallClockCell(openCell, dateOrder);
    const close = closeCell.trim() === "" ? undefined : parseWallClockCell(closeCell, dateOrder);
    if (open && !open.ok) {
      skip(`Open time: ${open.reason}.`);
      continue;
    }
    if (close && !close.ok) {
      skip(`Close time: ${close.reason}.`);
      continue;
    }
    if (!open && !close) {
      skip("No open or close time in this row.");
      continue;
    }

    const entryPrice = num(row, "entryPrice");
    const exitPrice = num(row, "exitPrice");
    if (entryPrice === undefined || exitPrice === undefined) {
      skip(`Could not read the ${entryPrice === undefined ? "entry" : "exit"} price.`);
      continue;
    }
    const grossProfit = num(row, "profit");
    if (grossProfit === undefined) {
      skip("No readable profit in this row.");
      continue;
    }
    const pnl = round(grossProfit + (num(row, "commission") ?? 0) + (num(row, "swap") ?? 0), 2);

    const warnings: string[] = [];
    let stopPrice: number | null = num(row, "stopPrice") ?? null;
    let rMultiple = 0;
    if (stopPrice === 0) stopPrice = null;
    if (stopPrice !== null) {
      const risk = direction === "long" ? entryPrice - stopPrice : stopPrice - entryPrice;
      if (risk <= 0) {
        warnings.push(
          `The stop (${stopPrice}) is not on the loss side of the entry (${entryPrice}), so it is not ` +
            `recorded as this trade's initial stop and no R multiple is calculated.`,
        );
        stopPrice = null;
      } else {
        rMultiple = round(
          (direction === "long" ? exitPrice - entryPrice : entryPrice - exitPrice) / risk,
          3,
        );
      }
    }

    // The session label (the legacy field) comes from the open when there is one.
    const sessionLocal = open?.ok ? open : close!.ok ? close! : undefined;
    let sessionMs = sessionLocal ? (localTextToMs(sessionLocal.local) ?? 0) : 0;
    if (sessionLocal) {
      const resolved =
        sessionLocal.offsetSeconds !== null
          ? resolveLocalTime(sessionLocal.local, "source-offset", null, sessionLocal.offsetSeconds)
          : resolveLocalTime(sessionLocal.local, options.timeZoneKind, options.timeZone);
      if (resolved.ok) sessionMs = Date.parse(resolved.instant);
    }

    const ticketCell = cellAt(row, mapping.ticket).trim();
    const comment = cellAt(row, mapping.comment).trim();
    rows.push({
      ...base,
      entry: {
        instrument,
        direction,
        entry_price: entryPrice,
        exit_price: exitPrice,
        pnl,
        position_size: num(row, "volume") ?? 0,
        r_multiple: rMultiple,
        stop_price: stopPrice,
        session: primarySession(sessionMs),
        entered_local: open?.ok ? open.local : null,
        exited_local: close?.ok ? close.local : null,
        entered_offset_seconds: open?.ok ? open.offsetSeconds : null,
        exited_offset_seconds: close?.ok ? close.offsetSeconds : null,
        notes: [
          `Imported from ${fileName}${options.brokerName ? ` (${options.brokerName})` : ""}.`,
          ticketCell === "" ? "" : `Ticket ${ticketCell}.`,
          comment,
        ]
          .filter((part) => part !== "")
          .join(" "),
        ai_review: warnings.length ? `${IMPORT_REVIEW} ${warnings.join(" ")}` : IMPORT_REVIEW,
      },
    });
    if (warnings.length) notes.push({ rowNumber: row.line, warnings });
  }

  return { rows, notes, decimalSeparator };
}
