/**
 * A delimited-text reader for broker trade exports.
 *
 * Hand-written rather than taken from npm because the job is narrow — one pass
 * over a string the browser already holds in memory — and because the cases that
 * actually break a trade import (a UTF-8 BOM, CRLF line endings, a semicolon
 * delimiter, two columns both called "Price") are things a general-purpose parser
 * still has to be configured for. `text.split(",")` is what this replaces: it
 * destroys any field containing a comma, which for a broker export means the
 * symbol column of anything quoted and every comment field a trader has typed.
 *
 * Nothing here interprets a value. Cells come back as trimmed strings and the
 * coercion into dates, numbers and directions happens in `tradeImport.ts`, where a
 * value that cannot be read becomes a visible per-row error instead of a zero.
 */

/**
 * The separators worth guessing between.
 *
 * Semicolon and tab are not exotic: a European broker export uses a comma as the
 * decimal separator, so it cannot also use one between fields, and MT4/MT5 offer
 * tab-separated output directly.
 */
export const CSV_DELIMITERS = [",", ";", "\t", "|"] as const;

export type CsvDelimiter = (typeof CSV_DELIMITERS)[number];

/** Human name for a delimiter, for telling the trader what was detected. */
export const DELIMITER_LABELS: Record<CsvDelimiter, string> = {
  ",": "comma",
  ";": "semicolon",
  "\t": "tab",
  "|": "pipe",
};

export interface CsvRecord {
  /** Cells in file order, trimmed. May be shorter than the header — see `cellAt`. */
  fields: string[];
  /**
   * 1-based line in the uploaded file where this record starts.
   *
   * Kept per record rather than derived from the record's position because a
   * quoted field may contain newlines, so record 40 is not necessarily on line 41.
   * Every error the trader sees quotes this number, so it has to be the line they
   * will find if they open the file in a spreadsheet.
   */
  line: number;
}

export interface CsvColumn {
  /** Position in the row. The identity of a column, because names are not unique. */
  index: number;
  /** The header text as written in the file. */
  name: string;
  /**
   * Name for display, disambiguated when the file repeats a header.
   *
   * An MT4 statement has two columns called "Price" (open and close) and an MT5
   * statement has two called "Time" and two called "Price". Anything that keys a
   * mapping by header name silently maps both to whichever it saw last, which
   * imports the closing price as the entry price for the whole file.
   */
  label: string;
}

export interface CsvTable {
  delimiter: CsvDelimiter;
  columns: CsvColumn[];
  rows: CsvRecord[];
  /** 1-based line the header was found on. */
  headerLine: number;
  /**
   * Lines above the header that were not part of the table.
   *
   * Reported rather than dropped silently, so a trader whose header was
   * misidentified can see what this skipped instead of wondering where their
   * first trades went.
   */
  preamble: string[];
}

export type CsvReadResult = { ok: true; table: CsvTable } | { ok: false; error: string };

/**
 * A cell from a row that may be short.
 *
 * Broker exports do end rows early — MT4 writes balance, credit and comment lines
 * with fewer columns than the trade lines above them. With
 * `noUncheckedIndexedAccess` on, `row.fields[7]` is `string | undefined`, and the
 * honest resolution is an empty cell that fails validation with "no value in
 * column X", not a non-null assertion that turns a truncated row into `NaN`.
 */
export function cellAt(record: CsvRecord, index: number | undefined): string {
  if (index === undefined) return "";
  return record.fields[index] ?? "";
}

/**
 * Removes the UTF-8 byte order mark.
 *
 * MT4 and MT5 both write one. Left in place it becomes part of the first header
 * name, so a file whose first column is "Ticket" arrives as U+FEFF followed by
 * "Ticket", which matches no broker profile — the import appears to fail at
 * column detection for a reason nothing on screen could explain.
 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * RFC 4180-shaped scan: quoted fields, `""` for a literal quote, and CR, LF or
 * CRLF as the record separator.
 *
 * Line endings are not normalised up front on purpose. Rewriting every `\r\n` in
 * a multi-megabyte export allocates a second copy of the whole file, and a lone
 * `\r` inside a quoted field would be rewritten with it.
 */
export function parseDelimited(text: string, delimiter: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let recordLine = 1;

  /**
   * A record of nothing but empty cells is dropped rather than reported as a bad
   * row. Exports routinely end with a blank line, and a European export that
   * terminates every row with its delimiter produces a trailing empty cell on a
   * blank line — neither is a trade, and neither is a problem worth telling the
   * trader about.
   */
  const endRecord = () => {
    fields.push(field);
    field = "";
    if (fields.some((value) => value !== "")) records.push({ fields, line: recordLine });
    fields = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    // charAt rather than indexing: it is typed `string`, so the parser reads
    // without a non-null assertion on every character.
    const char = text.charAt(i);

    if (quoted) {
      if (char === '"') {
        if (text.charAt(i + 1) === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
        continue;
      }
      // A newline inside quotes belongs to the value, but still advances the line
      // count so later rows report the line the trader will actually see.
      if (char === "\n") line += 1;
      field += char;
      continue;
    }

    // A quote only opens a quoted field at the start of one. Mid-field it is a
    // literal, which is how an inch mark in `US 30"` or a stray quote in a
    // hand-typed comment survives instead of swallowing the rest of the file.
    if (char === '"' && field.trim() === "") {
      quoted = true;
      field = "";
      continue;
    }

    if (char === delimiter) {
      fields.push(field);
      field = "";
      continue;
    }

    if (char === "\r") {
      if (text.charAt(i + 1) === "\n") i += 1;
      endRecord();
      line += 1;
      recordLine = line;
      continue;
    }

    if (char === "\n") {
      endRecord();
      line += 1;
      recordLine = line;
      continue;
    }

    field += char;
  }

  // A file that does not end in a newline still has a last record.
  if (field !== "" || fields.length > 0) endRecord();

  return records.map((record) => ({
    // Broker exports pad columns to align them, so a header arrives as " Profit "
    // and a price as "  1.0850". Trimming here means every consumer compares
    // values rather than whitespace.
    fields: record.fields.map((value) => value.trim()),
    line: record.line,
  }));
}

/**
 * How plausible `delimiter` is as this file's separator.
 *
 * Column count alone picks the wrong answer on a semicolon-delimited European
 * export, where splitting on the comma decimal separator still yields several
 * fields per row. Consistency is the signal that distinguishes them: the real
 * delimiter produces the same field count on every row, an accidental one does
 * not, so consistency is weighted above width.
 */
function scoreDelimiter(sample: string, delimiter: CsvDelimiter): number {
  const records = parseDelimited(sample, delimiter).slice(0, 20);
  if (records.length === 0) return 0;

  const counts = records.map((record) => record.fields.length);
  const widest = Math.max(...counts);
  if (widest < 2) return 0;

  const agreeing = counts.filter((count) => count === widest).length;
  const consistency = agreeing / counts.length;
  return widest * consistency * consistency;
}

/**
 * Guesses the field separator, so the trader is never asked a question the file
 * already answers.
 */
export function detectDelimiter(text: string): CsvDelimiter {
  // 64 KB is far more than enough rows to judge by, and avoids walking a
  // multi-megabyte export once per candidate delimiter.
  const sample = text.slice(0, 65536);

  let best: CsvDelimiter = ",";
  let bestScore = 0;
  for (const candidate of CSV_DELIMITERS) {
    const score = scoreDelimiter(sample, candidate);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Builds display labels, appending the column position wherever the file reuses a
 * header name so the mapping step can tell the trader's two "Price" columns apart.
 */
export function columnsFrom(header: CsvRecord): CsvColumn[] {
  const occurrences = new Map<string, number>();
  for (const name of header.fields) {
    occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
  }

  return header.fields.map((name, index) => {
    const shown = name === "" ? `Column ${index + 1}` : name;
    const repeated = (occurrences.get(name) ?? 0) > 1;
    return {
      index,
      name,
      label: repeated ? `${shown} (column ${index + 1})` : shown,
    };
  });
}

/** `sep=;` on the first line — what Excel writes, and what it expects back. */
const EXCEL_SEPARATOR_HINT = /^sep=(.)$/i;

/**
 * Finds the header row by the width the file mostly agrees on.
 *
 * "The first row with two or more cells" is the obvious rule and it is wrong on the
 * exports it matters for. An MT5 CSV report opens with lines like
 * `Account: 12345678 (USD, Broker-Demo, Hedge)` — a title containing commas, which
 * under that rule becomes a three-column header, so no broker profile matches and
 * every trade in the file is rejected for having no symbol.
 *
 * The table is instead whatever width most records share, because data rows
 * outnumber preamble lines in any real export, and the header is the first record
 * that wide. On a tie the wider count wins: a table has more columns than a title.
 */
function findHeaderIndex(records: CsvRecord[]): number {
  const widths = new Map<number, number>();
  for (const record of records) {
    widths.set(record.fields.length, (widths.get(record.fields.length) ?? 0) + 1);
  }

  let tableWidth = 0;
  let bestCount = 0;
  for (const [width, count] of widths) {
    if (width < 2) continue;
    if (count > bestCount || (count === bestCount && width > tableWidth)) {
      tableWidth = width;
      bestCount = count;
    }
  }

  if (tableWidth === 0) {
    // Nothing in the file has two columns. Reported by the caller rather than
    // guessed at.
    return -1;
  }

  return records.findIndex((record) => record.fields.length === tableWidth);
}

/**
 * Reads an uploaded export into a header and rows.
 *
 * Returns a result rather than throwing because every failure here is something
 * the trader has to be told in the page: a file that is not a CSV at all, or one
 * with a header and nothing under it.
 */
export function readCsv(raw: string, forcedDelimiter?: CsvDelimiter): CsvReadResult {
  let text = stripBom(raw);
  if (text.trim() === "") return { ok: false, error: "That file is empty." };

  // MT4's "Save as Report" produces HTML, not CSV, and it is the export most
  // traders reach for first. Parsed as delimited text it yields one enormous
  // unusable column, so it is worth naming the actual problem.
  if (/^\s*<(!doctype|html|table)/i.test(text)) {
    return {
      ok: false,
      error:
        "That looks like an HTML statement rather than a CSV. In MetaTrader, right-click the " +
        "history tab and choose the CSV or report-with-comma-separated-values option, or open " +
        "the HTML file in a spreadsheet and save it as CSV.",
    };
  }

  let delimiter: CsvDelimiter | undefined = forcedDelimiter;

  const firstLine = text.slice(0, text.search(/\r|\n|$/));
  const hint = EXCEL_SEPARATOR_HINT.exec(firstLine.trim());
  if (hint) {
    const declared = hint[1];
    // The declaration is dropped either way: it is a directive to Excel, not a
    // header, and leaving it in would be read as a one-column table.
    text = text.slice(firstLine.length).replace(/^\r?\n/, "");
    if (!delimiter) {
      const known = CSV_DELIMITERS.find((candidate) => candidate === declared);
      delimiter = known ?? detectDelimiter(text);
    }
  }

  delimiter ??= detectDelimiter(text);

  const records = parseDelimited(text, delimiter);

  // Statements often open with a title line or an account summary above the table.
  const headerIndex = findHeaderIndex(records);
  if (headerIndex === -1) {
    return {
      ok: false,
      error:
        "No table was found in that file — nothing in it has two or more columns. Check that " +
        "you exported trade history rather than a summary.",
    };
  }

  const header = records[headerIndex];
  if (!header) {
    return { ok: false, error: "No table was found in that file." };
  }

  const rows = records.slice(headerIndex + 1);
  if (rows.length === 0) {
    return {
      ok: false,
      error: "That file has column headers but no rows underneath them.",
    };
  }

  return {
    ok: true,
    table: {
      delimiter,
      columns: columnsFrom(header),
      rows,
      headerLine: header.line,
      preamble: records.slice(0, headerIndex).map((record) => record.fields.join(" ")),
    },
  };
}
