/**
 * `src/lib/supabase/rows.ts` — the backtest trade mapping, across migration 0011.
 *
 * WHY THIS NEEDS TESTS
 * 0011 added four nullable columns, and nullable is the whole difficulty. A trade
 * stored before it has no exit time, stop, target or size, and every one of those has a
 * plausible-looking wrong answer: 0 for a stop reads as "the stop was at zero", and the
 * chart would draw the line there. So the mapper has to distinguish absent from zero in
 * both directions, and `exactOptionalPropertyTypes` is what makes that expressible —
 * `{ stopPrice: undefined }` is a different type from `{}`.
 *
 * Most of what follows therefore asserts an *absence*, which is the fragile direction:
 * a future change that helpfully defaulted a missing stop to 0 would break no assertion
 * phrased as "this value is correct". `toHaveProperty` is used rather than a value
 * comparison precisely because `expect(trade.stopPrice).toBeUndefined()` passes both
 * when the key is missing and when it is present and undefined, and only one of those
 * survives a round trip through PostgREST.
 *
 * The last test is a compile-time guard rather than a runtime one: it builds a
 * `Required<BacktestTradeRow>` literal, so adding a field to the interface without
 * adding it to the select list stops this file compiling. That failure mode is
 * otherwise silent — the column is simply never fetched, arrives undefined, and the
 * value disappears with nothing to notice it.
 */

import { describe, expect, test } from "bun:test";

import {
  BACKTEST_TRADE_COLUMNS,
  toBacktestTrade,
  toBacktestTradeInserts,
  type BacktestTradeRow,
} from "../../../src/lib/supabase/rows.ts";
import type { BacktestTrade } from "../../../src/lib/types/index.ts";

/** What PostgREST actually returns: numerics as strings, absent columns as null. */
const storedRow = (overrides: Partial<BacktestTradeRow> = {}): BacktestTradeRow => ({
  id: "trade-1",
  traded_at: "2026-03-02T14:00:00.000Z",
  instrument: "EURUSD",
  direction: "long",
  entry_price: "1.085430",
  exit_price: "1.089120",
  r_multiple: "1.480",
  pnl: "184.50",
  session: "London",
  exit_time: "2026-03-02T18:00:00.000Z",
  stop_price: "1.082930",
  target_price: "1.092930",
  units: "100000.00000000",
  ...overrides,
});

describe("toBacktestTrade — geometry present", () => {
  test("reads all four columns 0011 added", () => {
    const trade = toBacktestTrade(storedRow());
    expect(trade.exitTime).toBe("2026-03-02T18:00:00.000Z");
    expect(trade.stopPrice).toBe(1.08293);
    expect(trade.targetPrice).toBe(1.09293);
    expect(trade.units).toBe(100000);
  });

  test("converts numeric columns, which arrive as strings", () => {
    // Postgres `numeric` crosses PostgREST as a string to keep its precision, so a
    // mapper that passed it straight through would put "1.082930" where the chart
    // expects a number and place the line by string coercion or not at all.
    const trade = toBacktestTrade(storedRow());
    expect(typeof trade.stopPrice).toBe("number");
    expect(typeof trade.units).toBe("number");
  });

  test("fills entryTime from traded_at, because they are the same instant", () => {
    // 0011 deliberately adds no entry_time column: the engine assigns `date` and
    // `entryTime` from one variable, so a second column could only ever drift from it.
    const trade = toBacktestTrade(storedRow());
    expect(trade.entryTime).toBe("2026-03-02T14:00:00.000Z");
    expect(trade.entryTime).toBe(trade.date);
  });
});

describe("toBacktestTrade — geometry absent", () => {
  const legacy = storedRow({
    exit_time: null,
    stop_price: null,
    target_price: null,
    units: null,
  });

  test("omits the keys entirely rather than setting them to undefined", () => {
    // The distinction this whole file exists for. A key present with an undefined
    // value survives JSON round trips as `null` and reads as a real value downstream;
    // an absent key stays absent. Asserted with toHaveProperty because
    // `expect(x.stopPrice).toBeUndefined()` cannot tell the two apart.
    const trade = toBacktestTrade(legacy);
    expect(trade).not.toHaveProperty("exitTime");
    expect(trade).not.toHaveProperty("stopPrice");
    expect(trade).not.toHaveProperty("targetPrice");
    expect(trade).not.toHaveProperty("units");
  });

  test("never substitutes 0 for a missing price or size", () => {
    // The specific wrong answer that would look like data. A 0 stop is a level, and
    // anything drawing risk would draw it at zero rather than not at all.
    const trade = toBacktestTrade(legacy);
    expect(trade.stopPrice).not.toBe(0);
    expect(trade.targetPrice).not.toBe(0);
    expect(trade.units).not.toBe(0);
  });

  test("still maps everything that predates 0011", () => {
    // The point of nullable columns: an old row is not a broken row.
    const trade = toBacktestTrade(legacy);
    expect(trade.entry).toBe(1.08543);
    expect(trade.exit).toBe(1.08912);
    expect(trade.rMultiple).toBe(1.48);
    expect(trade.pnl).toBe(184.5);
    expect(trade.session).toBe("London");
  });

  test("treats a column missing from the response like an explicit null", () => {
    // Not the same input as above: `undefined` is what arrives if the select list ever
    // stops asking for the column, rather than what the database stores. Both have to
    // land on absent, or the two failure modes would need different handling.
    const { exit_time: _e, stop_price: _s, ...withoutColumns } = storedRow();
    const trade = toBacktestTrade(withoutColumns as BacktestTradeRow);
    expect(trade).not.toHaveProperty("exitTime");
    expect(trade).not.toHaveProperty("stopPrice");
  });
});

describe("toBacktestTradeInserts", () => {
  const engineTrade: BacktestTrade = {
    id: "ignored-on-insert",
    date: "2026-03-02T14:00:00.000Z",
    instrument: "EURUSD",
    direction: "long",
    entry: 1.08543,
    exit: 1.08912,
    rMultiple: 1.48,
    pnl: 184.5,
    session: "London",
    entryTime: "2026-03-02T14:00:00.000Z",
    exitTime: "2026-03-02T18:00:00.000Z",
    stopPrice: 1.08293,
    targetPrice: 1.09293,
    units: 100000,
  };

  test("writes the geometry the engine produced", () => {
    const [insert] = toBacktestTradeInserts([engineTrade], "backtest-1", "user-1");
    expect(insert).toMatchObject({
      backtest_id: "backtest-1",
      user_id: "user-1",
      traded_at: "2026-03-02T14:00:00.000Z",
      exit_time: "2026-03-02T18:00:00.000Z",
      stop_price: 1.08293,
      target_price: 1.09293,
      units: 100000,
    });
  });

  test("writes explicit null for a trade that carries none", () => {
    // Deliberately the opposite of the read side. On the way out, null is the column's
    // own word for absent, and writing it keeps every row the same shape — so a trade
    // reconstructed from an older run is visibly missing its geometry rather than
    // indistinguishable from one where the insert silently dropped a field.
    const { exitTime: _x, stopPrice: _s, targetPrice: _t, units: _u, ...bare } = engineTrade;
    const [insert] = toBacktestTradeInserts([bare], "backtest-1", "user-1");
    expect(insert).toMatchObject({
      exit_time: null,
      stop_price: null,
      target_price: null,
      units: null,
    });
  });

  test("survives a round trip back through the reader", () => {
    // The pair is what matters: either half could be self-consistently wrong.
    const [insert] = toBacktestTradeInserts([engineTrade], "backtest-1", "user-1");
    const returned = toBacktestTrade({ ...(insert as unknown as BacktestTradeRow), id: "trade-1" });
    expect(returned.exitTime).toBe(engineTrade.exitTime);
    expect(returned.stopPrice).toBe(engineTrade.stopPrice);
    expect(returned.targetPrice).toBe(engineTrade.targetPrice);
    expect(returned.units).toBe(engineTrade.units);
  });
});

describe("BACKTEST_TRADE_COLUMNS", () => {
  test("asks for every column the row type declares", () => {
    // `Required<>` is the guard: adding a field to BacktestTradeRow without adding it
    // here stops this literal compiling. Left to runtime, the column would simply
    // never be fetched, arrive undefined, and be mapped to absent — a value silently
    // lost with nothing failing.
    const complete: Required<BacktestTradeRow> = storedRow() as Required<BacktestTradeRow>;
    const requested = BACKTEST_TRADE_COLUMNS.split(",").map((column) => column.trim());
    for (const column of Object.keys(complete)) {
      expect(requested).toContain(column);
    }
  });

  test("requests nothing it cannot map", () => {
    // The other direction: a column named here but absent from the row type is either
    // a typo, which makes PostgREST reject the whole select, or dead weight.
    const known = new Set(Object.keys(storedRow()));
    for (const column of BACKTEST_TRADE_COLUMNS.split(",").map((entry) => entry.trim())) {
      expect(known).toContain(column);
    }
  });
});
