// Relative rather than `@/`, which the rest of `src/lib/backtest` also is, and for
// the same reason: `tsconfig.tests.json` deliberately declares no `paths`, because
// bun resolves aliases from the root config rather than from whichever config tsc
// was pointed at, so an alias here would typecheck and then fail at runtime. Every
// module the tests pull in has to resolve without one.
import { primarySession } from "../backtest/rules";
import type { Direction, JournalEntry, TradeOutcome } from "../types";
import type { ColumnMapping, ImportField } from "./brokers";
import { cellAt, type CsvRecord, type CsvTable } from "./csv";

/**
 * Turns mapped CSV cells into trades.
 *
 * Every decision here is made once for the whole file rather than per cell, because
 * the ambiguities in a broker export are only resolvable in aggregate. `03/04/2026`
 * is the fourth of March or the third of April depending on which broker wrote it,
 * and `1,250` is one thousand two hundred and fifty or one and a quarter depending
 * on the locale — but a single file is internally consistent, so scanning the whole
 * column answers what one cell cannot. See `detectDateOrder` and
 * `detectDecimalSeparator`.
 *
 * A value that still cannot be read becomes a skipped row with the line number and
 * the reason, never a zero. A zero is the specific failure worth designing against:
 * it survives validation, lands in the database, and then reads as a real breakeven
 * trade on the equity curve for the rest of the account's life.
 */

/* ------------------------------------------------------------------ */
/* numbers                                                             */
/* ------------------------------------------------------------------ */

/** Which character the file uses for the decimal point. */
export type DecimalSeparator = "dot" | "comma";

/**
 * Currency symbols, thousands spaces and the non-breaking space brokers emit.
 *
 * U+00A0 and U+202F are spelled as escapes rather than typed literally: `\s`
 * already covers both, but a bare non-breaking space in source is invisible to
 * every reader and to `no-irregular-whitespace`, and naming the codepoints is
 * the only way the character class says out loud which spaces it is for.
 */
const NUMERIC_NOISE = /[\s\u00a0\u202f$£€¥₹']/g;

/**
 * Decides the decimal separator from every value in the numeric columns.
 *
 * Per cell this is undecidable and guessing costs three orders of magnitude:
 * `1.250` is one and a quarter to a German broker and one thousand two hundred and
 * fifty to a British one. Across a column it is decidable, because a separator used
 * for grouping always appears in groups of exactly three digits and a decimal point
 * usually does not.
 *
 * Checked in order of how conclusive the evidence is: a value containing both
 * characters settles it outright, a repeated character can only be grouping, and
 * only then does the digit-run heuristic get a say.
 */
export function detectDecimalSeparator(values: string[]): DecimalSeparator {
  const cleaned = values.map((value) => value.replace(NUMERIC_NOISE, "")).filter((v) => v !== "");

  // Both present: whichever comes last is the decimal point. "1.250,00" and
  // "1,250.00" are the same amount written two ways, and this is the one rule that
  // reads both correctly with no ambiguity left over.
  for (const value of cleaned) {
    const dot = value.lastIndexOf(".");
    const comma = value.lastIndexOf(",");
    if (dot !== -1 && comma !== -1) return dot > comma ? "dot" : "comma";
  }

  // A character that appears twice in one number is grouping it — no number has two
  // decimal points.
  const repeated = (char: string) => cleaned.some((value) => value.split(char).length > 2);
  if (repeated(",")) return "dot";
  if (repeated(".")) return "comma";

  // Down to a single separator of one kind. A grouping separator is always followed
  // by exactly three digits, so any other run of digits after it means it is a
  // decimal point. Prices are the strongest evidence in the file: a five-decimal FX
  // quote can be nothing else.
  const followedByOtherThanThree = (char: string) =>
    cleaned.some((value) => {
      const at = value.lastIndexOf(char);
      if (at === -1) return false;
      const after = value.slice(at + 1);
      return /^\d+$/.test(after) && after.length !== 3;
    });
  if (followedByOtherThanThree(",")) return "comma";
  if (followedByOtherThanThree(".")) return "dot";

  // Every separator groups by three, or there are none at all. Either way reading
  // the dot as the decimal point is the convention the rest of the app uses.
  return "dot";
}

/**
 * Reads one numeric cell, or undefined when it does not hold a number.
 *
 * undefined rather than NaN or 0 so the caller has to decide what a missing value
 * means for that particular field. It means "skip this row" for profit and "no R
 * multiple" for the stop, and those two must not collapse into the same thing.
 */
export function parseNumber(raw: string, separator: DecimalSeparator): number | undefined {
  let text = raw.replace(NUMERIC_NOISE, "");
  if (text === "") return undefined;

  // Accounting notation: brokers and spreadsheets both write a loss as "(12.50)".
  // Read as-is it becomes a positive, which turns every losing trade into a winner.
  let negative = false;
  if (/^\((.*)\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }

  text = separator === "comma" ? text.replace(/\./g, "").replace(",", ".") : text.replace(/,/g, "");

  if (!/^[+-]?\d*\.?\d+([eE][+-]?\d+)?$/.test(text)) return undefined;

  const value = Number(text);
  if (!Number.isFinite(value)) return undefined;
  return negative ? -value : value;
}

/* ------------------------------------------------------------------ */
/* dates                                                               */
/* ------------------------------------------------------------------ */

/**
 * Which of the two leading numbers in a slash-separated date is the day.
 *
 * `ambiguous` is a real answer, not a failure to decide: a file whose every date
 * falls in the first twelve days of a month carries no evidence either way, and the
 * trader is the only one who knows. It is surfaced rather than guessed silently,
 * because a wrong choice here does not fail — it shifts trades to other months and
 * quietly reorders the equity curve.
 */
export type DateOrder = "dmy" | "mdy" | "ambiguous";

/** ISO and MetaTrader both lead with the year, which needs no disambiguation. */
const YEAR_FIRST = /^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/;
const YEAR_LAST = /^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{2,4})/;
const TIME_PART = /(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[.,](\d{1,3}))?/;

/**
 * Scans a whole date column to settle day-first versus month-first.
 *
 * A value above twelve in either position is proof, because there is no thirteenth
 * month. Contradictory proof means the column mixes formats, which no amount of
 * guessing fixes, so it reports ambiguous and the trader is asked.
 */
export function detectDateOrder(values: string[]): DateOrder {
  let dayFirst = false;
  let monthFirst = false;

  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed === "" || YEAR_FIRST.test(trimmed)) continue;
    const match = YEAR_LAST.exec(trimmed);
    if (!match) continue;

    const first = Number(match[1]);
    const second = Number(match[2]);
    if (first > 12) dayFirst = true;
    if (second > 12) monthFirst = true;
  }

  if (dayFirst && monthFirst) return "ambiguous";
  if (dayFirst) return "dmy";
  if (monthFirst) return "mdy";
  return "ambiguous";
}

/**
 * Reads one timestamp cell into an ISO string, or undefined.
 *
 * Naive timestamps — the overwhelming majority, since MT4, MT5 and cTrader all
 * write broker server time with no offset — are read as UTC. Reading them as the
 * viewer's local time would make the same file import differently on a laptop in
 * Lagos and one in Chicago, and would move trades across midnight into the wrong
 * day. UTC is not certainly the broker's zone, but it is at least the same answer
 * every time, and the session label is the only thing that shifts.
 */
export function parseTimestamp(raw: string, order: DateOrder): string | undefined {
  const text = raw.trim();
  if (text === "") return undefined;

  let year: number;
  let month: number;
  let day: number;

  const yearFirst = YEAR_FIRST.exec(text);
  if (yearFirst) {
    year = Number(yearFirst[1]);
    month = Number(yearFirst[2]);
    day = Number(yearFirst[3]);
  } else {
    const yearLast = YEAR_LAST.exec(text);
    if (!yearLast) return undefined;

    const first = Number(yearLast[1]);
    const second = Number(yearLast[2]);
    const rawYear = Number(yearLast[3]);

    // A two-digit year is read into this century. Brokers stopped writing them
    // years ago, but old exported statements have not stopped existing.
    year = rawYear < 100 ? 2000 + rawYear : rawYear;

    // The per-cell fallback when the column gave no evidence. A value above twelve
    // in the second slot can only be a day, whatever the rest of the file looked
    // like. Beyond that the tie is broken day-first: MetaTrader and cTrader are
    // overwhelmingly non-US retail platforms, and day-first is the convention
    // everywhere except the United States. It is a default, not a determination,
    // which is why `dateOrderAssumed` is surfaced and the trader can flip it.
    if (order === "dmy") {
      day = first;
      month = second;
    } else if (order === "mdy") {
      month = first;
      day = second;
    } else if (second > 12) {
      month = first;
      day = second;
    } else {
      day = first;
      month = second;
    }
  }

  const time = TIME_PART.exec(text.slice(yearFirst ? yearFirst[0].length : 0));
  const hour = time ? Number(time[1]) : 0;
  const minute = time ? Number(time[2]) : 0;
  const second = time && time[3] !== undefined ? Number(time[3]) : 0;
  const ms = time && time[4] !== undefined ? Number(time[4].padEnd(3, "0")) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;

  const at = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  if (!Number.isFinite(at)) return undefined;

  // Date.UTC rolls 31 April forward into May rather than rejecting it, so the
  // round trip is checked: a date that comes back different was never a date.
  const check = new Date(at);
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined;

  return check.toISOString();
}

/* ------------------------------------------------------------------ */
/* direction                                                           */
/* ------------------------------------------------------------------ */

/**
 * Direction tokens brokers write, including the numeric MetaTrader deal types
 * where 0 is a buy and 1 is a sell.
 *
 * Pending-order words are here because an MT4 statement's Type column holds the
 * order kind, not just the side: a filled buy limit reads "buy limit" and is a long
 * position like any other.
 */
const DIRECTION_TOKENS: Record<string, Direction> = {
  buy: "long",
  b: "long",
  long: "long",
  bought: "long",
  "buy limit": "long",
  "buy stop": "long",
  "buy stop limit": "long",
  sell: "short",
  s: "short",
  short: "short",
  sold: "short",
  "sell limit": "short",
  "sell stop": "short",
  "sell stop limit": "short",
  "0": "long",
  "1": "short",
};

/**
 * Rows whose Type column says the line is not a trade.
 *
 * MT4 statements interleave these with the trades — a deposit, the broker's monthly
 * interest, a manual balance correction. They have no instrument and no prices, so
 * they would fail validation anyway; naming them means the trader is told "3 balance
 * lines skipped" instead of "3 rows had no entry price", which reads like a bug in
 * the import.
 */
const NON_TRADE_TOKENS = new Set([
  "balance",
  "credit",
  "deposit",
  "withdrawal",
  "withdraw",
  "correction",
  "interest",
  "dividend",
  "commission",
  "rebate",
  "transfer",
  "fee",
  "bonus",
]);

export function parseDirection(raw: string): Direction | undefined {
  return DIRECTION_TOKENS[raw.trim().toLowerCase()];
}

export function isNonTradeRow(raw: string): boolean {
  return NON_TRADE_TOKENS.has(raw.trim().toLowerCase());
}

/* ------------------------------------------------------------------ */
/* row -> trade                                                        */
/* ------------------------------------------------------------------ */

/** A row that produced no trade, and why. */
export interface SkippedRow {
  /** 1-based line in the uploaded file, so the trader can open it and look. */
  line: number;
  reason: string;
  /** True when the row was never meant to be a trade, e.g. an MT4 balance line. */
  benign: boolean;
}

/** A trade ready to write, plus what was lost getting it there. */
export interface ImportDraft {
  line: number;
  /** The broker's own reference, when the export had one. Used to spot re-imports. */
  ticket?: string;
  entry: Omit<JournalEntry, "id" | "aiReview">;
  /**
   * Things the trader should know that did not stop the row.
   *
   * Per draft rather than per file because they are per trade: one trade in a
   * hundred with the stop on the wrong side of entry is worth pointing at, and
   * saying it once at the top would not say which one.
   */
  warnings: string[];
  /** Set when this trade is already in the journal. */
  duplicateOf?: string;
}

/** What the review step shows before anything is written. */
export interface ImportPreview {
  drafts: ImportDraft[];
  skipped: SkippedRow[];
  dateOrder: DateOrder;
  /** True when the file gave no evidence for the date order and it was assumed. */
  dateOrderAssumed: boolean;
  decimalSeparator: DecimalSeparator;
  /** Notes about the whole file — things true of every row, said once. */
  notes: string[];
}

/** How the trader answered the day-first question, or `auto` to use the file. */
export type DateOrderChoice = DateOrder | "auto";

export interface BuildImportOptions {
  table: CsvTable;
  mapping: ColumnMapping;
  /** Shown in each trade's notes so the row can be traced back to a file. */
  fileName: string;
  /** The broker profile's display name, when one was recognised. */
  brokerName?: string;
  /** Attach every imported trade to this strategy. */
  strategyId?: string;
  /**
   * Display name for that strategy.
   *
   * Empty when omitted, rather than the "Discretionary" placeholder, so this module
   * never imports from the persistence layer: `toJournalEntryInsert` writes an empty
   * `strategy_name` for a discretionary trade and `toJournalEntry` reads a missing
   * one back as "Discretionary", so an empty string round-trips to exactly the same
   * place the placeholder would have — one fewer module in the graph for the same
   * result.
   */
  strategyName?: string;
  dateOrder?: DateOrderChoice;
  /** Existing trades, for duplicate detection. */
  existing?: JournalEntry[];
}

const round = (value: number, digits: number) => Number(value.toFixed(digits));

/** Every value in a mapped column, for the whole-file format decisions. */
function columnValues(rows: CsvRecord[], index: number | undefined): string[] {
  if (index === undefined) return [];
  return rows.map((row) => cellAt(row, index)).filter((value) => value !== "");
}

/**
 * The key a re-import is recognised by when the export has no ticket.
 *
 * Instrument, direction and the timestamp to the minute. Not the prices: a broker
 * that reports five decimals in one export and four in another would defeat a
 * price-based key, and the same instrument opened twice in the same direction in
 * the same minute is a partial fill of one position far more often than it is two
 * separate decisions.
 */
function shapeKey(instrument: string, direction: Direction, iso: string): string {
  return `${instrument.toUpperCase()}|${direction}|${iso.slice(0, 16)}`;
}

/** `Ticket 12345678` as written into notes, so a re-import can be spotted. */
const TICKET_NOTE = /\bticket\s+([^\s.;]+)/i;

function existingKeys(existing: JournalEntry[]): {
  byTicket: Map<string, string>;
  byShape: Map<string, string>;
} {
  const byTicket = new Map<string, string>();
  const byShape = new Map<string, string>();

  for (const entry of existing) {
    const ticket = TICKET_NOTE.exec(entry.notes);
    if (ticket?.[1]) byTicket.set(ticket[1].toLowerCase(), entry.id);
    byShape.set(shapeKey(entry.instrument, entry.direction, entry.date), entry.id);
  }

  return { byTicket, byShape };
}

/**
 * Builds the preview the trader approves before anything is written.
 *
 * Nothing here touches the network. The whole file is coerced, validated and
 * duplicate-checked in memory first, so the review step can show real counts and
 * real reasons rather than a progress bar that reveals the problems one row at a
 * time after half of them are already saved.
 */
export function buildImportPreview(options: BuildImportOptions): ImportPreview {
  const { table, mapping, fileName, brokerName, existing = [] } = options;
  const rows = table.rows;

  // Format decisions, made once from the whole file.
  const numericFields: ImportField[] = [
    "entryPrice",
    "exitPrice",
    "stopPrice",
    "profit",
    "commission",
    "swap",
    "volume",
  ];
  const decimalSeparator = detectDecimalSeparator(
    numericFields.flatMap((field) => columnValues(rows, mapping[field])),
  );

  const timeValues = [
    ...columnValues(rows, mapping.closeTime),
    ...columnValues(rows, mapping.openTime),
  ];
  const detectedOrder = detectDateOrder(timeValues);
  const choice = options.dateOrder ?? "auto";
  const dateOrder: DateOrder = choice === "auto" ? detectedOrder : choice;
  const dateOrderAssumed = detectedOrder === "ambiguous" && choice === "auto";

  const { byTicket, byShape } = existingKeys(existing);
  // Files do repeat a ticket — an MT5 positions export re-lists a position that was
  // closed in parts — and a file imported twice in one sitting is the same trade
  // twice. Both are caught by carrying the keys forward as rows are read.
  const seenTickets = new Set<string>();
  const seenShapes = new Set<string>();

  const drafts: ImportDraft[] = [];
  const skipped: SkippedRow[] = [];

  for (const row of rows) {
    const line = row.line;
    const directionCell = cellAt(row, mapping.direction);

    if (isNonTradeRow(directionCell)) {
      skipped.push({
        line,
        reason: `Not a trade — the ${directionCell.toLowerCase()} line in your statement.`,
        benign: true,
      });
      continue;
    }

    const instrument = cellAt(row, mapping.symbol).toUpperCase();
    if (instrument === "") {
      skipped.push({ line, reason: "No symbol in this row.", benign: false });
      continue;
    }

    const direction = parseDirection(directionCell);
    if (!direction) {
      skipped.push({
        line,
        reason:
          directionCell === ""
            ? "No direction in this row."
            : `Could not read "${directionCell}" as a buy or a sell.`,
        benign: false,
      });
      continue;
    }

    const closeIso = parseTimestamp(cellAt(row, mapping.closeTime), dateOrder);
    const openIso = parseTimestamp(cellAt(row, mapping.openTime), dateOrder);
    // Close time is the trade date because that is when the result was known, which
    // is the date the equity curve steps on. Open time is the fallback, and is what
    // the session is taken from either way.
    const tradedAt = closeIso ?? openIso;
    if (!tradedAt) {
      const cell = cellAt(row, mapping.closeTime) || cellAt(row, mapping.openTime);
      skipped.push({
        line,
        reason: cell === "" ? "No date in this row." : `Could not read "${cell}" as a date.`,
        benign: false,
      });
      continue;
    }

    const entryPrice = parseNumber(cellAt(row, mapping.entryPrice), decimalSeparator);
    const exitPrice = parseNumber(cellAt(row, mapping.exitPrice), decimalSeparator);
    if (entryPrice === undefined || exitPrice === undefined) {
      const which = entryPrice === undefined ? "entry" : "exit";
      const cell = cellAt(row, mapping[which === "entry" ? "entryPrice" : "exitPrice"]);
      skipped.push({
        line,
        reason:
          cell === ""
            ? `No ${which} price in this row.`
            : `Could not read "${cell}" as the ${which} price.`,
        benign: false,
      });
      continue;
    }

    const grossProfit = parseNumber(cellAt(row, mapping.profit), decimalSeparator);
    if (grossProfit === undefined) {
      const cell = cellAt(row, mapping.profit);
      skipped.push({
        line,
        reason:
          cell === ""
            ? "No profit in this row. Importing it would file the trade as a breakeven."
            : `Could not read "${cell}" as a profit.`,
        benign: false,
      });
      continue;
    }

    const warnings: string[] = [];

    // MetaTrader reports commission and swap outside the Profit column and already
    // signed, so these add rather than subtract. Left out, a scalping account's
    // costs vanish and every marginal trade reads as a small win.
    const commission = parseNumber(cellAt(row, mapping.commission), decimalSeparator) ?? 0;
    const swap = parseNumber(cellAt(row, mapping.swap), decimalSeparator) ?? 0;
    const pnl = round(grossProfit + commission + swap, 2);

    const outcome: TradeOutcome = pnl > 0 ? "win" : pnl < 0 ? "loss" : "breakeven";

    // R multiple, or zero when the file cannot support one.
    //
    // Zero is wrong for a winning trade and there is no right answer available:
    // risk distance cannot be recovered once the stop is gone. It is warned about
    // per row rather than hidden, and the alternative — deriving R from P&L and
    // position size — needs the contract size and quote currency, neither of which
    // is in the export.
    const stopPrice = parseNumber(cellAt(row, mapping.stopPrice), decimalSeparator);
    let rMultiple = 0;
    if (stopPrice === undefined || stopPrice === 0) {
      warnings.push(
        mapping.stopPrice === undefined
          ? "No stop-loss column in this export, so this trade has no R multiple."
          : "No stop recorded on this trade, so it has no R multiple.",
      );
    } else {
      const risk = direction === "long" ? entryPrice - stopPrice : stopPrice - entryPrice;
      if (risk <= 0) {
        warnings.push(
          `The stop (${stopPrice}) is on the wrong side of the entry (${entryPrice}) for a ` +
            `${direction} trade, so no R multiple was calculated. It is usually a stop that was ` +
            `moved past entry to lock in profit.`,
        );
      } else {
        const move = direction === "long" ? exitPrice - entryPrice : entryPrice - exitPrice;
        rMultiple = round(move / risk, 3);
      }
    }

    const volume = parseNumber(cellAt(row, mapping.volume), decimalSeparator) ?? 0;
    const ticketCell = cellAt(row, mapping.ticket);
    const comment = cellAt(row, mapping.comment);

    // Provenance in the notes, because it is the only place a trade carries its own
    // history. Six months on, "why is this trade's adherence blank" is answered by
    // the row itself rather than by remembering which afternoon the CSV was loaded.
    const noteParts = [
      `Imported from ${fileName}${brokerName ? ` (${brokerName})` : ""}.`,
      ticketCell === "" ? "" : `Ticket ${ticketCell}.`,
      openIso && closeIso ? `Opened ${openIso.slice(0, 16).replace("T", " ")} UTC.` : "",
      comment,
    ].filter((part) => part !== "");

    const draft: ImportDraft = {
      line,
      ...(ticketCell === "" ? {} : { ticket: ticketCell }),
      warnings,
      entry: {
        date: tradedAt,
        instrument,
        direction,
        ...(options.strategyId === undefined ? {} : { strategyId: options.strategyId }),
        strategyName: options.strategyName ?? "",
        entry: entryPrice,
        exit: exitPrice,
        positionSize: volume,
        // Risk as a percentage of the account needs the balance at the time of the
        // trade, which a trade-history export does not contain. Zero here means
        // "not recorded"; the file summary says so rather than leaving the trader
        // to read it as a risk-free trade.
        riskPct: 0,
        rMultiple,
        pnl,
        outcome,
        // The session comes from the open, which is when the decision was made.
        session: primarySession(new Date(openIso ?? tradedAt).getTime()),
        // No plan was checked against this trade, so there is no adherence to
        // report. An empty rule list is what marks that: a score of zero with no
        // rules behind it would read as total indiscipline on the analytics page.
        adherenceScore: 0,
        rulesFollowed: [],
        notes: noteParts.join(" "),
        marketConditions: "",
        // A CSV upload is its own provenance, distinct from a hand-typed trade
        // and from a broker sync. The provider ids stay unset (this did not come
        // from a synced account) and it starts with no attached pictures.
        source: "import",
        images: [],
      },
    };

    const ticketKey = ticketCell === "" ? undefined : ticketCell.toLowerCase();
    const shape = shapeKey(instrument, direction, tradedAt);

    // Checked in this order deliberately. A row repeated inside the file is
    // unambiguously one trade written twice, so it is dropped; checking against the
    // journal first would instead list both copies in the preview, each pointing at
    // the same existing trade, which reads as two separate re-imports.
    //
    // Only the ticket dedupes when there is one. Two different tickets sharing an
    // instrument, direction and minute are partial fills of one position — separate
    // deals the broker recorded separately, and dropping either would understate
    // the size actually traded.
    if ((ticketKey && seenTickets.has(ticketKey)) || (!ticketKey && seenShapes.has(shape))) {
      skipped.push({
        line,
        reason: "The same trade appears earlier in this file.",
        benign: true,
      });
      continue;
    }

    const duplicateOf = (ticketKey ? byTicket.get(ticketKey) : undefined) ?? byShape.get(shape);
    if (duplicateOf !== undefined) draft.duplicateOf = duplicateOf;

    if (ticketKey) seenTickets.add(ticketKey);
    seenShapes.add(shape);
    drafts.push(draft);
  }

  return {
    drafts,
    skipped,
    dateOrder,
    dateOrderAssumed,
    decimalSeparator,
    notes: fileNotes({ drafts, mapping, dateOrder, dateOrderAssumed, decimalSeparator, table }),
  };
}

/**
 * The things that are true of the whole file, said once.
 *
 * Split out from the per-row warnings because repetition is what makes a warning
 * invisible: "no stop, so no R multiple" printed against four hundred rows is
 * noise, and printed once above them is the reason the trader's expectancy is
 * about to look wrong.
 */
function fileNotes(input: {
  drafts: ImportDraft[];
  mapping: ColumnMapping;
  dateOrder: DateOrder;
  dateOrderAssumed: boolean;
  decimalSeparator: DecimalSeparator;
  table: CsvTable;
}): string[] {
  const notes: string[] = [];
  const { drafts, mapping, table } = input;

  if (drafts.length > 0) {
    const withoutR = drafts.filter((draft) => draft.entry.rMultiple === 0).length;
    if (mapping.stopPrice === undefined) {
      notes.push(
        `No stop-loss column was mapped, so none of these ${drafts.length} trades will have an ` +
          `R multiple. Expectancy and average R are measured in R, so they will read as zero ` +
          `for this batch.`,
      );
    } else if (withoutR > 0) {
      notes.push(
        `${withoutR} of ${drafts.length} trades have no usable stop, so they will have no R ` +
          `multiple and will pull your average R towards zero.`,
      );
    }

    notes.push(
      `Risk per trade is not in a broker history export — it needs your account balance at the ` +
        `time of each trade — so these trades are imported with no risk percentage.`,
    );

    notes.push(
      `Broker exports carry no trading plan, so these trades have no rule checklist and are ` +
        `left out of your adherence figures rather than counted as zero.`,
    );
  }

  if (input.dateOrderAssumed) {
    notes.push(
      `Every date in this file is on or before the 12th of its month, so day-first and ` +
        `month-first cannot be told apart from the file itself. They are being read day-first, ` +
        `so 03/04 is the 3rd of April. Check the dates below and switch to month-first if that ` +
        `is wrong.`,
    );
  }

  if (input.decimalSeparator === "comma") {
    notes.push(`Numbers are being read with the comma as the decimal point, e.g. 1.250,75.`);
  }

  if (table.preamble.length > 0) {
    notes.push(
      `${table.preamble.length} line${table.preamble.length === 1 ? "" : "s"} above the column ` +
        `headers were skipped as a statement header.`,
    );
  }

  return notes;
}

/**
 * The one-line review written onto an imported trade.
 *
 * Not the usual generated review, which reads the rule checklist and would report
 * "every rule in the plan was followed" for a trade that had no plan attached to it
 * — true only in the sense that an empty list has no unfollowed members.
 */
export function importedReview(draft: ImportDraft): string {
  const base =
    `Imported from a broker history export rather than logged at the time, so there is no ` +
    `rule checklist and no adherence score for this trade.`;
  return draft.warnings.length ? `${base} ${draft.warnings.join(" ")}` : base;
}
