/**
 * Connector wire payloads — the rows the trader's own machine pushes to us.
 *
 * PROVENANCE, WHICH IS THE ONLY REASON THIS FILE IS SEPARATE
 * The keys below are not transcribed from this repo's own interfaces. Every one is the
 * camel-cased MQL5 attribute name the connector emits, read off the `_POSITION`, `_ORDER`
 * and `_DEAL` spec tables in `connector/fortaflow_connector/adapters/mt5.py` — the same
 * tables its `_map()` walks when it serialises a row. A fixture written from the mapper's
 * reading of the wire agrees with the mapper by construction, which is exactly how a
 * field-name bug survives a green suite; written from the sender, it cannot.
 *
 * The values are the AUDNZD rows these fixtures have always carried — MetaApi's published
 * `metatraderDeal`, `metatraderOrder` and `metatraderPosition` examples, themselves printed
 * from a live ICMarketsSC-Demo terminal. The transport changed; the numbers one AUDNZD
 * position reports did not, so they were re-keyed rather than re-invented. Where MetaApi
 * carried something MT5 has no field for — `unrealizedProfit`, `realizedProfit`,
 * `currentTickValue`, and `commission` on a *position* — it is gone, because the terminal
 * never sent it and a fixture that keeps it implies otherwise.
 *
 * EVERY KEY IS PRESENT, INCLUDING THE NULL ONES
 * The connector writes each field in the spec unconditionally, so absence on the wire means
 * the row did not come from this connector, and `asConnector*` turns that into `null` rather
 * than `undefined`. `null` is therefore the shape a mapper actually receives for a field the
 * terminal had nothing for, and the tests that used to delete a key now pass `null`. That is
 * not a weaker input: it is the only one the guards can produce.
 *
 * BOTH RESOLUTIONS OF EVERY TIMESTAMP ARE SENT
 * `time` is epoch seconds and `timeMsc` is epoch milliseconds, and the connector converts
 * both to ISO-8601 UTC before they leave the machine. So the pairs below differ only in
 * their milliseconds, exactly as the wire does — which is what makes each mapper's
 * `…Msc ?? …` preference observable instead of accidentally satisfied by two equal strings.
 *
 * NO MT4 FACTORIES
 * There were two, and there is no MT4 payload left for them to model: the `MetaTrader5`
 * package cannot attach to an MT4 terminal, so nothing can push an MT4 row. The shapes they
 * really supplied — an order with no `volumeCurrent`, a deal with no `positionId` — are
 * per-field overrides now, at the one or two call sites that need them.
 */

import type {
  ConnectorAccount,
  ConnectorDeal,
  ConnectorOrder,
  ConnectorPosition,
} from "../../../supabase/functions/integrations/providers/metatrader/payloads.ts";

/**
 * The MT5 buy deal from MetaApi's `metatraderDeal` example, re-keyed.
 *
 * Note `positionId === order` here: that is genuinely what MT5 reports on the deal that
 * opened a position, so a test about the two fields diverging has to say so itself.
 *
 * `comment` is empty on purpose. `DEAL_COMMENT` is whatever the broker wrote — often "",
 * often something like `[sl 1.05]` — and the mappers prefer it over any wording they would
 * derive from the deal type. A base object with text in it would silently win over the
 * derived description in every test that does not mention comments at all.
 */
export const deal = (overrides: Partial<ConnectorDeal> = {}): ConnectorDeal => ({
  ticket: "33582357",
  order: "46648037",
  positionId: "46648037",
  time: "2020-04-17T04:30:03.000Z",
  timeMsc: "2020-04-17T04:30:03.223Z",
  magic: 1000,
  // `ENUM_DEAL_REASON.DEAL_REASON_EXPERT`. Nothing reads it; it is here because the
  // connector sends it and a row missing a field it always sends is not a row.
  reason: 3,
  volume: 0.12,
  price: 1.05782,
  commission: -0.42,
  swap: 0,
  profit: 0,
  // `DEAL_FEE`, which MT5 books separately from commission. MetaApi had no equivalent, so
  // this key is new rather than re-keyed, and zero is what a retail broker charges here.
  fee: 0,
  symbol: "AUDNZD",
  comment: "",
  // The broker's exchange-side id, and NOT the `externalId` a mapped row carries — that one
  // comes from `ticket`. Empty on every retail MT5 account, which is why it is easy to
  // confuse the two and worth a fixture that spells the difference out.
  externalId: "",
  type: "DEAL_TYPE_BUY",
  entry: "DEAL_ENTRY_IN",
  ...overrides,
});

/**
 * The resting MT5 limit order from MetaApi's `metatraderOrder` example, re-keyed.
 *
 * `volumeCurrent === volumeInitial` on it, which is what an untouched pending order looks
 * like: nothing has filled, so everything is still outstanding.
 *
 * The two integer enums are the reason this object needs a paragraph. `typeTime` and
 * `typeFilling` are outside the connector's five enum tables and arrive as the raw MQL5
 * integers, so the values here are numbers, not `ORDER_TIME_GTC`-style names. `typeTime: 0`
 * is `ORDER_TIME_GTC`, which is what a resting limit order really carries. `typeFilling: 2`
 * is the contested value `map/orders.ts` deliberately reports as `"unknown"` — it is RETURN
 * under one reading of `ENUM_ORDER_TYPE_FILLING` and BOC under the other, and putting it in
 * the base object asserts nothing about which, because every test that cares passes its own
 * integer.
 */
export const order = (overrides: Partial<ConnectorOrder> = {}): ConnectorOrder => ({
  ticket: "47067192",
  // Absent on a pending order that never filled, which is what this one is.
  positionId: null,
  positionById: null,
  timeSetup: "2020-04-21T07:39:18.000Z",
  timeSetupMsc: "2020-04-21T07:39:18.904Z",
  // History-only. A working order has not finished, and that absence is not an error.
  timeDone: null,
  timeDoneMsc: null,
  timeExpiration: null,
  magic: 123456,
  reason: 3,
  typeTime: 0,
  typeFilling: 2,
  volumeInitial: 0.01,
  volumeCurrent: 0.01,
  priceOpen: 1.05235,
  priceCurrent: 1.05335,
  sl: null,
  tp: null,
  priceStoplimit: null,
  symbol: "AUDNZD",
  comment: "",
  externalId: "",
  type: "ORDER_TYPE_BUY_LIMIT",
  state: "ORDER_STATE_PLACED",
  ...overrides,
});

/**
 * The AUDNZD position from MetaApi's `metatraderPosition` example, re-keyed.
 *
 * `identifier === ticket` here, as it is until a partial close on a netting account moves
 * the ticket and leaves the identifier where it was.
 *
 * `profit` is the *unrealised* figure and the only profit a position row carries. MetaApi
 * sent `unrealizedProfit` and `realizedProfit` as separate fields and the terminal does not,
 * so there is nothing to re-key the second one to — see `map/positions.ts`, which documents
 * what happens instead rather than reporting a zero.
 */
export const position = (overrides: Partial<ConnectorPosition> = {}): ConnectorPosition => ({
  ticket: "46648037",
  identifier: "46648037",
  time: "2020-04-17T04:30:03.000Z",
  timeMsc: "2020-04-17T04:30:03.223Z",
  timeUpdate: "2020-04-20T08:54:42.000Z",
  timeUpdateMsc: "2020-04-20T08:54:42.119Z",
  magic: 1000,
  reason: 3,
  volume: 0.1,
  priceOpen: 1.05782,
  priceCurrent: 1.05299,
  swap: -0.5,
  profit: -28.96846699999893,
  sl: 0.99877,
  tp: null,
  symbol: "AUDNZD",
  comment: "",
  externalId: "",
  type: "POSITION_TYPE_BUY",
  ...overrides,
});

/**
 * `account_info()` for the same ICMarketsSC-Demo account, re-keyed.
 *
 * Three of these fields have no MetaApi ancestor and are the reason the account mapper
 * changed at all: `tradeAllowed` and `tradeExpert` are the two flags permissions are now
 * derived from, and `platform` is stamped by the connector rather than inferred. The enum
 * integers are raw — `tradeMode: 0` is `ACCOUNT_TRADE_MODE_DEMO` and `marginMode: 2` is
 * `ACCOUNT_MARGIN_MODE_RETAIL_HEDGING`, the two values MetaApi spelled out in full.
 */
export const accountInfo = (overrides: Partial<ConnectorAccount> = {}): ConnectorAccount => ({
  platform: "mt5",
  login: 367906877,
  name: "Will Turner",
  server: "ICMarketsSC-Demo",
  currency: "USD",
  company: "True ECN Trading Ltd",
  tradeMode: 0,
  marginMode: 2,
  marginSoMode: 0,
  leverage: 100,
  limitOrders: 200,
  currencyDigits: 2,
  tradeAllowed: true,
  tradeExpert: true,
  fifoClose: false,
  balance: 7319.9,
  credit: 0,
  profit: -13.250086799999,
  equity: 7306.649913200001,
  margin: 184.1,
  marginFree: 7120.22,
  marginLevel: 3967.58283542,
  marginSoCall: 100,
  marginSoSo: 50,
  marginInitial: 0,
  marginMaintenance: 0,
  assets: 0,
  liabilities: 0,
  commissionBlocked: 0,
  ...overrides,
});
