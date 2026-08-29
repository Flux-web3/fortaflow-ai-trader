/**
 * `src/lib/supabase/rows.ts` — the row mappings whose difficulty is nullability.
 *
 * WHY THIS NEEDS TESTS
 * 0011 added four nullable columns, and nullable is the whole difficulty. A trade
 * stored before it has no exit time, stop, target or size, and every one of those has a
 * plausible-looking wrong answer: 0 for a stop reads as "the stop was at zero", and the
 * chart would draw the line there. So the mapper has to distinguish absent from zero in
 * both directions, and `exactOptionalPropertyTypes` is what makes that expressible —
 * `{ stopPrice: undefined }` is a different type from `{}`.
 *
 * `toAlert` is here for the same reason with a worse failure mode. `alerts.last_checked_at`
 * is null on every row in the database, because no alert evaluator exists; the mapper used
 * to substitute `created_at`, so both alert screens printed "Last checked" followed by the
 * moment the trader pressed save. That is not a formatting slip — it is the app claiming to
 * be watching the market. The tests below pin the absence, and pin it against that exact
 * substitution rather than against undefined in general.
 *
 * Most of what follows therefore asserts an *absence*, which is the fragile direction:
 * a future change that helpfully defaulted a missing stop to 0 would break no assertion
 * phrased as "this value is correct". `toHaveProperty` is used rather than a value
 * comparison precisely because `expect(trade.stopPrice).toBeUndefined()` passes both
 * when the key is missing and when it is present and undefined, and only one of those
 * survives a round trip through PostgREST.
 *
 * The column-list tests are compile-time guards rather than runtime ones: they build a
 * `Required<…Row>` literal, so adding a field to the interface without adding it to the
 * select list stops this file compiling. That failure mode is otherwise silent — the
 * column is simply never fetched, arrives undefined, and the value disappears with
 * nothing to notice it.
 */

import { describe, expect, test } from "bun:test";

import {
  ALERT_COLUMNS,
  BACKTEST_TRADE_COLUMNS,
  toAlert,
  toBacktestTrade,
  toBacktestTradeInserts,
  toBrokerConnection,
  type AlertRow,
  type BacktestTradeRow,
  type BrokerConnectionRow,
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

/**
 * An alert as PostgREST returns it. Defaults are the state every row in the database is
 * actually in: never checked, never triggered, every condition still pending.
 */
const alertRow = (overrides: Partial<AlertRow> = {}): AlertRow => ({
  id: "alert-1",
  user_id: "user-1",
  strategy_id: "strategy-1",
  strategy_name: "London sweep",
  name: "London sweep watch",
  instrument: "EUR/USD",
  timeframe: "H1",
  status: "active",
  natural_language: "Price sweeps the Asia session low and RSI is above 40",
  conditions: [
    { id: "ac-0", label: "Price sweeps the Asia session low", state: "pending" },
    { id: "ac-1", label: "RSI is above 40", state: "pending" },
  ],
  channels: ["in-app"],
  created_at: "2026-08-20T09:14:00.000Z",
  last_checked_at: null,
  triggered_at: null,
  strategies: { name: "London sweep" },
  ...overrides,
});

describe("toAlert — last_checked_at", () => {
  test("leaves lastCheckedAt absent when the column is null", () => {
    const alert = toAlert(alertRow());
    expect(alert).not.toHaveProperty("lastCheckedAt");
  });

  test("does not fall back to the creation time", () => {
    // The regression this file exists for. `created_at` is populated on every row, so a
    // `?? row.created_at` fallback type-checks, satisfies "lastCheckedAt is a string",
    // and makes both alert screens report a check that never happened. Asserting the
    // absence alone would not catch a future fallback onto some *other* timestamp, so
    // this pins the specific value that was wrong — while confirming createdAt itself
    // still arrives, which is what makes the substitution tempting.
    const alert = toAlert(alertRow({ created_at: "2026-08-20T09:14:00.000Z" }));
    expect(alert.createdAt).toBe("2026-08-20T09:14:00.000Z");
    expect(alert.lastCheckedAt).not.toBe("2026-08-20T09:14:00.000Z");
    expect(alert).not.toHaveProperty("lastCheckedAt");
  });

  test("passes the column through once something writes it", () => {
    // No evaluator exists yet, so this path is unreachable in production today. It is
    // tested because the absence above must not be implemented as a hardcoded drop: the
    // day an evaluator lands, the value has to appear without touching the mapper.
    const alert = toAlert(alertRow({ last_checked_at: "2026-08-26T21:00:00.000Z" }));
    expect(alert.lastCheckedAt).toBe("2026-08-26T21:00:00.000Z");
  });
});

describe("toAlert — the other nullable columns", () => {
  test("leaves triggeredAt absent until the alert fires", () => {
    expect(toAlert(alertRow())).not.toHaveProperty("triggeredAt");
  });

  test("reads triggeredAt when it is set", () => {
    const alert = toAlert(alertRow({ triggered_at: "2026-08-25T13:05:00.000Z" }));
    expect(alert.triggeredAt).toBe("2026-08-25T13:05:00.000Z");
  });

  test("drops strategyId when the strategy is gone", () => {
    // Deliberate: the pages render their "view strategy" link off the presence of this
    // key, and a link to a deleted row is worse than no link.
    const alert = toAlert(alertRow({ strategy_id: null }));
    expect(alert).not.toHaveProperty("strategyId");
  });

  test("prefers the joined strategy name over the denormalised copy", () => {
    const alert = toAlert(alertRow({ strategy_name: "Stale name" }));
    expect(alert.strategyName).toBe("London sweep");
  });

  test("falls back to the stored name when the join returns nothing", () => {
    const alert = toAlert(alertRow({ strategies: null, strategy_name: "London sweep" }));
    expect(alert.strategyName).toBe("London sweep");
  });

  test("leaves strategyName absent when the alert never had a strategy", () => {
    const alert = toAlert(alertRow({ strategies: null, strategy_name: "", strategy_id: null }));
    expect(alert).not.toHaveProperty("strategyName");
  });
});

describe("toAlert — array columns", () => {
  test("keeps the stored conditions and their pending state", () => {
    const alert = toAlert(alertRow());
    expect(alert.conditions).toHaveLength(2);
    expect(alert.conditions.every((condition) => condition.state === "pending")).toBe(true);
  });

  test("substitutes an empty list rather than null conditions", () => {
    // A null here would crash both screens on `.map` and `.length`. The column is
    // `not null` in 0001, so this guards a wire-level surprise, not a schema one.
    const alert = toAlert(alertRow({ conditions: null as unknown as AlertRow["conditions"] }));
    expect(alert.conditions).toEqual([]);
  });

  test("defaults channels to in-app, matching the column default", () => {
    const alert = toAlert(alertRow({ channels: null as unknown as AlertRow["channels"] }));
    expect(alert.channels).toEqual(["in-app"]);
  });
});

describe("ALERT_COLUMNS", () => {
  test("asks for every column the row type declares", () => {
    const complete: Required<AlertRow> = alertRow() as Required<AlertRow>;
    const requested = ALERT_COLUMNS.split(",").map((column) =>
      // `strategies (name)` is an embedded resource, not a column — the relation name is
      // what the row type declares, so the projection is trimmed off before comparing.
      column.trim().replace(/\s*\(.*$/, ""),
    );
    for (const column of Object.keys(complete)) {
      expect(requested).toContain(column);
    }
  });

  test("requests nothing it cannot map", () => {
    const known = new Set(Object.keys(alertRow()));
    for (const column of ALERT_COLUMNS.split(",").map((entry) =>
      entry.trim().replace(/\s*\(.*$/, ""),
    )) {
      expect(known).toContain(column);
    }
  });
});

/**
 * `toBrokerConnection` is where provider text becomes something a screen will draw.
 *
 * `last_error` is the one field on this row that MetaApi writes the wording of, and
 * `BrokerConnection.lastError` is documented as "a sentence for the user". Those two
 * facts were in conflict in production, in two different ways. A sync failure stored the
 * provider's message verbatim, and a card on /accounts drew it with our own account uuid
 * and a transaction id still in it. Then, once the ids were being stripped, the same path
 * drew a sentence telling the trader to top up an account that was not theirs.
 *
 * Three separate components render this string, so both answers belong at the mapper: that
 * is what makes a fourth unable to reintroduce either problem, and why the assertions are
 * here rather than in any one of them.
 */
const connectionRow = (overrides: Partial<BrokerConnectionRow> = {}): BrokerConnectionRow => ({
  id: "conn-1",
  platform: "mt5",
  label: "RoboForex-ECN 67208100",
  account_login: "67208100",
  server: "RoboForex-ECN",
  is_live: false,
  status: "error",
  broker_name: "RoboForex",
  currency: "USD",
  balance: "10000.00",
  equity: "10000.00",
  leverage: 100,
  last_synced_at: null,
  last_error: "",
  synced_trades: 0,
  created_at: "2026-08-29T09:00:00.000Z",
  ...overrides,
});

describe("toBrokerConnection", () => {
  test("strips the ids the provider quoted back at us", () => {
    const connection = toBrokerConnection(
      connectionRow({
        last_error:
          "It seems like the account 5d53f294-24da-4618-bd53-2c9b9142f7cd is not connected to broker yet, please retry in a few minutes. (f691bd5df8384874a7367d9364e26cbd)",
      }),
    );

    expect(connection.lastError).not.toContain("5d53f294");
    expect(connection.lastError).not.toContain("f691bd5d");
    expect(connection.lastError).toBe(
      "It seems like the account is not connected to broker yet, please retry in a few minutes.",
    );
  });

  test("an error with nothing to hide is unchanged", () => {
    const stored = "The broker rejected the password for this account.";
    expect(toBrokerConnection(connectionRow({ last_error: stored })).lastError).toBe(stored);
  });

  test("a healthy connection still reports no error", () => {
    // The scrubber trims, so a column that is empty must not become anything else — the
    // card decides whether to draw the warning box on this string being falsy.
    expect(toBrokerConnection(connectionRow()).lastError).toBe("");
  });

  test("does not pass on a provider sentence that bills the wrong person", () => {
    /*
     * The second half of the same conflict, and the half that scrubbing cannot reach.
     * MetaApi answers a refusal on FortaFlow's own unpaid balance with:
     *
     *   "To allow trading account deployment please top up your account. (914b9db1…)"
     *
     * Stripping the id leaves that sentence id-free and still wrong: it appeared on this
     * exact row — a demo account, status `error`, NEEDS ATTENTION — and told a trader whose
     * account number, password and server were all fine to go and pay for something that
     * would not have helped. `describeBrokerFailure` had always declined to repeat it; the
     * mapper reached the screen without asking.
     *
     * Asserted at the mapper rather than only on the policy function, because the defect
     * was this call site choosing the weaker helper, and that is what could come back.
     */
    const connection = toBrokerConnection(
      connectionRow({
        last_error:
          "To allow trading account deployment please top up your account. (914b9db11bba4d31bb6d2ca134c20ef0)",
      }),
    );

    expect(connection.lastError).not.toContain("top up your account");
    expect(connection.lastError).not.toContain("914b9db1");
    expect(connection.lastError).toContain("not yours");
    // One line: three components draw this, and the one on /accounts uses a plain <p>.
    expect(connection.lastError).not.toContain("\n");
  });

  test("still says which terminal, from the row's own platform", () => {
    // The mapper has the platform to hand, so the sentence should not have to guess.
    const mt4 = toBrokerConnection(
      connectionRow({
        platform: "mt4",
        last_error: "To allow trading account deployment please top up your account.",
      }),
    );

    expect(mt4.lastError).toContain("MetaTrader 4");
  });
});
