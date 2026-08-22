/**
 * Column auto-detection in `src/lib/import/brokers.ts`, against the header rows
 * brokers actually emit.
 *
 * WHAT THIS IS GUARDING
 * The header row is the only thing the importer has to work out which column means
 * what, and the brokers disagree about every name: the symbol is `Item` in MT4,
 * `Symbol` in MT5, `Instrument` in a generic export; the side is `Type`, `Direction`
 * or `Side`; the size is `Size`, `Volume` or `Qty`; the result is `Profit`,
 * `Net USD` or `Realised P/L`.
 *
 * The case that matters most is not a naming variant, though — it is that MT4 emits
 * two columns both called `Price` (the open and the close) and MT5 emits two `Price`
 * and two `Time`. A matcher that keys by header name maps entry and exit to the same
 * column, and then every imported trade shows a zero price move, a zero R multiple
 * and a P&L that cannot be reconciled with either. Nothing errors. So the tests
 * below assert on the resolved column *indices*, not on whether a field was mapped
 * at all, because "mapped" is exactly the state the bug also produces.
 *
 * The second thing being guarded is the refusal. An MT5 *deals* export has one row
 * per fill and therefore no round-trip exit price anywhere in the file. The right
 * answer is to report the mapping incomplete and send the trader back for a
 * Positions export, not to substitute the entry price and import a file of
 * breakevens.
 */

import { describe, expect, test } from "bun:test";

import {
  detectMapping,
  mappingIsComplete,
  normaliseHeader,
} from "../../../src/lib/import/brokers.ts";
import type { CsvColumn } from "../../../src/lib/import/csv.ts";

/**
 * Columns as the reader would hand them over: header text in file order.
 *
 * `label` is set to the raw name rather than to the disambiguated form that
 * `columnsFrom` produces, deliberately — the matcher must resolve repeated names
 * from the column order, not from a label that has already solved the problem for
 * it.
 */
const cols = (...names: string[]): CsvColumn[] =>
  names.map((name, index) => ({ index, name, label: name }));

describe("normaliseHeader", () => {
  // One canonical form, so a profile lists a field name once instead of once per
  // punctuation style. The variants below are all spellings of the same header seen
  // across MT4, MT5, cTrader and hand-edited exports.
  test("collapses spaces and case", () => {
    expect(normaliseHeader("Open Time")).toBe("opentime");
  });

  test("collapses underscores", () => {
    expect(normaliseHeader("open_time")).toBe("opentime");
  });

  test("collapses camel case", () => {
    expect(normaliseHeader("OpenTime")).toBe("opentime");
  });

  test("collapses hyphens", () => {
    expect(normaliseHeader("Open-Time")).toBe("opentime");
  });

  test("collapses the slash in MT4's spaced-out S / L", () => {
    // MT4 writes the stop-loss header with spaces around the slash. Without this the
    // stop column goes unmapped and every trade in the file loses its R multiple.
    expect(normaliseHeader("S / L")).toBe("sl");
  });

  test("drops a parenthetical unit", () => {
    // Brokers append the account currency to the money columns — `Profit (USD)`,
    // `Profit (EUR)` — so keeping it would need one alias per currency.
    expect(normaliseHeader("Profit (USD)")).toBe("profit");
  });
});

describe("an MT4 closed-position statement", () => {
  // The real header row: two columns called Price, the symbol called Item, the
  // volume called Size, the stop called "S / L", and a take-profit column that must
  // not be mistaken for either price.
  const { mapping, profile } = detectMapping(
    cols(
      "Ticket",
      "Open Time",
      "Type",
      "Size",
      "Item",
      "Price",
      "S / L",
      "T / P",
      "Close Time",
      "Price",
      "Commission",
      "Taxes",
      "Swap",
      "Profit",
    ),
  );

  test("is recognised as MT4", () => {
    expect(profile?.id).toBe("mt4");
  });

  test("resolves the two Price columns to entry and exit by position", () => {
    // The headline bug this file exists to prevent. Both columns are called Price,
    // so a name-keyed matcher maps entry and exit to the same index and every trade
    // imports with a zero price move.
    expect(mapping.entryPrice).toBe(5);
    expect(mapping.exitPrice).toBe(9);
    expect(mapping.entryPrice !== mapping.exitPrice).toBe(true);
  });

  test("maps MT4's own names for the symbol, side and size", () => {
    expect(mapping.symbol).toBe(4);
    expect(mapping.direction).toBe(2);
    expect(mapping.volume).toBe(3);
  });

  test("maps the stop loss and both timestamps", () => {
    expect(mapping.stopPrice).toBe(6);
    expect(mapping.openTime).toBe(1);
    expect(mapping.closeTime).toBe(8);
  });

  test("maps the three money columns the net result is built from", () => {
    expect(mapping.profit).toBe(13);
    expect(mapping.commission).toBe(10);
    expect(mapping.swap).toBe(12);
  });

  test("leaves the take-profit column unmapped", () => {
    // `T / P` normalises to `tp`, one character from `sl`. Mapping it as the stop
    // would compute R against the target instead of the risk, which inverts the
    // sign of the R multiple on every trade that hit its stop.
    expect(Object.values(mapping).includes(7)).toBe(false);
  });

  test("is complete enough to import", () => {
    expect(mappingIsComplete(mapping)).toBe(true);
  });
});

describe("an MT5 positions-history export", () => {
  // MT5 duplicates both Time and Price, and calls the ticket `Position` — a word a
  // careless direction matcher could also claim.
  const { mapping, profile } = detectMapping(
    cols(
      "Position",
      "Time",
      "Symbol",
      "Type",
      "Volume",
      "Price",
      "S/L",
      "T/P",
      "Time",
      "Price",
      "Commission",
      "Swap",
      "Profit",
    ),
  );

  test("is recognised as a MetaTrader profile", () => {
    // Which of the two MT profiles claims it does not matter — the field names
    // overlap heavily and both resolve the duplicates by position. What matters is
    // that it is not treated as an unknown broker.
    expect(profile?.id === "mt5" || profile?.id === "mt4").toBe(true);
  });

  test("reads Position as the ticket and still finds the side under Type", () => {
    expect(mapping.ticket).toBe(0);
    expect(mapping.direction).toBe(3);
  });

  test("resolves the duplicated Time and Price columns by position", () => {
    // Same failure as MT4's two Price columns, doubled: a name-keyed matcher gives
    // the trade one timestamp for both ends as well as one price for both ends.
    expect(mapping.openTime).toBe(1);
    expect(mapping.closeTime).toBe(8);
    expect(mapping.entryPrice).toBe(5);
    expect(mapping.exitPrice).toBe(9);
  });

  test("is complete enough to import", () => {
    expect(mappingIsComplete(mapping)).toBe(true);
  });
});

describe("an MT5 deals export, which is the wrong export", () => {
  // A deals export is one row per fill, so it has a single Time and a single Price
  // and a round-trip exit price does not exist anywhere in the file.
  const { mapping } = detectMapping(
    cols("Deal", "Time", "Symbol", "Type", "Volume", "Price", "Commission", "Profit"),
  );

  test("claims the one Time column as the close time", () => {
    // The MT5 profile cannot fill `exitPrice` here, so detection falls through to
    // the generic matcher, which reads a bare `Time` as the close. That is the right
    // reading rather than an accident: `closeTime` is what supplies the trade date,
    // because the close is when the result was known.
    expect(mapping.closeTime).toBe(1);
    // Left unset rather than pointed at the same column, so nothing downstream can
    // believe it knows how long the trade was held.
    expect(mapping.openTime).toBeUndefined();
    expect(mapping.closeTime !== undefined).toBe(true);
  });

  test("reports the mapping incomplete instead of faking an exit price", () => {
    // The refusal is the feature. Substituting the entry price would import a file
    // of breakeven trades that survive validation, sit in the journal forever and
    // drag every expectancy figure towards zero. The trader needs to re-export from
    // the Positions tab, and only an incomplete mapping tells them so.
    expect(mapping.exitPrice).toBeUndefined();
    expect(mappingIsComplete(mapping)).toBe(false);
  });
});

describe("a cTrader history export", () => {
  const { mapping, profile } = detectMapping(
    cols(
      "Deal ID",
      "Position ID",
      "Symbol",
      "Direction",
      "Volume",
      "Entry price",
      "Closing price",
      "Stop loss",
      "Opening time",
      "Closing time",
      "Commission",
      "Swap",
      "Net USD",
    ),
  );

  test("is recognised as cTrader", () => {
    expect(profile?.id).toBe("ctrader");
  });

  test("maps cTrader's own vocabulary for the prices and the result", () => {
    // Nothing here is called Price, Type or Profit. `Closing price` rather than
    // `Exit price`, `Net USD` rather than `Profit` — currency-suffixed, which is why
    // `normaliseHeader` drops parentheticals and why the profile carries aliases.
    expect(mapping.entryPrice).toBe(5);
    expect(mapping.exitPrice).toBe(6);
    expect(mapping.stopPrice).toBe(7);
    expect(mapping.profit).toBe(12);
    expect(mapping.direction).toBe(3);
  });

  test("is complete enough to import", () => {
    expect(mappingIsComplete(mapping)).toBe(true);
  });
});

describe("a generic export from an unknown broker", () => {
  // No profile will match this, so it is the generic matcher's own work. Prop-firm
  // dashboards and spreadsheet journals look like this, and they are a large share
  // of real uploads.
  const { mapping, profile } = detectMapping(
    cols("Instrument", "Side", "Qty", "Fill Price", "Exit Price", "Realised P/L", "Close Date"),
  );

  test("claims no broker", () => {
    // Reported as unknown rather than as a near-miss profile, because the profile
    // name is shown to the trader as "we recognised this as an MT4 statement" and
    // being wrong about that costs their trust in the numbers behind it.
    expect(profile).toBeUndefined();
  });

  test("maps every field from its synonym", () => {
    expect(mapping.symbol).toBe(0);
    expect(mapping.direction).toBe(1);
    expect(mapping.volume).toBe(2);
    expect(mapping.entryPrice).toBe(3);
    expect(mapping.exitPrice).toBe(4);
    expect(mapping.profit).toBe(5);
    expect(mapping.closeTime).toBe(6);
  });

  test("is complete enough to import", () => {
    expect(mappingIsComplete(mapping)).toBe(true);
  });
});

describe("an export with no stop-loss column", () => {
  const { mapping } = detectMapping(
    cols("Symbol", "Direction", "Entry price", "Exit price", "Profit", "Close time"),
  );

  test("maps no stop but is still importable", () => {
    expect(mapping.stopPrice).toBeUndefined();
    // What is lost without a stop is the R multiple, not the trade. Refusing the
    // file would cost the trader their whole history to protect one derived metric;
    // the importer imports and discloses instead.
    expect(mappingIsComplete(mapping)).toBe(true);
  });
});

describe("a file that is not a trade export at all", () => {
  const { mapping, profile } = detectMapping(cols("Foo", "Bar", "Baz"));

  test("maps nothing and says so", () => {
    // The trader uploaded the wrong file. Mapping one column by coincidence and
    // then reporting "1 of 6 required fields found" is a worse message than
    // reporting nothing found, and a partial mapping is what a matcher that scores
    // loosely would produce here.
    expect(profile).toBeUndefined();
    expect(Object.keys(mapping)).toHaveLength(0);
    expect(mappingIsComplete(mapping)).toBe(false);
  });
});
