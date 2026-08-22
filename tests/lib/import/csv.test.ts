/**
 * The hand-written CSV reader in `src/lib/import/csv.ts`.
 *
 * WHY THIS IS HAND-WRITTEN AND WHY IT NEEDS TESTS
 * A broker statement is not a well-formed CSV. MT4 writes a title line above the
 * table, repeats the header "Price" twice, ends its balance rows early, and — if the
 * trader picked the wrong menu item — hands you an HTML file with a `.csv`
 * extension. A European MT5 build writes `1,50` for one and a half and separates
 * fields with semicolons. Excel prepends `sep=;`. Index names contain a bare inch
 * mark (`US 30"`).
 *
 * Every one of those is a shape a naive `text.split(",")` gets wrong, and the way it
 * gets them wrong is the dangerous part: it does not throw, it produces plausible
 * rows. A field split on a quoted comma shifts every column after it by one, so the
 * commission column is read as the profit column and the trader's equity curve is
 * simply a different account's. So the reader's job is to be right or to refuse, and
 * these tests are the record of which shapes it is right about.
 *
 * The fixtures below are real broker header rows and real value formats, not
 * invented ones. Where a case looks arbitrary the comment names the broker or the
 * failure mode it stands for.
 */

import { describe, expect, test } from "bun:test";

import {
  cellAt,
  columnsFrom,
  type CsvRecord,
  type CsvTable,
  detectDelimiter,
  parseDelimited,
  readCsv,
  stripBom,
} from "../../../src/lib/import/csv.ts";

/**
 * The parsed table, or a failure naming the reader's own error.
 *
 * A fixture that does not parse is a broken fixture rather than a failing
 * behaviour, and failing here says so — otherwise every assertion below quietly
 * reads `undefined` and the test passes for the wrong reason.
 */
function tableOf(raw: string): CsvTable {
  const read = readCsv(raw);
  if (!read.ok) throw new Error(`fixture did not parse: ${read.error}`);
  return read.table;
}

/** The rejection message, or a failure saying the file was wrongly accepted. */
function rejection(raw: string): string {
  const read = readCsv(raw);
  if (read.ok) {
    throw new Error(`expected a rejection, got ${read.table.rows.length} row(s)`);
  }
  return read.error;
}

/** `records[index]`, checked, so a missing record fails here and not three lines on. */
function recordAt(records: CsvRecord[], index: number): CsvRecord {
  const record = records[index];
  if (!record) throw new Error(`expected a record at index ${index}, got ${records.length}`);
  return record;
}

describe("parseDelimited — quoting", () => {
  test("keeps a delimiter that sits inside quotes in one field", () => {
    // The single most damaging failure in the whole importer. A symbol or comment
    // field containing a comma ("EURUSD, partial close") splits into two cells and
    // shifts every column to its right by one, so profit is read out of the swap
    // column. Nothing errors; the numbers are just someone else's.
    const rows = parseDelimited('a,"b,c",d\n1,"2,3",4', ",");
    expect(recordAt(rows, 0).fields).toEqual(["a", "b,c", "d"]);
    // Asserted on the second row too, because a quote state left open after record
    // one would swallow the rest of the file instead of failing.
    expect(recordAt(rows, 1).fields).toEqual(["1", "2,3", "4"]);
  });

  test("reads a doubled quote as one literal quote", () => {
    // RFC 4180 escaping, which is what Excel emits when a trader edits the export
    // and re-saves it.
    const rows = parseDelimited('a,"say ""hi""",c', ",");
    expect(recordAt(rows, 0).fields).toEqual(["a", 'say "hi"', "c"]);
  });

  test("does not treat a quote in the middle of a field as an opener", () => {
    // Index CFDs are named `US 30"`, `GER 40"`. A parser that only checks for a
    // quote character rather than for a quote at the start of a field treats that
    // inch mark as opening a quoted region and consumes the remainder of the file
    // into one cell.
    const rows = parseDelimited('1,US 30",2', ",");
    expect(recordAt(rows, 0).fields).toEqual(["1", 'US 30"', "2"]);
  });

  test("opens a quote that is preceded by padding", () => {
    // Some exports pad cells for column alignment. The quote still governs the
    // field, so the embedded delimiter must still be protected.
    const rows = parseDelimited('a,  "b,c"  ,d', ",");
    expect(recordAt(rows, 0).fields).toEqual(["a", "b,c", "d"]);
  });
});

describe("parseDelimited — record boundaries", () => {
  test("splits on CRLF, on a bare LF and on a bare CR", () => {
    // MT4 on Windows writes CRLF; a file that has been through a Mac-era tool can
    // arrive with bare CRs. Treating CRLF as two breaks would insert a blank record
    // between every trade.
    expect(parseDelimited("a,b\r\nc,d", ",")).toHaveLength(2);
    expect(parseDelimited("a,b\rc,d", ",")).toHaveLength(2);
    expect(parseDelimited("a,b\nc,d", ",")).toHaveLength(2);
  });

  test("does not split on a newline inside a quoted field", () => {
    // Traders paste multi-line comments into the broker's comment field, and MT5
    // preserves them. Splitting there produces a truncated trade plus a garbage row.
    const rows = parseDelimited('a,"line1\nline2",c\nx,y,z', ",");
    expect(rows).toHaveLength(2);
    expect(recordAt(rows, 0).fields[1]).toBe("line1\nline2");
  });

  test("reports the file line each record actually starts on", () => {
    // This is why `line` is stored per record instead of being derived from the
    // record's position. Record two below is on file line 3, because record one
    // spans two lines. Every skip reason and every warning quotes this number, and
    // it has to be the line the trader will find when they open the file.
    const rows = parseDelimited('a,"line1\nline2",c\nx,y,z', ",");
    expect(recordAt(rows, 1).line).toBe(3);
  });

  test("keeps the last record when the file has no final newline", () => {
    expect(parseDelimited("a,b\n1,2", ",")).toHaveLength(2);
  });

  test("ignores a trailing newline and any blank lines", () => {
    // Almost every export ends with a newline, and MT4 separates its trade block
    // from its summary block with blank lines. Neither is a trade.
    expect(parseDelimited("a,b\n1,2\n", ",")).toHaveLength(2);
    expect(parseDelimited("a,b\n\n\n1,2\n\n", ",")).toHaveLength(2);
  });

  test("keeps a row whose trailing delimiter leaves an empty last cell", () => {
    // European exports commonly terminate each line with the delimiter. The empty
    // cell it implies is real; dropping the row because its last cell is blank would
    // drop every trade in the file.
    expect(parseDelimited("a;b;\n1;2;\n", ";")).toHaveLength(2);
  });
});

describe("the byte-order mark", () => {
  test("strips a UTF-8 BOM", () => {
    expect(stripBom("﻿Ticket").startsWith("Ticket")).toBe(true);
  });

  test("leaves the first header name clean after a BOM", () => {
    // Excel writes a BOM when saving as "CSV UTF-8". Left in place it makes the
    // first header U+FEFF followed by `Ticket`, which matches no broker profile,
    // so column auto-detection silently fails on the ticket column of every
    // Excel-touched file.
    expect(tableOf("﻿Ticket,Symbol\n1,EURUSD").columns[0]?.name).toBe("Ticket");
  });
});

describe("detectDelimiter", () => {
  test("prefers the semicolon over the decimal comma in a European export", () => {
    // The case that motivates counting delimiters per line rather than in total: a
    // German MT5 build writes `1,50` for one and a half, so this file contains three
    // commas and three semicolons. Choosing the comma splits every price in half.
    const euro = "Ticket;Symbol;Profit\n1;EURUSD;1,50\n2;GBPUSD;-2,25\n3;USDJPY;0,80";
    expect(detectDelimiter(euro)).toBe(";");
  });

  test("reads a plain comma file as comma-delimited", () => {
    expect(detectDelimiter("a,b,c\n1,2,3\n4,5,6")).toBe(",");
  });

  test("reads a tab-separated export as tab-delimited", () => {
    // cTrader and several prop-firm dashboards export TSV under a .csv name.
    expect(detectDelimiter("a\tb\tc\n1\t2\t3\n4\t5\t6")).toBe("\t");
  });
});

describe("readCsv — Excel's sep= hint", () => {
  test("consumes the hint line instead of reading it as the header", () => {
    // Excel writes `sep=;` as line one so that it reopens its own export correctly.
    // Read as a header it produces a one-column table called "sep=;" and no trades.
    const table = tableOf("sep=;\r\nTicket;Symbol\r\n1;EURUSD");
    expect(table.columns).toHaveLength(2);
    expect(table.delimiter).toBe(";");
    expect(table.columns[0]?.name).toBe("Ticket");
  });
});

describe("columnsFrom — duplicate headers", () => {
  test("disambiguates repeated header names by column position", () => {
    // An MT4 statement has two columns called "Price": the open and the close. MT5
    // has two "Price" and two "Time". Anything keyed by header name maps both to
    // whichever it saw last, which imports the closing price as the entry price for
    // every trade in the file — a whole account of zero-move trades.
    const cols = columnsFrom({ fields: ["Ticket", "Price", "Size", "Price"], line: 1 });
    expect(cols[1]?.label).toBe("Price (column 2)");
    expect(cols[3]?.label).toBe("Price (column 4)");
    // A name that appears once is left as the trader wrote it; the suffix is noise
    // in the mapping UI unless it is earning its place.
    expect(cols[0]?.label).toBe("Ticket");
    // The index stays the identity of a column regardless of the label, because the
    // label is for humans and the index is what the mapping stores.
    expect([cols[1]?.index, cols[3]?.index]).toEqual([1, 3]);
  });
});

describe("readCsv — a preamble above the table", () => {
  test("finds the header below a statement title line", () => {
    // Every MT4 "Save as Report" export begins with the account line and a blank
    // line. Taking line 1 as the header yields a single column called "Statement for
    // account 12345" and zero importable trades.
    const mt = [
      "Statement for account 12345",
      "",
      "Ticket,Open Time,Type,Size,Symbol,Profit",
      "1,2026.08.21 14:30:00,buy,0.10,EURUSD,12.50",
    ].join("\r\n");
    const table = tableOf(mt);

    expect(table.columns).toHaveLength(6);
    // Reported, not assumed: the trader sees "header found on line 3" and can tell
    // at a glance whether the reader picked the right row.
    expect(table.headerLine).toBe(3);
    expect(table.rows).toHaveLength(1);
    // The skipped lines are surfaced rather than discarded, so a misidentified
    // header shows up as "here is what I ignored" instead of as missing trades.
    expect(table.preamble).toHaveLength(1);
  });
});

describe("readCsv — short rows", () => {
  test("keeps a row with fewer cells than the header", () => {
    // MT4 writes balance, credit and comment lines with far fewer columns than the
    // trade lines above them. Dropping short rows at the reader would mean the
    // importer could never explain to the trader why its count differs from the
    // file's line count; they are dropped later, by name, with a reason.
    const table = tableOf("Ticket,Type,Size,Symbol,Profit\n1,buy,0.10,EURUSD,12.50\n2,balance");
    expect(table.rows).toHaveLength(2);
    expect(cellAt(recordAt(table.rows, 1), 4)).toBe("");
  });

  test("cellAt reads a missing cell as an empty string, never as undefined", () => {
    // With `noUncheckedIndexedAccess` on, `row.fields[4]` is `string | undefined`.
    // The honest resolution is an empty cell that fails validation with "no value in
    // column X" rather than a non-null assertion that turns a truncated row into
    // `NaN` and then into a breakeven trade on the equity curve.
    const table = tableOf("Ticket,Type,Size,Symbol,Profit\n1,buy,0.10,EURUSD,12.50\n2,balance");
    expect(cellAt(recordAt(table.rows, 1), 1)).toBe("balance");
    expect(cellAt(recordAt(table.rows, 0), 99)).toBe("");
    // `undefined` is what an unmapped column reads as, and every caller passes
    // `mapping[field]` straight in, so this is the common path and not an edge case.
    expect(cellAt(recordAt(table.rows, 0), undefined)).toBe("");
  });
});

describe("readCsv — whitespace", () => {
  test("trims headers and cells", () => {
    // Padded columns are normal in exports meant to be read in a text editor. An
    // untrimmed header matches no broker profile and an untrimmed number parses as
    // NaN under a strict numeric read.
    const table = tableOf("  Ticket , Profit \n  1 ,  12.50  ");
    expect(table.columns[0]?.name).toBe("Ticket");
    expect(table.rows[0]?.fields[1]).toBe("12.50");
  });
});

describe("readCsv — the refusals a trader has to be told about", () => {
  test("rejects a file with nothing in it", () => {
    expect(readCsv("   ").ok).toBe(false);
  });

  test("rejects an MT4 HTML statement and names the fix", () => {
    // The most common wrong upload by a wide margin: MetaTrader's default "Save as
    // Report" writes HTML, not CSV, and the trader has no reason to know that. A
    // generic "could not read this file" leaves them stuck, so the message has to
    // say both that CSV is wanted and where in MetaTrader to get it.
    const error = rejection("<!DOCTYPE html>\n<html><table><tr><td>1</td></tr></table></html>");
    expect(error).toMatch(/CSV/);
    expect(error).toMatch(/MetaTrader/i);
  });

  test("rejects a file with headers but no data rows", () => {
    // A filtered export where the date range caught no trades. Accepting it would
    // show a preview of zero trades and an approve button, which reads as a bug in
    // the importer rather than as an empty file.
    expect(readCsv("Ticket,Symbol,Profit").ok).toBe(false);
  });
});
