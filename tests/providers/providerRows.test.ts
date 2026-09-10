import { describe, expect, test } from "bun:test";

import {
  ageMsOf,
  mapUsableRows,
  parseConnectionStatus,
  parseEnvironment,
  parseOrderStatus,
  parseOrderType,
  parseSide,
  PROVIDER_STALE_AFTER_MS,
  stalenessOf,
  toProviderAccount,
  toProviderAccountWithConnection,
  toProviderExecution,
  toProviderOrder,
  toProviderPosition,
  type ProviderAccountRow,
  type ProviderExecutionRow,
  type ProviderOrderRow,
  type ProviderPositionRow,
} from "../../src/lib/supabase/providerRows.ts";

/**
 * The `provider_*` row mappers and the freshness rule.
 *
 * WHAT IS TESTED HERE AND WHY IT IS ONLY THIS
 * Everything in this file is a pure function of a plain object. There is no harness in
 * this repo for mocking the browser Supabase client, and `tsconfig.tests.json` records
 * why one would not help: Bun cannot resolve the `npm:` specifier behind
 * `@supabase/supabase-js`, so a test that transitively imports
 * `src/lib/supabase/client.ts` cannot run at all. `providerService.ts` imports it, and is
 * therefore out of reach from here — which is the reason the staleness rule lives in
 * `providerRows.ts`, whose every import is `import type` and so erases to nothing at
 * runtime. Query construction in the service is left to typechecking and to review.
 *
 * The rows below are shaped the way PostgREST actually returns them rather than the way
 * the schema declares them: `numeric` arrives as a string whenever precision demands it,
 * and a column belonging to an unapplied migration is missing from the object rather than
 * null. Both are the cases the mappers exist to absorb, so both appear here literally.
 */

const accountRow = (overrides: Partial<ProviderAccountRow> = {}): ProviderAccountRow => ({
  id: "account-1",
  connection_id: "connection-1",
  login: "5128834",
  server: "ICMarketsSC-Demo",
  provider_name: "IC Markets",
  label: "MT5 5128834",
  currency: "USD",
  environment: "demo",
  segment: "trading",
  balance: "10000.50",
  equity: "10120.25",
  margin_used: "250.00",
  margin_free: "9870.25",
  margin_level: "4048.1000",
  leverage: "500.0000",
  unrealised_pnl: "119.75",
  observed_at: "2026-09-10T08:30:00+00:00",
  last_synced_at: "2026-09-10T08:30:05+00:00",
  ...overrides,
});

const positionRow = (overrides: Partial<ProviderPositionRow> = {}): ProviderPositionRow => ({
  id: "position-1",
  account_id: "account-1",
  external_id: "394871223",
  provider_symbol: "EURUSD.pro",
  symbol: "EURUSD.PRO",
  side: "long",
  quantity: "0.50",
  entry_price: "1.08421",
  mark_price: "1.08655",
  stop_loss: "1.08000",
  take_profit: "1.09500",
  swap: "-1.42",
  commission: "-3.50",
  unrealised_pnl: "117.00",
  leverage: "500.0000",
  margin: "108.42",
  opened_at: "2026-09-09T14:02:11+00:00",
  provider_updated_at: "2026-09-10T08:30:00+00:00",
  ...overrides,
});

const orderRow = (overrides: Partial<ProviderOrderRow> = {}): ProviderOrderRow => ({
  id: "order-1",
  account_id: "account-1",
  external_id: "394871999",
  provider_symbol: "EURUSD.pro",
  symbol: "EURUSD.PRO",
  side: "buy",
  type: "limit",
  status: "open",
  quantity: "1.00",
  filled_quantity: "0",
  price: "1.08100",
  average_price: null,
  stop_price: null,
  stop_loss: "1.07800",
  take_profit: "1.08900",
  placed_at: "2026-09-10T07:15:00+00:00",
  provider_updated_at: null,
  ...overrides,
});

/**
 * Note what this factory leaves out: `commission` and `swap`.
 *
 * That is the pre-0014 response, and it is the default here on purpose — the absent case
 * is the one a mapper is most likely to regress on, because a row that merely has nulls
 * still typechecks either way. Tests that want the post-0014 shape pass them explicitly.
 */
const executionRow = (overrides: Partial<ProviderExecutionRow> = {}): ProviderExecutionRow => ({
  id: "execution-1",
  account_id: "account-1",
  external_id: "88213344",
  order_external_id: "394871999",
  position_external_id: "394871223",
  provider_symbol: "EURUSD.pro",
  symbol: "EURUSD.PRO",
  side: "sell",
  quantity: "0.50",
  price: "1.08655",
  fee: "-4.92",
  fee_currency: "USD",
  realised_pnl: "117.00",
  executed_at: "2026-09-10T08:29:58+00:00",
  ...overrides,
});

describe("reading a synced account", () => {
  test("coerces the numeric columns PostgREST sent as strings into numbers", () => {
    // The whole class of "NaN in the chart" bug starts here: a balance that stays a
    // string survives assignment to a `number` field through a cast and only fails
    // later, in whichever arithmetic touches it first.
    const account = toProviderAccount(accountRow());
    expect(account.balance).toBe(10000.5);
    expect(account.equity).toBe(10120.25);
    expect(account.marginLevel).toBe(4048.1);
    expect(account.leverage).toBe(500);
  });

  test("keeps an unreported balance null rather than reading it as zero", () => {
    // A zero balance and an account that did not report one look identical once a `?? 0`
    // has run, and only one of them is a reason to stop trading.
    const account = toProviderAccount(accountRow({ balance: null, equity: null }));
    expect(account.balance).toBeNull();
    expect(account.equity).toBeNull();
  });

  test("treats a margin level absent before migration 0012 as not reported", () => {
    // `margin_level` arrives from 0012. Against a database without it the key is missing
    // from the response rather than null, and reading that as 0 would put every account
    // at a margin level brokers stop out at.
    const account = toProviderAccount(accountRow({ margin_level: undefined }));
    expect(account.marginLevel).toBeNull();
  });

  test("does not let an unrecognised environment read as live", () => {
    // The one directional guarantee the vocabulary carries. A widened enum must not be
    // able to promote a play-money account onto the live badge.
    expect(toProviderAccount(accountRow({ environment: "paper" })).environment).toBe("demo");
    expect(toProviderAccount(accountRow({ environment: null })).environment).toBe("demo");
  });

  test("passes a real environment through untouched", () => {
    expect(toProviderAccount(accountRow({ environment: "live" })).environment).toBe("live");
  });

  test("reports a login and a server the provider did not send as null, not as ''", () => {
    const account = toProviderAccount(accountRow({ login: null, server: null }));
    expect(account.login).toBeNull();
    expect(account.server).toBeNull();
  });

  test("falls back to the column's own default for a segment that is missing", () => {
    expect(toProviderAccount(accountRow({ segment: undefined })).segment).toBe("trading");
  });

  test("takes the connection's status, slug and label from the embedded row", () => {
    const withConnection = toProviderAccountWithConnection(
      accountRow({
        provider_connections: {
          id: "connection-1",
          provider_id: "metatrader",
          label: "IC Markets demo",
          status: "connected",
        },
      }),
    );
    expect(withConnection.connectionId).toBe("connection-1");
    expect(withConnection.provider).toBe("metatrader");
    expect(withConnection.connectionLabel).toBe("IC Markets demo");
    expect(withConnection.connectionStatus).toBe("connected");
  });

  test("keeps the account's identity when the embedded connection is missing", () => {
    // The embed can come back null where RLS filtered the parent, and losing the status
    // is survivable. Losing `connectionId` would orphan the row, so it is read from the
    // account's own column instead of from the embed.
    const withConnection = toProviderAccountWithConnection(accountRow());
    expect(withConnection.connectionId).toBe("connection-1");
    expect(withConnection.connectionStatus).toBe("disconnected");
    expect(withConnection.provider).toBe("");
  });
});

describe("reading an open position", () => {
  test("maps every figure the broker reported", () => {
    const position = toProviderPosition(positionRow());
    expect(position?.side).toBe("long");
    expect(position?.quantity).toBe(0.5);
    expect(position?.entryPrice).toBe(1.08421);
    expect(position?.stopLoss).toBe(1.08);
    expect(position?.takeProfit).toBe(1.095);
    expect(position?.externalId).toBe("394871223");
    expect(position?.providerSymbol).toBe("EURUSD.pro");
  });

  test("keeps an unset stop loss distinct from a stop loss at zero", () => {
    // The distinction this whole null convention exists for: one of these trades has no
    // protection and the other has protection at a price. A `?? 0` renders both the same.
    expect(toProviderPosition(positionRow({ stop_loss: null }))?.stopLoss).toBeNull();
    expect(toProviderPosition(positionRow({ stop_loss: "0" }))?.stopLoss).toBe(0);
  });

  test("preserves the sign MetaTrader books a swap and a commission with", () => {
    const position = toProviderPosition(positionRow());
    expect(position?.swap).toBe(-1.42);
    expect(position?.commission).toBe(-3.5);
  });

  test("reads swap and commission absent before migration 0012 as not reported", () => {
    const position = toProviderPosition(positionRow({ swap: undefined, commission: undefined }));
    expect(position?.swap).toBeNull();
    expect(position?.commission).toBeNull();
  });

  test("drops a position whose side cannot be read rather than guessing a direction", () => {
    // No fallback exists that is not a claim about which way the trader is exposed, and
    // an inverted position is a worse answer than a missing one.
    expect(toProviderPosition(positionRow({ side: "flat" }))).toBeNull();
    expect(toProviderPosition(positionRow({ side: null }))).toBeNull();
  });

  test("uses the schema's own zero for a quantity the column guarantees is present", () => {
    // `quantity` is `not null default 0`, so 0 here is the database's answer rather than
    // an invented one — which is why it, unlike the money fields, has a fallback.
    expect(toProviderPosition(positionRow({ quantity: null }))?.quantity).toBe(0);
  });
});

describe("reading an order", () => {
  test("maps a working limit order with its attached protective levels", () => {
    const order = toProviderOrder(orderRow());
    expect(order?.status).toBe("open");
    expect(order?.type).toBe("limit");
    expect(order?.side).toBe("buy");
    expect(order?.quantity).toBe(1);
    expect(order?.filledQuantity).toBe(0);
    expect(order?.price).toBe(1.081);
    // `stop_loss` is the level the resulting position inherits; `stop_price` is what
    // triggers the order. Collapsing them loses the difference.
    expect(order?.stopLoss).toBe(1.078);
    expect(order?.stopPrice).toBeNull();
  });

  test("falls back to the enum's own `unknown` for a status it does not recognise", () => {
    // `unknown` is a declared member rather than a failure state, so a widened enum has
    // somewhere truthful to land instead of putting an unchecked string into the union.
    expect(toProviderOrder(orderRow({ status: "placed_pending_broker" }))?.status).toBe("unknown");
  });

  test("falls back to `other` for an order type it does not recognise", () => {
    expect(toProviderOrder(orderRow({ type: "icebergLimit" }))?.type).toBe("other");
  });

  test("drops an order whose side is neither buy nor sell", () => {
    expect(toProviderOrder(orderRow({ side: "short" }))).toBeNull();
  });

  test("drops an order whose placement time cannot be read", () => {
    // `placedAt` is non-nullable on the domain type because the column is
    // `not null default now()`. With no value to fall back to, substituting "now" would
    // file a months-old order at the top of a list sorted on that very column.
    expect(toProviderOrder(orderRow({ placed_at: null }))).toBeNull();
    expect(toProviderOrder(orderRow({ placed_at: "" }))).toBeNull();
  });

  test("reports a price the provider did not send as null", () => {
    // A market order has no limit price. Zero would be a price, and a very wrong one.
    expect(toProviderOrder(orderRow({ type: "market", price: null }))?.price).toBeNull();
  });
});

describe("reading an execution", () => {
  test("reads commission and swap as null while migration 0014 is unapplied", () => {
    // The two-deploy window: the keys are absent from the response entirely, and the
    // mapper has to answer "not recorded" without throwing.
    const execution = toProviderExecution(executionRow());
    expect(execution?.commission).toBeNull();
    expect(execution?.swap).toBeNull();
    // Everything else on the row still has to map.
    expect(execution?.fee).toBe(-4.92);
    expect(execution?.realisedPnl).toBe(117);
  });

  test("reads the components once 0014 has landed", () => {
    const execution = toProviderExecution(executionRow({ commission: "-3.50", swap: "-1.42" }));
    expect(execution?.commission).toBe(-3.5);
    expect(execution?.swap).toBe(-1.42);
  });

  test("separates a zero commission from one that was never recorded", () => {
    // A commission-free fill and a fill from before the components were stored are
    // different facts, and only one of them renders as a number.
    expect(toProviderExecution(executionRow({ commission: "0" }))?.commission).toBe(0);
    expect(toProviderExecution(executionRow({ commission: null }))?.commission).toBeNull();
  });

  test("uses the schema's zero for a fee the column guarantees is present", () => {
    expect(toProviderExecution(executionRow({ fee: null }))?.fee).toBe(0);
  });

  test("drops a fill whose timestamp cannot be read", () => {
    // Substituting a time would land the fill on today, and `executionsToday` counts
    // exactly that boundary — turning an unreadable row into a wrong number.
    expect(toProviderExecution(executionRow({ executed_at: null }))).toBeNull();
    expect(toProviderExecution(executionRow({ executed_at: "" }))).toBeNull();
  });

  test("drops a fill whose side cannot be read", () => {
    expect(toProviderExecution(executionRow({ side: "both" }))).toBeNull();
  });

  test("keeps an order and position ticket the provider did not send as null", () => {
    const execution = toProviderExecution(
      executionRow({ order_external_id: null, position_external_id: null }),
    );
    expect(execution?.orderExternalId).toBeNull();
    expect(execution?.positionExternalId).toBeNull();
  });
});

describe("refusing to turn unreadable text into a number", () => {
  test("reports a numeric column carrying nonsense as unreported, not as zero", () => {
    // `Number("")` is 0 and `Number("n/a")` is NaN. Both would otherwise reach the screen
    // as a figure — the first as a confident zero balance, the second as "NaN".
    expect(toProviderAccount(accountRow({ balance: "" })).balance).toBeNull();
    expect(toProviderAccount(accountRow({ balance: "n/a" })).balance).toBeNull();
  });

  test("falls back rather than propagating NaN on a column that must have a value", () => {
    expect(toProviderPosition(positionRow({ quantity: "n/a" }))?.quantity).toBe(0);
  });
});

describe("the enum parsers on their own", () => {
  test.each([
    ["filled", "filled"],
    ["partiallyFilled", "partiallyFilled"],
    ["somethingNewIn0015", "unknown"],
    [null, "unknown"],
    [undefined, "unknown"],
  ] as const)("an order status of %s reads as %s", (input, expected) => {
    expect(parseOrderStatus(input)).toBe(expected);
  });

  test.each([
    ["trailingStop", "trailingStop"],
    ["bracket", "other"],
    [null, "other"],
  ] as const)("an order type of %s reads as %s", (input, expected) => {
    expect(parseOrderType(input)).toBe(expected);
  });

  test.each([
    ["connected", "connected"],
    ["syncing", "syncing"],
    ["rateLimited", "disconnected"],
    [null, "disconnected"],
  ] as const)("a connection status of %s reads as %s", (input, expected) => {
    expect(parseConnectionStatus(input)).toBe(expected);
  });

  test.each([
    ["live", "live"],
    ["sandbox", "sandbox"],
    ["paper", "demo"],
  ] as const)("an environment of %s reads as %s", (input, expected) => {
    expect(parseEnvironment(input)).toBe(expected);
  });

  test("a side outside buy/sell has no fallback and reports as null", () => {
    expect(parseSide("buy")).toBe("buy");
    expect(parseSide("sell")).toBe("sell");
    expect(parseSide("long")).toBeNull();
    expect(parseSide(undefined)).toBeNull();
  });
});

describe("dropping only the rows that cannot be read", () => {
  test("keeps the readable rows and loses just the unreadable one", () => {
    // The property that makes dropping acceptable: one malformed row costs that row, not
    // the trader's whole list.
    const rows = [
      positionRow({ id: "position-1" }),
      positionRow({ id: "position-2", side: "sideways" }),
      positionRow({ id: "position-3" }),
    ];
    const positions = mapUsableRows(rows, toProviderPosition);
    expect(positions).toHaveLength(2);
    expect(positions.map((position) => position.id)).toEqual(["position-1", "position-3"]);
  });

  test("returns an empty list for an empty read without inventing anything", () => {
    expect(mapUsableRows([], toProviderPosition)).toEqual([]);
  });
});

describe("deciding how current the data is", () => {
  const now = Date.parse("2026-09-10T09:00:00.000Z");
  const at = (msAgo: number) => new Date(now - msAgo).toISOString();

  test("a sync from a moment ago is fresh", () => {
    expect(stalenessOf(at(30_000), now)).toBe("fresh");
  });

  test("a sync exactly on the threshold is still fresh", () => {
    // The boundary is exclusive: the threshold is the point at which a second heartbeat
    // has been missed, not the instant the first one came due.
    expect(stalenessOf(at(PROVIDER_STALE_AFTER_MS), now)).toBe("fresh");
  });

  test("a sync one millisecond past the threshold is stale", () => {
    expect(stalenessOf(at(PROVIDER_STALE_AFTER_MS + 1), now)).toBe("stale");
  });

  test("an account that has never synced is unknown and not stale", () => {
    // A trader who has just connected must not be told their feed has gone down.
    expect(stalenessOf(null, now)).toBe("unknown");
  });

  test("a timestamp that cannot be parsed is unknown rather than stale", () => {
    expect(stalenessOf("not a timestamp", now)).toBe("unknown");
    expect(stalenessOf("", now)).toBe("unknown");
  });

  test("the threshold matches the connector's device-liveness constant", () => {
    // Mirrors DEVICE_STALE_AFTER_MS in
    // supabase/functions/integrations/repo/connector.ts:280, which cannot be imported
    // across the Deno boundary. If the two drift, the account card and the device card
    // describe the same silence differently.
    expect(PROVIDER_STALE_AFTER_MS).toBe(3 * 60 * 1000);
  });

  test("the age is the distance back to the last write", () => {
    expect(ageMsOf(at(90_000), now)).toBe(90_000);
  });

  test("an age is null when there is no timestamp to measure from", () => {
    expect(ageMsOf(null, now)).toBeNull();
    expect(ageMsOf("still not a timestamp", now)).toBeNull();
  });

  test("a write timestamped in the future reads as just now, not as a negative age", () => {
    // A trader's VPS clock running ahead of the browser's is ordinary. "-4 minutes ago"
    // is not a duration anything can render.
    expect(ageMsOf(at(-60_000), now)).toBe(0);
    expect(stalenessOf(at(-60_000), now)).toBe("fresh");
  });
});
