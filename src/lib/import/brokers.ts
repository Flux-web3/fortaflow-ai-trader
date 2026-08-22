import type { CsvColumn } from "./csv";

/**
 * Which trade field each CSV column feeds, and how to guess that from a header.
 *
 * The guess is a starting point the trader corrects, never a decision made on
 * their behalf. Two brokers use the same word for different things — "Price" is
 * the open price in one export and the close price in another, "Size" is lots in
 * MT4 and units in cTrader — so the mapping is always shown before anything is
 * read, and every column can be re-pointed.
 */

/** The fields an import can populate. Everything else on a trade is not in a broker export. */
export type ImportField =
  | "ticket"
  | "openTime"
  | "closeTime"
  | "symbol"
  | "direction"
  | "volume"
  | "entryPrice"
  | "exitPrice"
  | "stopPrice"
  | "profit"
  | "commission"
  | "swap"
  | "comment";

/**
 * How much a field is needed.
 *
 * `either-time` exists because a trade needs a date and different exports supply a
 * different one. Marking "Close time" simply required would push a trader whose
 * export only has "Open Time" into pointing a column called Close at their open
 * times — a mislabelled mapping, and the kind of small lie that later reads as a
 * fact on a chart.
 */
export type ImportFieldNeed = "required" | "either-time" | "optional";

export interface ImportFieldSpec {
  field: ImportField;
  label: string;
  need: ImportFieldNeed;
  /** Shown under the field at the mapping step. Says what is lost by leaving it unmapped. */
  hint: string;
}

/**
 * Ordered as the mapping step presents them: what a trade is, then what it cost,
 * then the optional extras.
 *
 * `stopPrice` carries the heaviest hint because it is the one column whose absence
 * changes a number the trader will later read as fact. Without it there is no risk
 * distance, so there is no R multiple, and R feeds expectancy which feeds most of
 * the analytics.
 */
export const IMPORT_FIELDS: ImportFieldSpec[] = [
  {
    field: "closeTime",
    label: "Close time",
    need: "either-time",
    hint: "When the trade was closed. Used as the trade date when it is mapped.",
  },
  {
    field: "openTime",
    label: "Open time",
    need: "either-time",
    hint: "When the trade was opened. Used for the trading session, and as the trade date if there is no close time.",
  },
  {
    field: "symbol",
    label: "Symbol",
    need: "required",
    hint: "The instrument, e.g. EURUSD or XAUUSD.",
  },
  {
    field: "direction",
    label: "Direction",
    need: "required",
    hint: "Buy/sell, long/short, or 0/1 as MetaTrader writes it.",
  },
  {
    field: "entryPrice",
    label: "Entry price",
    need: "required",
    hint: "The opening price. In an MT4 statement this is the first of the two Price columns.",
  },
  {
    field: "exitPrice",
    label: "Exit price",
    need: "required",
    hint: "The closing price. In an MT4 statement this is the second Price column.",
  },
  {
    field: "profit",
    label: "Profit",
    need: "required",
    // Required rather than defaulted to zero. P&L cannot be recovered from price
    // and volume without the contract size and quote currency, so an unmapped
    // profit column would file every trade as a breakeven — which does not just
    // lose information, it drags the win rate down and flattens the equity curve.
    hint: "Realised P&L in account currency. Decides win, loss or breakeven.",
  },
  {
    field: "stopPrice",
    label: "Stop loss",
    need: "optional",
    hint:
      "Needed for the R multiple: risk distance is entry minus stop, and there is no way to " +
      "recover it after the fact. Leave unmapped only if your export has no S/L column.",
  },
  {
    field: "commission",
    label: "Commission",
    need: "optional",
    hint: "Added to profit if mapped. MetaTrader reports it separately, so Profit excludes it.",
  },
  {
    field: "swap",
    label: "Swap",
    need: "optional",
    hint: "Overnight financing. Added to profit if mapped, the same way commission is.",
  },
  {
    field: "volume",
    label: "Volume",
    need: "optional",
    hint: "Lots or units, as your broker reports them. Stored as the position size.",
  },
  {
    field: "ticket",
    label: "Ticket / deal ID",
    need: "optional",
    hint: "The broker's own reference. Recorded in the notes, and used to spot re-imports.",
  },
  {
    field: "comment",
    label: "Comment",
    need: "optional",
    hint: "Any comment column from the export. Appended to the notes.",
  },
];

/** Fields with no substitute: without them there is no trade to write. */
export const REQUIRED_IMPORT_FIELDS = IMPORT_FIELDS.filter((spec) => spec.need === "required").map(
  (spec) => spec.field,
);

/** A trade needs a date, and either of these supplies one. */
export const TIME_IMPORT_FIELDS = [
  "closeTime",
  "openTime",
] as const satisfies readonly ImportField[];

/** A column index per field. Absent means the trader has left it unmapped. */
export type ColumnMapping = Partial<Record<ImportField, number>>;

export interface BrokerProfile {
  id: string;
  name: string;
  /** What the trader should look for to confirm this is their export. */
  description: string;
  /**
   * Headers that identify the export, all of which must be present.
   *
   * Matched case- and punctuation-insensitively via `normaliseHeader`, because the
   * same MT4 build writes "S / L" and "S/L" depending on locale and version.
   */
  signature: string[];
  /**
   * Header names per field, best match first.
   *
   * Order matters where a name repeats: an MT4 statement's two "price" columns are
   * resolved by taking them left to right, entry before exit.
   */
  headers: Partial<Record<ImportField, string[]>>;
}

/**
 * Lowercases and drops everything that brokers vary on.
 *
 * Separators are the noise here: "Open Time", "open_time", "OpenTime" and
 * "Open-Time" are one header written four ways, and matching them literally is why
 * naive column detection fails on an export it has not seen before.
 */
export function normaliseHeader(header: string): string {
  return header
    .toLowerCase()
    .replace(/\([^)]*\)/g, "")
    .replace(/[\s_\-./\\]+/g, "")
    .replace(/[^a-z0-9]/g, "");
}

/**
 * The per-broker profiles.
 *
 * Only exports whose column names are known are listed. Anything else falls back
 * to the generic matcher below, which is honest about being a best effort rather
 * than claiming to recognise a broker it does not.
 */
export const BROKER_PROFILES: BrokerProfile[] = [
  {
    id: "mt4",
    name: "MetaTrader 4",
    description: "Closed-position statement: Ticket, Open Time, Type, Size, Item, Price, S/L, T/P…",
    signature: ["ticket", "opentime", "type", "size"],
    headers: {
      ticket: ["ticket", "order"],
      openTime: ["opentime"],
      closeTime: ["closetime"],
      symbol: ["item", "symbol"],
      direction: ["type"],
      volume: ["size", "lots", "volume"],
      entryPrice: ["price", "openprice"],
      exitPrice: ["price", "closeprice"],
      stopPrice: ["sl", "stoploss"],
      profit: ["profit"],
      commission: ["commission"],
      swap: ["swap"],
      comment: ["comment"],
    },
  },
  {
    id: "mt5",
    name: "MetaTrader 5",
    description: "Positions or deals history: Position, Symbol, Type, Volume, Price, S/L, T/P…",
    signature: ["symbol", "type", "volume"],
    headers: {
      ticket: ["position", "deal", "ticket", "order"],
      openTime: ["opentime", "time"],
      closeTime: ["closetime", "time"],
      symbol: ["symbol"],
      direction: ["type", "direction"],
      volume: ["volume", "size", "lots"],
      entryPrice: ["price", "openprice", "entryprice"],
      exitPrice: ["price", "closeprice", "exitprice"],
      stopPrice: ["sl", "stoploss"],
      profit: ["profit"],
      commission: ["commission", "fee"],
      swap: ["swap"],
      comment: ["comment"],
    },
  },
  {
    id: "ctrader",
    name: "cTrader",
    description: "History export: Deal ID / Position ID, Symbol, Direction, Volume, Entry price…",
    signature: ["symbol", "direction"],
    headers: {
      ticket: ["dealid", "positionid", "orderid", "id"],
      openTime: ["entrytime", "opentime", "openingtime", "time"],
      closeTime: ["closingtime", "closetime", "exittime"],
      symbol: ["symbol"],
      direction: ["direction", "side", "type"],
      volume: ["volume", "quantity", "lots"],
      entryPrice: ["entryprice", "openprice", "entry"],
      exitPrice: ["closingprice", "closeprice", "exitprice", "exit"],
      stopPrice: ["stoploss", "sl"],
      profit: ["netusd", "grossprofit", "profit", "netprofit", "pl"],
      commission: ["commission", "comm"],
      swap: ["swap"],
      comment: ["comment", "label"],
    },
  },
];

/**
 * Header names to try for each field when no profile matched.
 *
 * Deliberately broad. A wrong guess here costs the trader one correction at the
 * mapping step, which is a step they see either way; a missing guess costs them
 * thirteen.
 */
const GENERIC_HEADERS: Record<ImportField, string[]> = {
  ticket: ["ticket", "dealid", "positionid", "tradeid", "orderid", "order", "id", "reference"],
  openTime: ["opentime", "entrytime", "openingtime", "opened", "entrydate", "opendate", "datetime"],
  closeTime: [
    "closetime",
    "closingtime",
    "exittime",
    "closed",
    "closedate",
    "exitdate",
    "date",
    "time",
  ],
  symbol: ["symbol", "instrument", "item", "market", "pair", "ticker", "asset", "security"],
  direction: ["direction", "type", "side", "buysell", "action", "longshort", "position"],
  volume: ["volume", "size", "lots", "quantity", "qty", "units", "amount", "positionsize"],
  entryPrice: ["entryprice", "openprice", "openingprice", "entry", "priceopen", "fillprice"],
  exitPrice: ["exitprice", "closeprice", "closingprice", "exit", "priceclose"],
  stopPrice: ["stoploss", "sl", "stop", "stopprice"],
  profit: ["profit", "netprofit", "pnl", "pl", "grossprofit", "realisedpl", "realizedpl", "result"],
  commission: ["commission", "comm", "fee", "fees"],
  swap: ["swap", "interest", "financing", "rollover"],
  comment: ["comment", "comments", "note", "notes", "label", "description"],
};

export interface DetectionResult {
  mapping: ColumnMapping;
  /** The profile that matched, or undefined when this was a generic best effort. */
  profile?: BrokerProfile;
}

/**
 * Resolves header candidates to column indices, left to right, without reusing a
 * column.
 *
 * The no-reuse rule is what makes an MT4 statement work. Both its price columns
 * are called "Price", and both `entryPrice` and `exitPrice` list "price" as their
 * best candidate; claiming each match means entry takes column 6 and exit is
 * pushed to column 10, which is what the file means. Without it both would point
 * at column 6 and every imported trade would show a zero move and, with a mapped
 * profit, a win with no price change.
 */
function resolve(
  columns: CsvColumn[],
  headers: Partial<Record<ImportField, string[]>>,
  order: ImportField[],
): ColumnMapping {
  const normalised = columns.map((column) => normaliseHeader(column.name));
  const taken = new Set<number>();
  const mapping: ColumnMapping = {};

  for (const field of order) {
    const candidates = headers[field];
    if (!candidates) continue;

    let found: number | undefined;
    // Candidate order is the priority: an exact "openprice" should win over a
    // positional "price" match even when "price" appears earlier in the row.
    for (const candidate of candidates) {
      const index = normalised.findIndex(
        (header, position) => header === candidate && !taken.has(position),
      );
      if (index !== -1) {
        found = index;
        break;
      }
    }

    if (found !== undefined) {
      mapping[field] = found;
      taken.add(found);
    }
  }

  return mapping;
}

/**
 * Fields are resolved in this order rather than declaration order.
 *
 * Times and prices come first because they are the fields whose headers collide,
 * so they need first claim on the ambiguous columns. `comment` is last because
 * "note"-ish headers are the loosest match in the table and should only take a
 * column nothing else wanted.
 */
const RESOLUTION_ORDER: ImportField[] = [
  "ticket",
  "openTime",
  "closeTime",
  "symbol",
  "direction",
  "volume",
  "entryPrice",
  "exitPrice",
  "stopPrice",
  "profit",
  "commission",
  "swap",
  "comment",
];

function matchesSignature(columns: CsvColumn[], profile: BrokerProfile): boolean {
  const normalised = new Set(columns.map((column) => normaliseHeader(column.name)));
  return profile.signature.every((header) => normalised.has(header));
}

/** Whether a mapping has everything needed to build trades from a row. */
export function mappingIsComplete(mapping: ColumnMapping): boolean {
  const hasRequired = REQUIRED_IMPORT_FIELDS.every((field) => mapping[field] !== undefined);
  const hasTime = TIME_IMPORT_FIELDS.some((field) => mapping[field] !== undefined);
  return hasRequired && hasTime;
}

/**
 * Picks a profile by its signature and maps the columns, falling back to the
 * generic matcher.
 *
 * Profiles are tried in list order, so MT4 is tested before MT5 — an MT4 statement
 * satisfies the looser MT5 signature too, and the MT4 profile knows about "Item"
 * as the symbol column, which MT5's does not.
 */
export function detectMapping(columns: CsvColumn[]): DetectionResult {
  for (const profile of BROKER_PROFILES) {
    if (!matchesSignature(columns, profile)) continue;
    const mapping = resolve(columns, profile.headers, RESOLUTION_ORDER);
    // A signature match that cannot fill the required fields is not a match. Better
    // to hand the columns to the generic matcher than to show a confident broker
    // name over a mapping with holes in it.
    if (mappingIsComplete(mapping)) return { mapping, profile };
  }

  return { mapping: resolve(columns, GENERIC_HEADERS, RESOLUTION_ORDER) };
}
