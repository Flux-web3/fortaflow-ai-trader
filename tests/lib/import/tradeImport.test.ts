/**
 * The coercion layer in `src/lib/import/tradeImport.ts`.
 *
 * WHAT THIS MODULE IS DEFENDING AGAINST
 * `csv.ts` hands over trimmed strings and refuses to interpret any of them. This is
 * where they become a trade, and the failure mode worth designing tests around is not
 * a crash — it is a zero. `Number("1,50")` is `NaN`, `Number("")` is `0`, and a `0`
 * placed in `pnl` survives every validation, lands in the database, and reads as a
 * genuine breakeven trade on the equity curve for the rest of that account's life.
 * `Date.UTC(2026, 3, 31)` does not reject the 31st of April, it silently returns the
 * 1st of May. Each of those is a wrong number a trader would act on, printed with the
 * same confidence as a right one.
 *
 * So almost every assertion below is one of two shapes: "this ambiguous input reads
 * the way the broker meant it", or "this unreadable input becomes a visible skipped
 * row rather than a zero".
 *
 * WHY THE DETECTION FUNCTIONS TAKE A WHOLE COLUMN
 * `1.250` is one and a quarter to a German broker and one thousand two hundred and
 * fifty to a British one, and `03/04/2026` is the 3rd of April or the 4th of March.
 * Neither is decidable from the cell. Both are decidable from the column, because one
 * file is internally consistent — so the tests for `detectDecimalSeparator` and
 * `detectDateOrder` are tests of an aggregate decision, and the per-cell parsers are
 * tested with that decision handed to them.
 *
 * The fixtures are real export shapes. The MT4 statement below is the column order an
 * MT4 "Save as Report" actually writes, including its two columns both called
 * "Price", its `S / L` spelling, and its trailing balance row.
 */

import { describe, expect, test } from "bun:test";

import { detectMapping } from "../../../src/lib/import/brokers.ts";
import { readCsv } from "../../../src/lib/import/csv.ts";
import { primarySession } from "../../../src/lib/backtest/rules.ts";
import {
  buildImportPreview,
  type DateOrder,
  type DateOrderChoice,
  detectDateOrder,
  detectDecimalSeparator,
  type ImportPreview,
  importedReview,
  isNonTradeRow,
  parseDirection,
  parseNumber,
  parseTimestamp,
} from "../../../src/lib/import/tradeImport.ts";
import type { JournalEntry } from "../../../src/lib/types/index.ts";

/**
 * Runs a fixture through the whole pipeline the page uses: read, detect columns,
 * build the preview.
 *
 * Deliberately not stubbing the mapping step. A hand-written `ColumnMapping` would
 * test this module against column indices no broker writes, and the interesting bugs
 * live in the seam — an MT4 statement's entry and exit prices are only distinguished
 * by `detectMapping` claiming columns left to right, and a mapping written by hand
 * here would hide it.
 */
function previewOf(
  lines: string[],
  options: { dateOrder?: DateOrderChoice; existing?: JournalEntry[]; newline?: string } = {},
): ImportPreview {
  const read = readCsv(lines.join(options.newline ?? "\n"));
  if (!read.ok) throw new Error(`fixture did not parse: ${read.error}`);

  const { mapping, profile } = detectMapping(read.table.columns);
  return buildImportPreview({
    table: read.table,
    mapping,
    fileName: "statement.csv",
    ...(profile ? { brokerName: profile.name } : {}),
    ...(options.dateOrder === undefined ? {} : { dateOrder: options.dateOrder }),
    ...(options.existing === undefined ? {} : { existing: options.existing }),
  });
}

/** Every note joined, for asserting that a disclosure was made without pinning its position. */
const notes = (preview: ImportPreview) => preview.notes.join(" ");

describe("detectDecimalSeparator — decided from the whole column", () => {
  const cases: Array<[string, string[], "dot" | "comma"]> = [
    // A value containing both characters settles the question outright: whichever
    // comes last is the decimal point, because grouping never follows the decimal.
    ["both characters present, dot last", ["1,250.75"], "dot"],
    ["both characters present, comma last", ["1.250,75"], "comma"],
    // A character appearing twice in one number is grouping it. No number has two
    // decimal points.
    ["a repeated comma is grouping", ["1,250,000"], "dot"],
    ["a repeated dot is grouping", ["1.250.000"], "comma"],
    // A five-decimal FX price. Nothing groups digits in fives.
    ["comma with five digits after it", ["1,08525"], "comma"],
    ["dot with five digits after it", ["1.08525"], "dot"],
    // The trap. "12,50" is a European twelve and a half; two digits is not a
    // thousands group, and reading it as one turns €12.50 into €1,250.
    ["comma with two digits after it", ["12,50", "-3,25"], "comma"],
    ["commas that all group by three", ["1,250", "12,500"], "dot"],
    ["no separators at all", ["120", "35"], "dot"],
    ["an empty column", [], "dot"],
    // Why this is decided per file rather than per column: the profit column alone is
    // undecidable, the price column next to it is not, and they are the same file.
    ["a price column decides for an ambiguous profit column", ["1,08525", "12,50"], "comma"],
  ];

  for (const [name, values, expected] of cases) {
    test(name, () => {
      expect(detectDecimalSeparator(values)).toBe(expected);
    });
  }
});

describe("parseNumber", () => {
  const cases: Array<[string, string, "dot" | "comma", number | undefined]> = [
    ["a plain price", "1.0850", "dot", 1.085],
    ["a negative", "-12.50", "dot", -12.5],
    ["a leading plus, which MT5 writes on profits", "+12.50", "dot", 12.5],
    ["thousands separators stripped", "1,250.75", "dot", 1250.75],
    ["a comma-locale amount", "1.250,75", "comma", 1250.75],
    ["a comma-locale amount with no grouping", "12,50", "comma", 12.5],
    ["a currency symbol", "$1,250.75", "dot", 1250.75],
    // Brokers group with a space, and often with a non-breaking one.
    ["a thousands space", "1 250.75", "dot", 1250.75],
    // Accounting parentheses. Read as a positive, this turns a loss into a win — the
    // single most consequential misread in the file.
    ["a parenthesised loss is negative", "(12.50)", "dot", -12.5],
    ["a parenthesised loss with a currency symbol", "($1,250.75)", "dot", -1250.75],
    // The four that must be undefined rather than 0. `Number("")` is 0, which is how
    // an empty profit cell becomes a breakeven trade nobody ever took.
    ["an empty cell is undefined, not 0", "", "dot", undefined],
    ["a dash placeholder is undefined", "-", "dot", undefined],
    ["text is undefined", "n/a", "dot", undefined],
    // And the converse: a real zero must survive, because a genuine breakeven exists.
    ["a real zero is 0, not undefined", "0.00", "dot", 0],
    ["a bare leading dot", ".85", "dot", 0.85],
  ];

  for (const [name, raw, separator, expected] of cases) {
    test(name, () => {
      expect(parseNumber(raw, separator)).toBe(expected);
    });
  }
});

describe("detectDateOrder — decided from the whole column", () => {
  const cases: Array<[string, string[], DateOrder]> = [
    ["a 13 in the first slot proves day-first", ["13/04/2026", "01/02/2026"], "dmy"],
    ["a 13 in the second slot proves month-first", ["04/13/2026"], "mdy"],
    // Reported rather than guessed at. The caller decides what to do with it, and
    // `buildImportPreview` discloses the reading it used.
    ["no evidence is reported as ambiguous", ["03/04/2026"], "ambiguous"],
    ["contradictory evidence is ambiguous", ["13/04/2026", "04/13/2026"], "ambiguous"],
    // MetaTrader leads with the year, so it never needs disambiguating and casts no
    // vote either way.
    ["year-first columns give no vote", ["2026.08.21 14:30:00"], "ambiguous"],
  ];

  for (const [name, values, expected] of cases) {
    test(name, () => {
      expect(detectDateOrder(values)).toBe(expected);
    });
  }
});

describe("parseTimestamp", () => {
  const cases: Array<[string, string, DateOrder, string | undefined]> = [
    ["the MT4/MT5 format", "2026.08.21 14:30:00", "dmy", "2026-08-21T14:30:00.000Z"],
    ["ISO", "2026-08-21T14:30:00Z", "dmy", "2026-08-21T14:30:00.000Z"],
    ["ISO with a space instead of a T", "2026-08-21 14:30", "dmy", "2026-08-21T14:30:00.000Z"],
    ["cTrader's milliseconds", "21/08/2026 14:30:15.250", "dmy", "2026-08-21T14:30:15.250Z"],
    ["the same shape read month-first", "08/21/2026 14:30", "mdy", "2026-08-21T14:30:00.000Z"],
    // The whole reason the order is decided file-wide: one cell, two valid readings,
    // four weeks apart.
    ["an ambiguous cell read as dmy", "03/04/2026", "dmy", "2026-04-03T00:00:00.000Z"],
    ["an ambiguous cell read as mdy", "03/04/2026", "mdy", "2026-03-04T00:00:00.000Z"],
    // Even with the file undecided, a value over 12 can only be a day.
    ["an undecided file still reads a 13th", "13/04/2026", "ambiguous", "2026-04-13T00:00:00.000Z"],
    ["a date with no time", "2026.08.21", "dmy", "2026-08-21T00:00:00.000Z"],
    ["a two-digit year", "21/08/26", "dmy", "2026-08-21T00:00:00.000Z"],
    ["a dot-separated day-first date", "21.08.2026 14:30", "dmy", "2026-08-21T14:30:00.000Z"],
    ["an empty cell", "", "dmy", undefined],
    ["a word from a non-trade row", "balance", "dmy", undefined],
    // `Date.UTC(2026, 3, 31)` rolls to the 1st of May rather than rejecting. A rolled
    // date is worse than no date: it is plausible, so nothing downstream questions it.
    ["an impossible day is rejected, not rolled forward", "31/04/2026", "dmy", undefined],
    ["month 13 is rejected", "2026.13.01", "dmy", undefined],
    ["hour 25 is rejected", "2026.08.21 25:00", "dmy", undefined],
  ];

  for (const [name, raw, order, expected] of cases) {
    test(name, () => {
      expect(parseTimestamp(raw, order)).toBe(expected);
    });
  }

  test("a two-digit year keeps its time of day", () => {
    expect(parseTimestamp("21/08/26 09:15", "dmy")).toBe("2026-08-21T09:15:00.000Z");
  });
});

describe("parseDirection", () => {
  const cases: Array<[string, string, "long" | "short" | undefined]> = [
    ["buy", "buy", "long"],
    ["Sell, however the broker cased it", "Sell", "short"],
    // A filled pending order is still a trade, and its type cell still says which way.
    ["buy limit is still long", "buy limit", "long"],
    ["sell stop is still short", "sell stop", "short"],
    // MT's numeric order types. 0 and 1 are the market ones.
    ["MetaTrader's numeric 0 is a buy", "0", "long"],
    ["MetaTrader's numeric 1 is a sell", "1", "short"],
    // Refused rather than defaulted to long. A misread direction inverts the R
    // multiple and mislabels the trade for good.
    ["an unrecognised token is undefined", "hedge", undefined],
  ];

  for (const [name, raw, expected] of cases) {
    test(name, () => {
      expect(parseDirection(raw)).toBe(expected);
    });
  }
});

describe("isNonTradeRow", () => {
  // These rows are in every MT4 statement and are not errors. Reporting them as
  // unreadable trades would bury the rows that genuinely are.
  test("a balance line is a non-trade row", () => {
    expect(isNonTradeRow("Balance")).toBe(true);
  });
  test("a deposit is a non-trade row", () => {
    expect(isNonTradeRow("deposit")).toBe(true);
  });
  test("a buy is not", () => {
    expect(isNonTradeRow("buy")).toBe(false);
  });
});

describe("a whole MT4 statement, end to end", () => {
  /**
   * The column order MT4's report writes, verbatim — including the title line above
   * the table, the two columns both named "Price", the spaced `S / L`, and the
   * trailing balance row with most of its cells missing.
   */
  const MT4 = [
    "Statement: 12345678, Demo Account, FXBroker-Demo",
    "",
    "Ticket,Open Time,Type,Size,Item,Price,S / L,T / P,Close Time,Price,Commission,Taxes,Swap,Profit",
    "5001,2026.08.03 08:12:04,buy,0.50,EURUSD,1.08200,1.07900,1.08800,2026.08.03 11:47:31,1.08650,-2.50,0.00,-0.35,225.00",
    "5002,2026.08.04 13:05:00,sell,0.30,XAUUSD,2410.50,2415.50,2400.00,2026.08.04 15:20:11,2413.20,-1.80,0.00,0.00,-81.00",
    "5003,2026.08.05 09:00:00,buy,0.10,GBPUSD,1.27500,0.00000,0.00000,2026.08.05 09:45:00,1.27600,-0.50,0.00,0.00,10.00",
    "5004,2026.08.06 00:00:00,balance,,,,,,,,,,,500.00",
  ];

  // CRLF, which is what MT4 writes on Windows. Kept in the fixture because a reader
  // that normalises line endings up front would pass either way and this one does not.
  const preview = previewOf(MT4, { newline: "\r\n" });

  test("the profile is recognised as MT4", () => {
    const read = readCsv(MT4.join("\r\n"));
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(detectMapping(read.table.columns).profile?.id).toBe("mt4");
  });

  test("three trades, not four", () => {
    expect(preview.drafts.length).toBe(3);
  });

  test("the balance line is skipped as benign, with a reason naming it", () => {
    expect(preview.skipped.length).toBe(1);
    expect(preview.skipped[0]?.benign).toBe(true);
    expect(preview.skipped[0]?.reason).toMatch(/balance/i);
  });

  test("the lines above the header are disclosed rather than dropped silently", () => {
    expect(notes(preview)).toMatch(/above the column headers/);
  });

  describe("trade 1 — long EURUSD, entry 1.0820, stop 1.0790, exit 1.0865", () => {
    const a = preview.drafts[0];

    test("the instrument, direction and prices are read", () => {
      expect(a?.entry.instrument).toBe("EURUSD");
      expect(a?.entry.direction).toBe("long");
      // The two "Price" columns resolved left to right. If they had not, entry and
      // exit would both be 1.0820 and the trade would show a win with no move.
      expect(a?.entry.entry).toBe(1.082);
      expect(a?.entry.exit).toBe(1.0865);
      expect(a?.entry.positionSize).toBe(0.5);
    });

    test("P&L is net of commission and swap", () => {
      // 225.00 profit, -2.50 commission, -0.35 swap. Taking the profit column alone
      // reports 225.00 and overstates every derived figure by the cost of trading.
      expect(a?.entry.pnl).toBe(222.15);
      expect(a?.entry.outcome).toBe("win");
    });

    test("the R multiple comes from the stop distance", () => {
      // risk 1.08200 − 1.07900 = 0.0030; move 1.08650 − 1.08200 = 0.0045; R = 1.5
      expect(a?.entry.rMultiple).toBe(1.5);
    });

    test("the trade is dated by its close", () => {
      expect(a?.entry.date).toBe("2026-08-03T11:47:31.000Z");
    });

    test("the ticket is captured and the file is named in the notes", () => {
      expect(a?.ticket).toBe("5001");
      expect(a?.entry.notes).toMatch(
        /Imported from statement\.csv \(MetaTrader 4\)\. Ticket 5001\./,
      );
    });

    test("nothing is invented that the export did not contain", () => {
      // An import has no plan attached, so there is no checklist and no risk
      // percentage — and neither is filled in with a flattering default. The empty
      // `rulesFollowed` is what the analytics use to exclude it from adherence.
      expect(a?.entry.rulesFollowed).toEqual([]);
      expect(a?.entry.riskPct).toBe(0);
      expect(a?.warnings).toEqual([]);
    });
  });

  describe("trade 2 — short XAUUSD, entry 2410.50, stop 2415.50, exit 2413.20", () => {
    const b = preview.drafts[1];

    test("a short's risk and move are measured the other way round", () => {
      expect(b?.entry.direction).toBe("short");
      // risk 2415.50 − 2410.50 = 5.00; move 2410.50 − 2413.20 = −2.70; R = −0.54.
      // Measuring a short the long way round would report +0.54 and file a loss as a
      // partial win.
      expect(b?.entry.rMultiple).toBe(-0.54);
      expect(b?.entry.outcome).toBe("loss");
    });

    test("costs deepen a loss rather than offsetting it", () => {
      expect(b?.entry.pnl).toBe(-82.8);
    });
  });

  describe("trade 3 — the stop MT4 wrote as 0.00000", () => {
    const c = preview.drafts[2];

    test("a zero stop yields no R rather than an enormous one", () => {
      // 1.275 − 0 is a risk distance of 1.275, which would report an R of about
      // 0.0008 — a number that looks like a measurement and is not.
      expect(c?.entry.rMultiple).toBe(0);
      expect(c?.warnings[0]).toMatch(/no stop recorded/i);
    });

    test("the trade still imports, with its outcome intact", () => {
      expect(c?.entry.instrument).toBe("GBPUSD");
      expect(c?.entry.outcome).toBe("win");
    });

    test("the file summary counts how many trades lost their R", () => {
      expect(notes(preview)).toMatch(/1 of 3 trades have no usable stop/);
    });
  });

  test("the review does not claim a plan was followed", () => {
    const a = preview.drafts[0];
    expect(a).toBeDefined();
    if (!a) return;
    // `journalService.create()`'s review decides its headline with
    // `rulesFollowed.every(r => r.followed)`, and `[].every(...)` is true — so reusing
    // it would caption an imported trade "Every rule in the plan was followed", a
    // claim about discipline invented from the absence of data.
    expect(importedReview(a)).toMatch(/no rule checklist/);
    expect(importedReview(a)).not.toMatch(/every rule/i);
  });
});

describe("a European semicolon export", () => {
  // Semicolons because the commas are decimal points. Getting the delimiter right and
  // the separator wrong reads 1,00 lots as 100 lots.
  const preview = previewOf([
    "Position;Time;Symbol;Type;Volume;Price;S/L;T/P;Time;Price;Commission;Swap;Profit",
    "9001;2026.08.10 07:30:00;EURUSD;buy;1,00;1,08200;1,07700;1,09200;2026.08.10 12:00:00;1,09200;-4,00;-0,50;1000,00",
  ]);

  test("the comma is read as the decimal point", () => {
    expect(preview.decimalSeparator).toBe("comma");
  });

  test("one lot is one lot, not one hundred", () => {
    expect(preview.drafts.length).toBe(1);
    expect(preview.drafts[0]?.entry.positionSize).toBe(1);
    expect(preview.drafts[0]?.entry.entry).toBe(1.082);
  });

  test("the amounts and the R multiple come out right", () => {
    expect(preview.drafts[0]?.entry.pnl).toBe(995.5);
    // risk 0.0050, move 0.0100
    expect(preview.drafts[0]?.entry.rMultiple).toBe(2);
  });

  test("the reading is disclosed, because it was a decision and not a fact", () => {
    expect(notes(preview)).toMatch(/comma as the decimal point/);
  });
});

describe("an ambiguous date column", () => {
  // Both dates are under 13 in both slots, so nothing in the file settles the order.
  const FILE = [
    "Symbol,Direction,Entry price,Exit price,Profit,Close time",
    "EURUSD,buy,1.0820,1.0865,45.00,03/04/2026",
    "GBPUSD,sell,1.2750,1.2700,50.00,05/04/2026",
  ];

  test("the ambiguity is reported and flagged as an assumption", () => {
    const auto = previewOf(FILE);
    expect(auto.dateOrder).toBe("ambiguous");
    expect(auto.dateOrderAssumed).toBe(true);
    expect(notes(auto)).toMatch(/day-first and month-first/);
  });

  test("day-first is the default, because retail MetaTrader is not American", () => {
    expect(previewOf(FILE).drafts[0]?.entry.date).toBe("2026-04-03T00:00:00.000Z");
  });

  test("an explicit choice is honoured and clears the flag", () => {
    const forced = previewOf(FILE, { dateOrder: "mdy" });
    expect(forced.drafts[0]?.entry.date).toBe("2026-03-04T00:00:00.000Z");
    expect(forced.dateOrderAssumed).toBe(false);
  });
});

describe("duplicates", () => {
  // The same ticket twice, which is what a broker export does when a trader downloads
  // an overlapping date range, plus one genuinely new trade.
  const FILE = [
    "Ticket,Symbol,Type,Entry price,Exit price,Profit,Close time",
    "7001,EURUSD,buy,1.0820,1.0865,45.00,2026.08.03 11:47:00",
    "7001,EURUSD,buy,1.0820,1.0865,45.00,2026.08.03 11:47:00",
    "7002,GBPUSD,sell,1.2750,1.2700,50.00,2026.08.04 09:00:00",
  ];

  /** A trade already in the journal from an earlier run of this same import. */
  const already: JournalEntry[] = [
    {
      id: "existing-1",
      source: "import",
      date: "2026-08-03T11:47:00.000Z",
      instrument: "EURUSD",
      direction: "long",
      strategyName: "Discretionary",
      entry: 1.082,
      exit: 1.0865,
      positionSize: 0,
      riskPct: 0,
      rMultiple: 0,
      pnl: 45,
      outcome: "win",
      session: "London",
      adherenceScore: 0,
      rulesFollowed: [],
      notes: "Imported from x.csv. Ticket 7001.",
      marketConditions: "",
      aiReview: "",
      images: [],
    },
  ];

  test("a row repeated inside the file is dropped as benign", () => {
    const fresh = previewOf(FILE);
    expect(fresh.drafts.length).toBe(2);
    expect(fresh.skipped[0]?.benign).toBe(true);
    expect(fresh.skipped[0]?.reason).toMatch(/earlier in this file/);
  });

  test("a row already in the journal is flagged rather than silently dropped", () => {
    // Flagged, because the trader may have deleted the original on purpose and want it
    // back. Dropping it would make that impossible and say nothing about why.
    const again = previewOf(FILE, { existing: already });
    expect(again.drafts[0]?.duplicateOf).toBe("existing-1");
  });

  test("the in-file repeat is still skipped, not turned into a second flagged draft", () => {
    // The ordering of the two checks matters. Checking the journal first produced two
    // drafts both pointing at `existing-1`, which reads as two separate re-imports of
    // one trade.
    const again = previewOf(FILE, { existing: already });
    expect(again.drafts.length).toBe(2);
    expect(again.skipped.length).toBe(1);
  });

  test("a genuinely new trade is left unflagged", () => {
    const again = previewOf(FILE, { existing: already });
    expect(again.drafts[1]?.duplicateOf).toBeUndefined();
    expect(again.drafts[1]?.entry.instrument).toBe("GBPUSD");
  });
});

describe("rows that cannot become trades", () => {
  // One good row followed by the five ways a row fails, in order.
  const preview = previewOf([
    "Symbol,Direction,Entry price,Exit price,Profit,Close time",
    "EURUSD,buy,1.0820,1.0865,45.00,2026.08.03",
    ",buy,1.0820,1.0865,45.00,2026.08.03",
    "GBPUSD,hedge,1.2750,1.2700,50.00,2026.08.04",
    "USDJPY,sell,,157.20,50.00,2026.08.05",
    "AUDUSD,buy,0.6600,0.6650,,2026.08.06",
    "NZDUSD,buy,0.5900,0.5950,20.00,",
  ]);

  test("only the readable row imports, and the rest are all explained", () => {
    expect(preview.drafts.length).toBe(1);
    expect(preview.skipped.length).toBe(5);
  });

  test("each reason says what was missing", () => {
    expect(preview.skipped[0]?.reason).toBe("No symbol in this row.");
    // The cell is quoted back, because "could not read the direction" leaves the
    // trader hunting for which of thirty columns it meant.
    expect(preview.skipped[1]?.reason).toBe('Could not read "hedge" as a buy or a sell.');
    expect(preview.skipped[2]?.reason).toBe("No entry price in this row.");
    expect(preview.skipped[4]?.reason).toBe("No date in this row.");
  });

  test("a missing profit says what importing it would have done", () => {
    // The most consequential of the five, and the only one whose reason names the
    // consequence: `Number("")` is 0, so this row would have become a breakeven trade
    // and stayed on the equity curve as one.
    expect(preview.skipped[3]?.reason).toBe(
      "No profit in this row. Importing it would file the trade as a breakeven.",
    );
  });

  test("none of them are benign, and every one carries a line number", () => {
    expect(preview.skipped.every((row) => !row.benign)).toBe(true);
    // Above the header, so a trader who opens the file in a spreadsheet lands on the
    // row being described.
    expect(preview.skipped.every((row) => row.line > 1)).toBe(true);
  });
});

describe("a stop on the wrong side of the entry", () => {
  // A trailed stop, written into the export at the level it finished at rather than
  // where it started. Long from 1.0820 with the stop at 1.0850 is not a risk of −30
  // points, it is a stop that moved into profit.
  const preview = previewOf([
    "Symbol,Direction,Entry price,Exit price,Stop loss,Profit,Close time",
    "EURUSD,buy,1.0820,1.0900,1.0850,80.00,2026.08.03",
  ]);

  test("no R rather than an R computed from negative risk", () => {
    expect(preview.drafts[0]?.entry.rMultiple).toBe(0);
    expect(preview.drafts[0]?.warnings[0]).toMatch(/wrong side of the entry/);
  });

  test("the trade still imports — the P&L is not in doubt", () => {
    expect(preview.drafts[0]?.entry.pnl).toBe(80);
  });
});

describe("the session comes from the open, not the close", () => {
  // Held across a session boundary: open 06:00 UTC is in Asia, close 14:00 UTC is in
  // New York. This is the only shape where the choice is visible, and the session
  // breakdown is something traders act on.
  const preview = previewOf([
    "Symbol,Direction,Entry price,Exit price,Profit,Open time,Close time",
    "EURUSD,buy,1.0820,1.0865,45.00,2026.08.03 06:00:00,2026.08.03 14:00:00",
  ]);

  test("the two timestamps genuinely fall in different sessions", () => {
    // Asserted against the real `primarySession` rather than assumed, so that if its
    // band boundaries are ever changed this fixture fails loudly instead of quietly
    // ceasing to test anything.
    expect(primarySession(Date.UTC(2026, 7, 3, 6, 0, 0))).toBe("Asia");
    expect(primarySession(Date.UTC(2026, 7, 3, 14, 0, 0))).toBe("New York");
  });

  test("the trade is dated by the close but sessioned by the open", () => {
    expect(preview.drafts[0]?.entry.date).toBe("2026-08-03T14:00:00.000Z");
    // Given the assertion above, "Asia" can only have come from the open time.
    expect(preview.drafts[0]?.entry.session).toBe("Asia");
  });

  test("the open is recorded in the notes, since the date field cannot hold it", () => {
    expect(preview.drafts[0]?.entry.notes).toMatch(/Opened 2026-08-03 06:00 UTC/);
  });
});

describe("an export with no stop-loss column at all", () => {
  // cTrader's default history export, and most broker web portals. The absence is a
  // property of the file, not of the trade, and the wording has to say which.
  const preview = previewOf([
    "Symbol,Direction,Entry price,Exit price,Profit,Close time",
    "EURUSD,buy,1.0820,1.0865,45.00,2026.08.03",
  ]);

  test("it imports, with the warning naming the column rather than the trade", () => {
    expect(preview.drafts.length).toBe(1);
    expect(preview.drafts[0]?.warnings[0]).toMatch(/no stop-loss column/i);
  });

  test("the file summary says which figures are affected", () => {
    // Not "R could not be calculated", which means nothing to a trader. R feeds
    // expectancy, and expectancy is on the dashboard.
    expect(notes(preview)).toMatch(/Expectancy and average R/);
  });

  test("the two other absences are each disclosed once", () => {
    expect(notes(preview)).toMatch(/no risk percentage/);
    expect(notes(preview)).toMatch(/left out of your adherence figures/);
  });
});
